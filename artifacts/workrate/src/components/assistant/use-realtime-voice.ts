import { useCallback, useEffect, useRef, useState } from "react";
import { assistantApi, type AssistantContext, type AssistantSession, type AssistantVoiceRecoveryConflict } from "@/lib/assistant-api";
import { newRequestId } from "./assistant-state";
import type { RealtimeTranscriptLine, RealtimeVoiceState } from "./realtime-voice-panel";

type VoiceTurnResult = { session: AssistantSession; reply: string; approvalRequired: boolean };
type VoiceEvent = Record<string, unknown>;

function messageFrom(error: unknown) {
  if (error && typeof error === "object" && "data" in error) {
    const data = (error as { data?: unknown }).data;
    if (data && typeof data === "object" && "error" in data && typeof (data as { error?: unknown }).error === "string") {
      return (data as { error: string }).error;
    }
  }
  return error instanceof Error ? error.message : "The voice service could not complete that turn.";
}

function voiceConflictFrom(error: unknown): AssistantVoiceRecoveryConflict | null {
  const data = error && typeof error === "object" && "data" in error
    ? (error as { data?: unknown }).data : undefined;
  if (!data || typeof data !== "object" || !("voiceConflict" in data)) return null;
  const conflict = (data as { voiceConflict?: unknown }).voiceConflict;
  if (!conflict || typeof conflict !== "object") return null;
  const value = conflict as Partial<AssistantVoiceRecoveryConflict>;
  if (
    typeof value.recoveryToken !== "string" ||
    (value.status !== "starting" && value.status !== "active" && value.status !== "ending") ||
    (value.scope !== "same_session" && value.scope !== "another_session") ||
    typeof value.startedAt !== "string" ||
    typeof value.ageMs !== "number"
  ) return null;
  return value as AssistantVoiceRecoveryConflict;
}

