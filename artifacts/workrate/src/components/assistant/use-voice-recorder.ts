import { useCallback, useEffect, useRef, useState } from "react";
import { createStartGate, describeMicError, pickRecorderMime } from "./assistant-state";

export type RecorderState = "idle" | "starting" | "recording";

/** Records one chunk per start/stop. Each stop yields a Blob via onChunk. All tracks stop on stop/abort/unmount. */
export function useVoiceRecorder(onChunk: (blob: Blob) => void) {
  const [state, setState] = useState<RecorderState>("idle");
  const [error, setError] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const partsRef = useRef<Blob[]>([]);
  const discardRef = useRef(false);
  const gateRef = useRef(createStartGate());
  const mountedRef = useRef(true);
  const onChunkRef = useRef(onChunk);
  onChunkRef.current = onChunk;

  const stopTracks = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  const start = useCallback(async () => {
    if (recorderRef.current) return;
    const token = gateRef.current.begin();
    if (token === null) return; // permission prompt already pending
    setError(null);
    if (typeof window === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      gateRef.current.settle(token);
      setError(describeMicError(null));
      return;
    }
    setState("starting");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (gateRef.current.settle(token) && mountedRef.current) {
        setError(describeMicError(err));
        setState("idle");
      }
      return;
    }
    if (!gateRef.current.settle(token) || !mountedRef.current) {
      // Aborted, unmounted or account switched while permission was pending: release mic, install nothing.
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    try {
      const mime = pickRecorderMime((t) => MediaRecorder.isTypeSupported(t));
      const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      streamRef.current = stream;
      partsRef.current = [];
      discardRef.current = false;
      rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) partsRef.current.push(e.data); };
      rec.onstop = () => {
        const type = rec.mimeType || mime || "audio/webm";
        const blob = new Blob(partsRef.current, { type });
        partsRef.current = [];
        stream.getTracks().forEach((t) => t.stop());
        if (streamRef.current === stream) streamRef.current = null;
        if (recorderRef.current === rec) recorderRef.current = null;
        if (mountedRef.current) setState("idle");
        if (!discardRef.current && blob.size > 0) onChunkRef.current(blob);
      };
      recorderRef.current = rec;
      rec.start();
      setState("recording");
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      recorderRef.current = null;
      setError(describeMicError(err));
      setState("idle");
    }
  }, []);

  const stop = useCallback(() => {
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") rec.stop();
    else stopTracks();
  }, [stopTracks]);

  /** Stop without producing a chunk and invalidate any pending start (drawer closed, account switch). */
  const abort = useCallback(() => {
    gateRef.current.cancel();
    discardRef.current = true;
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== "inactive") rec.stop();
    stopTracks();
    if (mountedRef.current) setState("idle");
  }, [stopTracks]);

  useEffect(() => {
    mountedRef.current = true;
    const gate = gateRef.current;
    return () => {
      mountedRef.current = false;
      gate.cancel();
      discardRef.current = true;
      const rec = recorderRef.current;
      recorderRef.current = null;
      if (rec && rec.state !== "inactive") rec.stop();
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, []);

  return { state, error, start, stop, abort, clearError: () => setError(null) };
}