export function useRealtimeVoice(
  onTurn: (result: VoiceTurnResult) => void,
  getContext: () => AssistantContext,
) {
  const [state, setState] = useState<RealtimeVoiceState>("idle");
  const [transcriptLines, setTranscriptLines] = useState<RealtimeTranscriptLine[]>([]);
  const [typedText, setTypedText] = useState("");
  const [microphoneError, setMicrophoneError] = useState<string | null>(null);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [isSendingText, setIsSendingText] = useState(false);
  const [microphoneActive, setMicrophoneActive] = useState(false);
  const [recoveryConflict, setRecoveryConflict] = useState<AssistantVoiceRecoveryConflict | null>(null);
  const [isRecovering, setIsRecovering] = useState(false);
  const peerRef = useRef<RTCPeerConnection | null>(null);
  const channelRef = useRef<RTCDataChannel | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const senderRef = useRef<RTCRtpSender | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const targetSessionIdRef = useRef<string | null>(null);
  const requestIdRef = useRef<string | null>(null);
  const pendingEndRef = useRef<{ sessionId: string; requestId: string } | null>(null);
  const callIdRef = useRef<string | null>(null);
  const heartbeatTimerRef = useRef<number | null>(null);
  const heartbeatListenerRef = useRef<(() => void) | null>(null);
  const pageHideListenerRef = useRef<(() => void) | null>(null);
  const heartbeatFailuresRef = useRef(0);
  const recoveryRequestRef = useRef<{ token: string; requestId: string } | null>(null);
  const generationRef = useRef(0);
  const handledToolCallsRef = useRef(new Set<string>());
  const seenTranscriptIdsRef = useRef(new Set<string>());
  const responseTranscriptSeenRef = useRef(false);
  const fallbackReplyRef = useRef<string | null>(null);
  const onTurnRef = useRef(onTurn);
  const contextRef = useRef(getContext);
  const sessionUpdateRef = useRef<Record<string, unknown> | null>(null);
  onTurnRef.current = onTurn;
  contextRef.current = getContext;

  const addTranscript = useCallback((line: RealtimeTranscriptLine) => {
    if (seenTranscriptIdsRef.current.has(line.id)) return;
    seenTranscriptIdsRef.current.add(line.id);
    setTranscriptLines(previous => [...previous.slice(-98), line]);
  }, []);

  const stopHeartbeat = useCallback(() => {
    if (heartbeatTimerRef.current !== null) {
      window.clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
    if (heartbeatListenerRef.current) {
      document.removeEventListener("visibilitychange", heartbeatListenerRef.current);
      window.removeEventListener("online", heartbeatListenerRef.current);
      heartbeatListenerRef.current = null;
    }
    if (pageHideListenerRef.current) {
      window.removeEventListener("pagehide", pageHideListenerRef.current);
      pageHideListenerRef.current = null;
    }
  }, []);

  const stopLocalMedia = useCallback(() => {
    stopHeartbeat();
    channelRef.current?.close();
    channelRef.current = null;
    peerRef.current?.close();
    peerRef.current = null;
    senderRef.current = null;
    streamRef.current?.getTracks().forEach(track => track.stop());
    streamRef.current = null;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.srcObject = null;
      audioRef.current.remove();
      audioRef.current = null;
    }
  }, [stopHeartbeat]);

  const end = useCallback(async () => {
    generationRef.current += 1;
    const sessionId = sessionIdRef.current;
    const requestId = requestIdRef.current;
    sessionIdRef.current = null;
    requestIdRef.current = null;
    const sessionToEnd = sessionId && requestId
      ? { sessionId, requestId }
      : pendingEndRef.current;
    if (sessionToEnd) pendingEndRef.current = sessionToEnd;
    callIdRef.current = null;
    stopLocalMedia();
    setMicrophoneActive(false);
    setState("idle");
    setMicrophoneError(null);
    setPlaybackError(null);
    setSessionError(null);
    setIsSendingText(false);
    setRecoveryConflict(null);
    recoveryRequestRef.current = null;
    targetSessionIdRef.current = null;
    if (sessionToEnd) {
      try {
        await assistantApi.endRealtime(sessionToEnd.sessionId, sessionToEnd.requestId);
        pendingEndRef.current = null;
      } catch (error) {
        setSessionError(messageFrom(error));
        setState("error");
        throw error;
      }
    }
  }, [stopLocalMedia]);

  const failSession = useCallback((sessionId: string, generation: number, message: string) => {
    if (generation !== generationRef.current || sessionIdRef.current !== sessionId) return;
    const requestId = requestIdRef.current;
    sessionIdRef.current = null;
    if (requestId) pendingEndRef.current = { sessionId, requestId };
    requestIdRef.current = null;
    callIdRef.current = null;
    stopLocalMedia();
    setMicrophoneActive(false);
    setSessionError(message);
    setState("error");
    if (requestId) {
      void assistantApi.endRealtime(sessionId, requestId).then(() => {
        pendingEndRef.current = null;
      }).catch(() => {
        setSessionError(`${message} WorkRate could not confirm provider hang-up. Check that the browser microphone indicator is off before continuing.`);
      });
    }
  }, [stopLocalMedia]);

  const start = useCallback(async (sessionId: string, context: AssistantContext) => {
    const generation = ++generationRef.current;
    sessionIdRef.current = sessionId;
    targetSessionIdRef.current = sessionId;
    const requestId = newRequestId();
    requestIdRef.current = requestId;
    callIdRef.current = null;
    setTranscriptLines([]);
    seenTranscriptIdsRef.current.clear();
    handledToolCallsRef.current.clear();
    fallbackReplyRef.current = null;
    setMicrophoneError(null);
    setPlaybackError(null);
    setSessionError(null);
    setRecoveryConflict(null);
    recoveryRequestRef.current = null;
    heartbeatFailuresRef.current = 0;
    setMicrophoneActive(false);
    setState("connecting");

    let localStream: MediaStream | null = null;
    try {
      if (pendingEndRef.current) {
        await assistantApi.endRealtime(pendingEndRef.current.sessionId, pendingEndRef.current.requestId);
        pendingEndRef.current = null;
      }
      if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined") {
        throw new Error("This browser does not support live voice. Use the text box or quiet recording instead.");
      }
      localStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
      if (generation !== generationRef.current) {
        localStream.getTracks().forEach(track => track.stop());
        return;
      }
      streamRef.current = localStream;
      setMicrophoneActive(true);

      const peer = new RTCPeerConnection();
      peerRef.current = peer;
      const channel = peer.createDataChannel("workrate-assistant-events");
      channelRef.current = channel;
      const audio = new Audio();
      audio.autoplay = true;
      audio.setAttribute("aria-hidden", "true");
      audio.setAttribute("playsinline", "");
      audio.style.display = "none";
      document.body.appendChild(audio);
      audioRef.current = audio;
      peer.ontrack = event => {
        audio.srcObject = event.streams[0] ?? new MediaStream([event.track]);
        void audio.play().catch(() => setPlaybackError("Audio could not start. WorkRate's transcript is still available below."));
      };
      peer.onconnectionstatechange = () => {
        if ((peer.connectionState === "failed" || peer.connectionState === "closed")
          && generation === generationRef.current && sessionIdRef.current) {
          failSession(sessionId, generation, "The voice connection ended. Your transcript and WorkRate records are still available.");
        }
      };
      const audioTrack = localStream.getAudioTracks()[0];
      if (!audioTrack) throw new Error("No microphone track is available. Check microphone permission or type instead.");
      senderRef.current = peer.addTrack(audioTrack, localStream);
      channel.onopen = () => {
        if (sessionUpdateRef.current) channel.send(JSON.stringify(sessionUpdateRef.current));
        if (generation === generationRef.current) setState("listening");
      };
      channel.onmessage = event => { void handleVoiceEvent(event.data, sessionId, generation); };
      channel.onerror = () => {
        if (generation === generationRef.current) {
          failSession(sessionId, generation, "The voice event channel failed. The microphone has stopped; you can continue by typing.");
        }
      };

      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      const offerSdp = peer.localDescription?.sdp;
      if (!offerSdp) throw new Error("The browser could not prepare the voice connection.");
      const call = await assistantApi.startRealtime(sessionId, {
        requestId,
        offerSdp,
        context,
      });
      if (generation !== generationRef.current) {
        await assistantApi.endRealtime(sessionId, requestId).catch(() => undefined);
        return;
      }
      callIdRef.current = call.callId;
      sessionUpdateRef.current = call.sessionUpdate as Record<string, unknown>;
      const sendHeartbeat = async () => {
        try {
          await assistantApi.heartbeatRealtime(sessionId, requestId, call.callId);
          heartbeatFailuresRef.current = 0;
          setSessionError(current => current?.startsWith("WorkRate could not confirm the voice connection") ? null : current);
        } catch (error) {
          if (generation !== generationRef.current || sessionIdRef.current !== sessionId) return;
          const status = error && typeof error === "object" && "status" in error
            ? Number((error as { status?: unknown }).status) : undefined;
          if (status === 409) {
            failSession(sessionId, generation, "WorkRate no longer recognizes this voice connection. The microphone has stopped; reconnect or continue by text.");
            return;
          }
          heartbeatFailuresRef.current += 1;
          if (heartbeatFailuresRef.current >= 2) {
            setSessionError("WorkRate could not confirm the voice connection. Do not start another conversation yet; reconnect or explicitly end this one first.");
          }
        }
      };
      const heartbeatListener = () => {
        if (document.visibilityState === "visible" || navigator.onLine) void sendHeartbeat();
      };
      const pageHideListener = () => {
        if (sessionIdRef.current !== sessionId || requestIdRef.current !== requestId) return;
        const url = `${import.meta.env.BASE_URL}api/assistant/sessions/${encodeURIComponent(sessionId)}/realtime/end`;
        void fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requestId }),
          keepalive: true,
          credentials: "same-origin",
        }).catch(() => undefined);
      };
      heartbeatListenerRef.current = heartbeatListener;
      pageHideListenerRef.current = pageHideListener;
      heartbeatTimerRef.current = window.setInterval(() => { void sendHeartbeat(); }, 20_000);
      document.addEventListener("visibilitychange", heartbeatListener);
      window.addEventListener("online", heartbeatListener);
      window.addEventListener("pagehide", pageHideListener);
      await peer.setRemoteDescription({ type: "answer", sdp: call.answerSdp });
    } catch (error) {
      localStream?.getTracks().forEach(track => track.stop());
      stopLocalMedia();
      setMicrophoneActive(false);
      const conflict = voiceConflictFrom(error);
      if (generation === generationRef.current) {
        if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "PermissionDeniedError")) {
          setMicrophoneError("Microphone access was denied. Allow microphone access or continue by typing.");
        } else {
          setSessionError(messageFrom(error));
        }
        setRecoveryConflict(conflict);
        setState("error");
      }
      if (sessionIdRef.current === sessionId) {
        if (!conflict) {
          pendingEndRef.current = { sessionId, requestId };
          await assistantApi.endRealtime(sessionId, requestId).then(() => {
            pendingEndRef.current = null;
          }).catch(() => undefined);
        }
        sessionIdRef.current = null;
        requestIdRef.current = null;
        callIdRef.current = null;
      }
    }
  }, [failSession, stopLocalMedia]);

  const recoverPrevious = useCallback(async () => {
    const sessionId = targetSessionIdRef.current;
    const conflict = recoveryConflict;
    if (!sessionId || !conflict || isRecovering) return;
    const currentRequest = recoveryRequestRef.current;
    const requestId = currentRequest?.token === conflict.recoveryToken
      ? currentRequest.requestId : newRequestId();
    recoveryRequestRef.current = { token: conflict.recoveryToken, requestId };
    setIsRecovering(true);
    setSessionError(null);
    try {
      await assistantApi.recoverRealtime(sessionId, conflict.recoveryToken, requestId);
      recoveryRequestRef.current = null;
      setRecoveryConflict(null);
      sessionIdRef.current = null;
      requestIdRef.current = null;
      await start(sessionId, contextRef.current());
    } catch (error) {
      setSessionError(messageFrom(error));
      const updatedConflict = voiceConflictFrom(error);
      if (updatedConflict) setRecoveryConflict(updatedConflict);
      setState("error");
    } finally {
      setIsRecovering(false);
    }
  }, [isRecovering, recoveryConflict, start]);

  const handleVoiceEvent = useCallback(async (raw: string, sessionId: string, generation: number) => {
    let event: VoiceEvent;
    try { event = JSON.parse(raw) as VoiceEvent; } catch { return; }
    if (generation !== generationRef.current) return;
    const type = String(event.type ?? "");
    if (type === "conversation.item.input_audio_transcription.completed") {
      const text = String(event.transcript ?? "").trim();
      if (text) addTranscript({ id: `input:${String(event.item_id ?? event.event_id)}`, speaker: "you", text });
      return;
    }
    if (type === "response.audio_transcript.done") {
      const text = String(event.transcript ?? "").trim();
      if (text) {
        responseTranscriptSeenRef.current = true;
        addTranscript({ id: `output:${String(event.item_id ?? event.response_id ?? event.event_id)}`, speaker: "assistant", text });
      }
      setState("speaking");
      return;
    }
    if (type === "input_audio_buffer.speech_started") {
      setState("thinking");
      return;
    }
    if (type === "input_audio_buffer.speech_stopped" || type === "response.created") {
      responseTranscriptSeenRef.current = false;
      setState("thinking");
      return;
    }
    if (type === "response.audio.delta" || type === "response.output_audio.delta") {
      setState("speaking");
      return;
    }
    if (type === "response.done") {
      if (!responseTranscriptSeenRef.current && fallbackReplyRef.current) {
        addTranscript({ id: `fallback:${String(event.response_id ?? Date.now())}`, speaker: "assistant", text: fallbackReplyRef.current });
      }
      fallbackReplyRef.current = null;
      setIsSendingText(false);
      if (sessionIdRef.current === sessionId) {
        setState(streamRef.current?.getAudioTracks().some(track => track.enabled) ? "listening" : "paused");
      }
      return;
    }
    if (type === "error") {
      const detail = event.error && typeof event.error === "object" ? String((event.error as VoiceEvent).message ?? "") : "";
      setIsSendingText(false);
      failSession(sessionId, generation, detail || "The voice service reported a problem. The microphone has stopped; you can continue by typing.");
      return;
    }
    if (type !== "response.function_call_arguments.done") return;

    const toolCallId = String(event.call_id ?? "");
    if (!toolCallId || handledToolCallsRef.current.has(toolCallId)) return;
    handledToolCallsRef.current.add(toolCallId);
    setState("thinking");
    try {
      const args = JSON.parse(String(event.arguments ?? "{}")) as { text?: unknown };
      if (typeof args.text !== "string" || !args.text.trim()) throw new Error("I didn't catch that. Please say it again or type it.");
      const callId = callIdRef.current;
      if (!callId) throw new Error("The voice session ended. Start another conversation to continue.");
      const result = await assistantApi.realtimeTurn(sessionId, {
        callId, toolCallId, text: args.text.trim(), context: contextRef.current(),
      });
      onTurnRef.current(result);
      fallbackReplyRef.current = result.reply;
      channelRef.current?.send(JSON.stringify({
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: toolCallId, output: JSON.stringify({ reply: result.reply, approvalRequired: result.approvalRequired }) },
      }));
      channelRef.current?.send(JSON.stringify({ type: "response.create", response: { tool_choice: "none" } }));
    } catch (error) {
      const reply = messageFrom(error);
      setIsSendingText(false);
      fallbackReplyRef.current = reply;
      channelRef.current?.send(JSON.stringify({
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: toolCallId, output: JSON.stringify({ reply, approvalRequired: false }) },
      }));
      channelRef.current?.send(JSON.stringify({ type: "response.create", response: { tool_choice: "none" } }));
    }
  }, [addTranscript, failSession]);

  const toggleMicrophone = useCallback(async () => {
    const sender = senderRef.current;
    const sessionId = sessionIdRef.current;
    if (!sender || !sessionId) return;
    if (state !== "paused") {
      await sender.replaceTrack(null).catch(() => undefined);
      streamRef.current?.getTracks().forEach(track => track.stop());
      streamRef.current = null;
      setMicrophoneActive(false);
      setState("paused");
      return;
    }
    try {
      setMicrophoneError(null);
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error("No microphone track is available.");
      await sender.replaceTrack(track);
      streamRef.current = stream;
      setMicrophoneActive(true);
      track.onended = () => {
        if (sessionIdRef.current === sessionId) {
          setMicrophoneError("Microphone access stopped. Resume it or continue by typing.");
          setMicrophoneActive(false);
          setState("paused");
        }
      };
      setState("listening");
    } catch (error) {
      setMicrophoneError(messageFrom(error));
      setMicrophoneActive(false);
      setState("paused");
    }
  }, [state]);

  const sendText = useCallback(async (text: string, sessionId: string) => {
    const channel = channelRef.current;
    const content = text.trim();
    if (!content) return;
    addTranscript({ id: `typed:${newRequestId()}`, speaker: "you", text: content });
    setIsSendingText(true);
    setState("thinking");
    if (!channel || channel.readyState !== "open") {
      try {
        const session = await assistantApi.message(sessionId, {
          requestId: newRequestId(), text: content, context: contextRef.current(),
        });
        const pending = session.actions.some(action => action.status === "pending");
        const latest = [...session.messages].reverse().find(message => message.role === "assistant")?.content ?? "WorkRate saved the response.";
        const reply = pending ? "WorkRate prepared a change. Review and approve it on screen."
          : latest.replace(/\n\s*\n(?:\{|\[)[\s\S]*$/m, "").trim();
        addTranscript({ id: `typed-reply:${newRequestId()}`, speaker: "assistant", text: reply });
        onTurnRef.current({ session, reply, approvalRequired: pending });
        setTypedText("");
        setSessionError("Live voice is unavailable. Your message used WorkRate's quiet text workflow.");
        setState("error");
      } catch (error) {
        setSessionError(messageFrom(error));
        setState("error");
      } finally {
        setIsSendingText(false);
      }
      return;
    }
    setTypedText("");
    channel.send(JSON.stringify({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text: content }] },
    }));
    channel.send(JSON.stringify({ type: "response.create" }));
    window.setTimeout(() => {
      if (sessionIdRef.current === sessionId) setIsSendingText(false);
    }, 12_000);
  }, [addTranscript]);

  useEffect(() => () => {
    generationRef.current += 1;
    const sessionId = sessionIdRef.current;
    const requestId = requestIdRef.current;
    sessionIdRef.current = null;
    requestIdRef.current = null;
    stopLocalMedia();
    if (sessionId && requestId) {
      void assistantApi.endRealtime(sessionId, requestId).catch(() => undefined);
    }
  }, [stopLocalMedia]);

  return {
    state, transcriptLines, typedText, setTypedText, microphoneError, playbackError,
    sessionError, isSendingText, microphoneActive, recoveryConflict, isRecovering,
    start, recoverPrevious, end, toggleMicrophone, sendText,
  };
}
