import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { useUser } from "@clerk/react";
import { useQueryClient } from "@tanstack/react-query";
import { Sparkles, Mic, Plus, History, ArrowLeft, RotateCw, ChevronDown, Pencil, PhoneCall, X } from "lucide-react";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@workspace/memphis-bold/components/ui/dialog";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@workspace/memphis-bold/components/ui/collapsible";
import { Button } from "@workspace/memphis-bold/components/ui/button";
import { Textarea } from "@workspace/memphis-bold/components/ui/textarea";
import { Card, CardContent } from "@workspace/memphis-bold/components/ui/card";
import { Skeleton } from "@workspace/memphis-bold/components/ui/skeleton";
import { Switch } from "@workspace/memphis-bold/components/ui/switch";
import { Badge } from "@workspace/memphis-bold/components/ui/badge";
import { cn } from "@workspace/memphis-bold/lib/utils";
import { assistantApi, assistantPageContext, type AssistantContext, type AssistantSession, type AssistantVoicePreference, type AssistantVoiceAudioPreferences } from "@/lib/assistant-api";
import { createEpoch, isAssistantRoute, transcriptRoute, describeAssistantError, newRequestId, pendingActions, requiresTemporaryQuoteCapture, type FriendlyError } from "./assistant-state";
import { useVoiceRecorder } from "./use-voice-recorder";
import { ActionCard } from "./action-card";
import { ModeSelector } from "./mode-selector";
import { MODE_LABEL, MODE_PLACEHOLDER, type CaptureMode } from "./capture-modes";
import { publicReply } from "./action-presentation";
import { OPEN_ASSISTANT_EVENT, type OpenAssistantDetail } from "@/lib/assistant-events";
import { RealtimeVoicePanel } from "./realtime-voice-panel";
import { useRealtimeVoice } from "./use-realtime-voice";
import { RealtimeVoiceSettings } from "./realtime-voice-settings";
import {
  assistantVoiceAudioPreferenceStorageKey,
  DEFAULT_ASSISTANT_VOICE_AUDIO_PREFERENCES,
  parseAssistantVoiceAudioPreferences,
} from "./voice-audio";

type SessionSummary = { id: string; title: string; updatedAt: string };
const DEFAULT_VOICE_PREFERENCE: AssistantVoicePreference = {
  voiceRepliesEnabled: false,
};
type Op =
  | { kind: "list" }
  | { kind: "load"; id: string }
  | { kind: "create"; requestId: string }
  | { kind: "message"; requestId: string; text: string; context: AssistantContext; saveDraft?: boolean }
  | { kind: "decide"; actionId: string; decision: "approve" | "cancel"; input?: Record<string, unknown> }
  | { kind: "capture"; enabled: boolean; quoteId?: number }
  | { kind: "transcribe"; blob: Blob; requestId: string; context: AssistantContext };

function formatWhen(iso: string) {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? "" : d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function AskWorkRate() {
  const [location] = useLocation();
  const { user } = useUser();
  const userId = user?.id ?? null;
  const queryClient = useQueryClient();

  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"chat" | "review" | "sessions" | "voice">("chat");
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [session, setSession] = useState<AssistantSession | null>(null);
  const [composer, setComposer] = useState("");
  const [busy, setBusy] = useState<Op["kind"] | null>(null);
  const [error, setError] = useState<{ info: FriendlyError; op: Op } | null>(null);
  // Presentation-only state: never sent to the API.
  const [mode, setMode] = useState<CaptureMode>("quotes");
  const [transcriptOpen, setTranscriptOpen] = useState(true);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [voicePreference, setVoicePreference] = useState<AssistantVoicePreference>(DEFAULT_VOICE_PREFERENCE);
  const [voicePreferenceReady, setVoicePreferenceReady] = useState(false);
  const [voicePreferenceSaving, setVoicePreferenceSaving] = useState(false);
  const [voicePreferenceError, setVoicePreferenceError] = useState<string | null>(null);
  const [voiceAudioSettings, setVoiceAudioSettings] = useState<AssistantVoiceAudioPreferences>(DEFAULT_ASSISTANT_VOICE_AUDIO_PREFERENCES);
  const voiceRepliesEnabled = voicePreference.voiceRepliesEnabled;

  const epochRef = useRef(createEpoch());
  const createReqRef = useRef<string | null>(null);
  const messageReqRef = useRef<{ text: string; id: string } | null>(null);

  const context = useMemo(() => assistantPageContext(location), [location]);
  const contextLabel = context.id == null ? null
    : context.type === "job" ? `Job J-${context.id}`
    : context.type === "quote" ? `Quote #${context.id}`
    : context.type === "invoice" ? `Invoice #${context.id}`
    : context.type === "enquiry" ? `Enquiry #${context.id}` : null;

  // Context is captured when the recording stops, not when the upload finishes.
  const contextRef = useRef(context);
  contextRef.current = context;
  const getCurrentContext = useCallback(() => contextRef.current, []);
  const handleVoiceTurn = useCallback(({ session: updated }: { session: AssistantSession; reply: string; approvalRequired: boolean }) => {
    setSession(updated);
    if (updated.actions.some(action => action.status === "succeeded")) void queryClient.invalidateQueries();
  }, [queryClient]);
  const voice = useRealtimeVoice(handleVoiceTurn, getCurrentContext);
  const onChunk = useCallback((blob: Blob) => {
    void runRef.current({ kind: "transcribe", blob, requestId: newRequestId(), context: contextRef.current });
  }, []);
  const recorder = useVoiceRecorder(onChunk);
  const abortRecRef = useRef(recorder.abort);
  abortRecRef.current = recorder.abort;

  // Reset everything when the signed-in account changes; in-flight responses are discarded by epoch.
  useEffect(() => {
    epochRef.current.bump();
    abortRecRef.current();
    void voice.end().catch(() => undefined);
    busyRef.current = false;
    setSession(null); setSessions(null); setComposer(""); setError(null); setBusy(null); setView("chat");
    setVoicePreference(DEFAULT_VOICE_PREFERENCE); setVoiceAudioSettings(DEFAULT_ASSISTANT_VOICE_AUDIO_PREFERENCES);
    setVoicePreferenceReady(false); setVoicePreferenceError(null);
    createReqRef.current = null; messageReqRef.current = null;
  }, [userId]);

  const ensureSession = async (epoch: number): Promise<AssistantSession | null> => {
    if (session) return session;
    if (!createReqRef.current) createReqRef.current = newRequestId();
    const s = await assistantApi.create(createReqRef.current);
    if (!epochRef.current.isCurrent(epoch)) return null;
    createReqRef.current = null;
    setSession(s);
    return s;
  };

  const busyRef = useRef(false);
  const run = async (op: Op) => {
    // Never overlap operations: one request (and one session change) at a time.
    if (busyRef.current) {
      if (op.kind === "transcribe") {
        setError({ info: { title: "Recording not uploaded yet", detail: "Another request was in progress. Retry to transcribe this recording.", retryable: true }, op });
      }
      return;
    }
    busyRef.current = true;
    const epoch = epochRef.current.get();
    setBusy(op.kind);
    setError(null);
    try {
      switch (op.kind) {
        case "list": {
          const list = await assistantApi.list();
          if (epochRef.current.isCurrent(epoch)) setSessions(list);
          break;
        }
        case "load": {
          const s = await assistantApi.get(op.id);
          if (epochRef.current.isCurrent(epoch)) { if (session?.id !== s.id) messageReqRef.current = null; setSession(s); setView("chat"); }
          break;
        }
        case "create": {
          const s = await assistantApi.create(op.requestId);
          if (epochRef.current.isCurrent(epoch)) { setSession(s); createReqRef.current = null; setView("chat"); setComposer(""); messageReqRef.current = null; }
          break;
        }
        case "message": {
          const s0 = await ensureSession(epoch);
          if (!s0) return;
          const temporaryCapture = !!op.saveDraft && !s0.capture;
          if (temporaryCapture) await assistantApi.capture(s0.id, true, s0.activeQuoteId ?? undefined);
          let saved: AssistantSession | null = null;
          let failure: unknown;
          try {
            saved = await assistantApi.message(s0.id, { requestId: op.requestId, text: op.text, context: op.context });
          } catch (error) {
            failure = error;
          }
          if (temporaryCapture) {
            try {
              const cleaned = await assistantApi.capture(
                s0.id, false, saved?.activeQuoteId ?? s0.activeQuoteId ?? undefined,
              );
              if (saved) saved = cleaned;
            } catch (error) {
              if (failure === undefined) failure = error;
            }
          }
          if (failure !== undefined) throw failure;
          if (!saved) return;
          const s = saved;
          if (!epochRef.current.isCurrent(epoch)) return;
          setSession(s);
          messageReqRef.current = null;
          setComposer((c) => (c === op.text ? "" : c));
          if (s.capture) void queryClient.invalidateQueries();
          break;
        }
        case "decide": {
          if (!session) return;
          const s = await assistantApi.decide(session.id, op.actionId, op.decision, op.input);
          if (!epochRef.current.isCurrent(epoch)) return;
          setSession(s);
          void queryClient.invalidateQueries();
          break;
        }
        case "capture": {
          const s0 = await ensureSession(epoch);
          if (!s0) return;
          const s = await assistantApi.capture(s0.id, op.enabled, op.quoteId);
          if (epochRef.current.isCurrent(epoch)) { setSession(s); void queryClient.invalidateQueries(); }
          break;
        }
        case "transcribe": {
          const s0 = await ensureSession(epoch);
          if (!s0) return;
          const { text, session: savedTranscript } = await assistantApi.transcribe(s0.id, op.blob, op.requestId);
          if (!epochRef.current.isCurrent(epoch)) return;
          if (savedTranscript) setSession(savedTranscript);
          const route = transcriptRoute(s0.capture, text);
          if (route === "composer") {
            const t = text.trim();
            setComposer((c) => (c.trim() ? `${c.trimEnd()} ${t}` : t));
            setTranscriptOpen(true);
          } else if (route === "autosave") {
            // Capture on: save this clip to the draft now. Same requestId so a retry cannot duplicate.
            // Composer text is left untouched; proposals still wait for approval.
            const s = await assistantApi.message(s0.id, { requestId: op.requestId, text: text.trim(), context: op.context });
            if (!epochRef.current.isCurrent(epoch)) return;
            setSession(s);
            void queryClient.invalidateQueries();
          }
          break;
        }
      }
    } catch (err) {
      if (epochRef.current.isCurrent(epoch)) setError({ info: describeAssistantError(err), op });
    } finally {
      if (epochRef.current.isCurrent(epoch)) { busyRef.current = false; setBusy(null); }
    }
  };
  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    if (open && sessions === null && userId) void runRef.current({ kind: "list" });
  }, [open, sessions, userId]);

  useEffect(() => {
    if (!open || !userId) return;
    let active = true;
    let audioSettingsUnavailable = false;
    try {
      const stored = localStorage.getItem(assistantVoiceAudioPreferenceStorageKey(userId));
      setVoiceAudioSettings(parseAssistantVoiceAudioPreferences(stored ? JSON.parse(stored) : null));
    } catch {
      audioSettingsUnavailable = true;
      setVoiceAudioSettings(DEFAULT_ASSISTANT_VOICE_AUDIO_PREFERENCES);
    }
    void assistantApi.voicePreference().then(preference => {
      if (!active) return;
      setVoicePreference(preference);
      setVoicePreferenceReady(true);
      setVoicePreferenceError(audioSettingsUnavailable
        ? "Saved audio settings could not be read from this browser. Defaults are in use."
        : null);
    }).catch(() => {
      if (active) {
        setVoicePreferenceReady(true);
        setVoicePreferenceError("Voice preferences could not be loaded. Quiet Assistant tools are still available.");
      }
    });
    return () => { active = false; };
  }, [open, userId]);
  useEffect(() => {
    if (!open) {
      abortRecRef.current();
      if (view === "voice") void voice.end().catch(() => undefined);
    }
  }, [open, view, voice.end]);
  useEffect(() => {
    const onOpen = (e: Event) => {
      const mode = (e as CustomEvent<OpenAssistantDetail | undefined>).detail?.mode;
      if (mode) setMode(mode);
      setOpen(true);
    };
    window.addEventListener(OPEN_ASSISTANT_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_ASSISTANT_EVENT, onOpen);
  }, []);

  // Mounted once across routes; leaving the authenticated app closes the panel and releases the mic.
  const allowed = isAssistantRoute(location);
  useEffect(() => {
    if (!allowed) { abortRecRef.current(); void voice.end().catch(() => undefined); setOpen(false); }
  }, [allowed, voice.end]);

  // Original send handler, relabelled Save in the UI.
  const save = () => {
    const text = composer.trim();
    if (!text || busy) return;
    // Reuse the same requestId while the text is unchanged so retries never duplicate.
    if (!messageReqRef.current || messageReqRef.current.text !== text) messageReqRef.current = { text, id: newRequestId() };
    void run({
      kind: "message", requestId: messageReqRef.current.id, text, context,
      saveDraft: requiresTemporaryQuoteCapture(mode, capture),
    });
  };

  const startNew = () => {
    recorder.abort();
    void voice.end().catch(() => undefined);
    if (!createReqRef.current) createReqRef.current = newRequestId();
    void run({ kind: "create", requestId: createReqRef.current });
  };

  const toggleCapture = (enabled: boolean) => {
    const quoteId = context.type === "quote" ? context.id : session?.activeQuoteId;
    void run({ kind: "capture", enabled, quoteId });
  };

  const toggleVoiceReplies = async (enabled: boolean) => {
    setVoicePreferenceSaving(true);
    setVoicePreferenceError(null);
    try {
      const preference = await assistantApi.setVoicePreference({ voiceRepliesEnabled: enabled });
      setVoicePreference(preference);
      setVoicePreferenceReady(true);
      if (!enabled && voice.state !== "idle") {
        try {
          await voice.end();
        } catch {
          setVoicePreferenceError("Voice replies are off and your microphone has stopped, but WorkRate could not confirm provider hang-up.");
        }
      }
    } catch (error) {
      setVoicePreferenceError(describeAssistantError(error).detail);
    } finally {
      setVoicePreferenceSaving(false);
    }
  };

  const updateVoiceAudioSettings = (changes: Partial<AssistantVoiceAudioPreferences>) => {
    if (!userId) return;
    const next = parseAssistantVoiceAudioPreferences({ ...voiceAudioSettings, ...changes });
    try {
      localStorage.setItem(assistantVoiceAudioPreferenceStorageKey(userId), JSON.stringify(next));
      setVoiceAudioSettings(next);
      setVoicePreferenceError(null);
    } catch {
      setVoicePreferenceError("Audio settings could not be saved in this browser.");
    }
  };

  const startVoiceConversation = async () => {
    if (!voiceRepliesEnabled || busy !== null || recorder.state !== "idle") return;
    const epoch = epochRef.current.get();
    try {
      const current = await ensureSession(epoch);
      if (!current || !epochRef.current.isCurrent(epoch)) return;
      setVoicePreferenceError(null);
      setView("voice");
      await voice.start(current.id, contextRef.current, voiceAudioSettings);
    } catch (error) {
      setVoicePreferenceError(describeAssistantError(error).detail);
    }
  };

  const endVoiceConversation = async () => {
    try {
      await voice.end();
      setView("chat");
    } catch (error) {
      setVoicePreferenceError(describeAssistantError(error).detail);
    }
  };

  const pending = session ? pendingActions(session.actions) : [];
  const decided = session ? session.actions.filter((a) => a.status !== "pending") : [];
  const lastReply = session ? [...session.messages].reverse().find((m) => m.role !== "user") : undefined;
  const latestCompleted = decided.at(-1);
  const resultShown = latestCompleted?.result?.text && lastReply?.content.includes(latestCompleted.result.text);
  const reply = resultShown ? "" : publicReply(lastReply?.content);
  const recording = recorder.state === "recording";
  const capture = !!session?.capture;
  const hasText = !!composer.trim();
  const confirmation = latestCompleted && (latestCompleted.status !== "succeeded" || (!hasText && recorder.state === "idle" && busy !== "message")) ? latestCompleted : undefined;

  let status: { text: string; tone: "muted" | "destructive"; testId: string } | null = null;
  if (recording) status = { text: capture ? "Recording. Tap the mic to stop and save this clip to your draft." : "Listening. Tap the mic to stop and transcribe.", tone: "destructive", testId: "status-recording" };
  else if (recorder.state === "starting") status = { text: "Waiting for microphone access.", tone: "muted", testId: "status-mic-starting" };
  else if (busy === "transcribe") status = { text: capture ? "Transcribing and saving to your draft." : "Transcribing. Review the text before saving.", tone: "muted", testId: "status-transcribing" };
  else if (busy === "message") status = { text: "Saving.", tone: "muted", testId: "status-saving" };

  if (!userId || !allowed) return null;

  const iconBtn = "h-10 w-10 rounded-full";

  return (
    <>
      <Button onClick={() => setOpen(true)} className="hidden md:inline-flex fixed bottom-6 right-6 z-40 shadow-lg rounded-full gap-2" aria-label="Open Ask WorkRate assistant" data-testid="button-open-assistant">
        <Sparkles className="w-4 h-4" /> Ask WorkRate
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className="flex h-[100dvh] max-h-[100dvh] w-full max-w-none flex-col gap-0 overflow-hidden rounded-none border-0 bg-background p-0 sm:h-[85dvh] sm:max-h-[85dvh] sm:max-w-lg sm:rounded-2xl sm:border [&>button.absolute]:hidden"
          data-testid="panel-assistant"
        >
          <header className="flex items-start gap-3 px-4 pb-3 pt-[max(1rem,env(safe-area-inset-top))]">
            <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/15">
              <Sparkles className="h-4 w-4 text-foreground" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <DialogTitle className="text-base font-bold">Ask WorkRate</DialogTitle>
                {contextLabel && <Badge variant="secondary" className="text-[11px]" data-testid="badge-assistant-context">{contextLabel}</Badge>}
              </div>
              <DialogDescription className="text-xs text-muted-foreground">
                {view === "voice"
                  ? "Speak naturally, or type. WorkRate keeps this conversation in the current Assistant session."
                  : capture
                    ? "Draft capture is on: notes save to a draft quote automatically. Everything else waits for your approval."
                    : "Nothing changes until you approve it, unless you turn on draft capture."}
              </DialogDescription>
            </div>
            <div className="flex shrink-0 items-center">
              <Button size="icon" variant="ghost" className={iconBtn} disabled={busy !== null || view === "voice"} aria-label={view === "sessions" ? "Back" : "Conversations"}
                onClick={() => { if (view === "sessions") setView("chat"); else { setView("sessions"); void run({ kind: "list" }); } }} data-testid="button-assistant-sessions">
                {view === "sessions" ? <ArrowLeft className="h-4 w-4" /> : <History className="h-4 w-4" />}
              </Button>
              <Button size="icon" variant="ghost" className={cn(iconBtn, "hidden min-[360px]:inline-flex")} onClick={startNew} disabled={busy !== null || view === "voice"} aria-label="New conversation" data-testid="button-assistant-new">
                <Plus className="h-4 w-4" />
              </Button>
              <Button size="icon" variant="ghost" className={iconBtn} onClick={() => setOpen(false)} aria-label="Close" data-testid="button-close-assistant">
                <X className="h-4 w-4" />
              </Button>
            </div>
          </header>

          <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-4">
            {error && (
              <Card className="border-destructive/30" role="alert" data-testid="alert-assistant-error">
                <CardContent className="space-y-2 p-3">
                  <p className="text-sm font-semibold">{error.info.title}</p>
                  <p className="text-xs text-muted-foreground">{error.info.detail}</p>
                  {error.info.reference && <p className="font-mono text-xs text-muted-foreground">Reference: {error.info.reference}</p>}
                  <div className="flex gap-2">
                    {error.info.retryable && (
                      <Button size="sm" variant="outline" onClick={() => void run(error.op)} disabled={busy !== null} data-testid="button-assistant-retry">
                        <RotateCw className="mr-1 h-4 w-4" /> Retry
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => setError(null)} data-testid="button-assistant-dismiss-error">Dismiss</Button>
                  </div>
                </CardContent>
              </Card>
            )}

            {view === "sessions" ? (
              <div className="space-y-2" data-testid="list-assistant-sessions">
                <div className="flex items-center justify-between">
                  <p className="field-label">Conversations</p>
                  <Button size="sm" variant="outline" onClick={startNew} disabled={busy !== null} data-testid="button-assistant-new-list"><Plus className="mr-1 h-4 w-4" /> New</Button>
                </div>
                {sessions === null || busy === "list" ? (
                  [0, 1, 2].map((i) => <Skeleton key={i} className="h-14 w-full rounded-xl" />)
                ) : sessions.length === 0 ? (
                  <Card className="rounded-2xl"><CardContent className="space-y-2 p-6 text-center">
                    <History className="mx-auto h-6 w-6 text-muted-foreground" />
                    <p className="text-sm font-semibold">No conversations yet</p>
                    <p className="text-xs text-muted-foreground">Capture a note to start one.</p>
                    <Button size="sm" onClick={startNew} data-testid="button-assistant-new-empty"><Plus className="mr-1 h-4 w-4" /> New conversation</Button>
                  </CardContent></Card>
                ) : (
                  sessions.map((s) => (
                    <button key={s.id} onClick={() => void run({ kind: "load", id: s.id })} disabled={busy !== null}
                      className="w-full rounded-xl border bg-card p-3 text-left transition-colors hover:bg-accent" data-testid={`button-session-${s.id}`}>
                      <p className="truncate text-sm font-semibold">{s.title || "Untitled conversation"}</p>
                      <p className="text-xs text-muted-foreground">{formatWhen(s.updatedAt)}</p>
                      {session?.id === s.id && <Badge variant="secondary" className="mt-1">Open</Badge>}
                    </button>
                  ))
                )}
              </div>
            ) : busy === "load" || busy === "create" ? (
              <div className="space-y-3 pt-8">
                <Skeleton className="mx-auto h-32 w-32 rounded-full" /><Skeleton className="h-24 w-full rounded-2xl" />
              </div>
            ) : (
              <>
                {view === "voice" ? (
                  <div className="space-y-4" data-testid="view-assistant-voice">
                    <RealtimeVoicePanel
                      state={voice.state}
                      voiceInputMode={voiceAudioSettings.voiceInputMode}
                      pushToTalkActive={voice.pushToTalkActive}
                      transcriptLines={voice.transcriptLines}
                      typedText={voice.typedText}
                      microphoneActive={voice.microphoneActive}
                      microphoneError={voice.microphoneError}
                      playbackError={voice.playbackError}
                      sessionError={voice.sessionError ?? voicePreferenceError}
                      isSendingText={voice.isSendingText}
                      recoveryConflict={voice.recoveryConflict}
                      isRecovering={voice.isRecovering}
                      onTypedTextChange={voice.setTypedText}
                      onSendText={text => { if (session) void voice.sendText(text, session.id); }}
                      onToggleMicrophone={() => void voice.toggleMicrophone()}
                      onPushToTalk={voice.setPushToTalk}
                      onInterruptAssistant={voice.interruptAssistant}
                      onEndConversation={() => void endVoiceConversation()}
                      onRecoverPrevious={() => void voice.recoverPrevious()}
                    />
                    {pending.map(action => (
                      <ActionCard
                        key={action.id}
                        action={action}
                        history={session?.actions}
                        busy={busy !== null || voice.state === "thinking"}
                        onDecide={(decision, input) => void run({ kind: "decide", actionId: action.id, decision, input })}
                        onOpen={() => setOpen(false)}
                      />
                    ))}
                  </div>
                ) : view === "chat" ? (
                  <>
                    <div className="flex flex-col items-center gap-3 py-6" data-testid="visual-listening">
                      <div className="relative flex h-32 w-32 items-center justify-center">
                        <span className={cn("absolute inset-0 rounded-full bg-primary/15 transition-transform duration-700", recording ? "scale-110 animate-pulse" : "scale-90")} />
                        <span className={cn("absolute inset-4 rounded-full bg-primary/25 transition-transform duration-500", recording ? "scale-105" : "scale-95")} />
                        <div className="relative flex h-14 items-end gap-1" aria-hidden>
                          {[3, 6, 9, 6, 3].map((h, i) => (
                            <span key={i} className={cn("w-1.5 rounded-full bg-foreground/70", recording && "animate-pulse")} style={{ height: `${h * 4}px`, animationDelay: `${i * 120}ms` }} />
                          ))}
                        </div>
                      </div>
                      <p className="text-xs text-muted-foreground">{recording ? "Listening" : "Tap the mic to start"}</p>
                      {voiceRepliesEnabled && (
                        <Button
                          type="button"
                          variant="outline"
                          className="rounded-full"
                          onClick={() => void startVoiceConversation()}
                          disabled={busy !== null || recorder.state !== "idle" || !voicePreferenceReady || voicePreferenceSaving}
                          data-testid="button-start-voice-conversation"
                        >
                          <PhoneCall className="mr-2 h-4 w-4" />
                          Start voice conversation
                        </Button>
                      )}
                    </div>

                    <Card className="rounded-2xl" data-testid="card-voice-replies-preference">
                      <CardContent className="space-y-2 p-3">
                        <div className="flex items-center justify-between gap-3">
                          <div>
                            <p className="text-sm font-semibold">Voice replies</p>
                            <p className="text-xs text-muted-foreground">Off keeps voice clips quiet. On enables an optional live conversation with spoken replies.</p>
                          </div>
                          <Switch
                            checked={voiceRepliesEnabled}
                            disabled={!voicePreferenceReady || voicePreferenceSaving}
                            onCheckedChange={checked => void toggleVoiceReplies(checked)}
                            aria-label="Voice replies"
                            data-testid="switch-voice-replies"
                          />
                        </div>
                        {voicePreferenceError && <p role="status" className="text-xs text-destructive">{voicePreferenceError}</p>}
                        {voiceRepliesEnabled && <Badge data-testid="status-voice-replies-on">On</Badge>}
                        {!voiceRepliesEnabled && voicePreferenceReady && <Badge variant="secondary" data-testid="status-voice-replies-off">Off</Badge>}
                      </CardContent>
                    </Card>
                    <RealtimeVoiceSettings
                      settings={voiceAudioSettings}
                      disabled={!voicePreferenceReady || voicePreferenceSaving}
                      onChange={updateVoiceAudioSettings}
                    />

                    <Collapsible open={transcriptOpen} onOpenChange={setTranscriptOpen}>
                      <div className="flex items-center justify-between">
                        <CollapsibleTrigger asChild>
                          <Button variant="ghost" size="sm" className="-ml-2 gap-1" data-testid="button-toggle-transcript">
                            <span className="field-label">Live transcript</span>
                            <ChevronDown className={cn("h-4 w-4 transition-transform", transcriptOpen && "rotate-180")} />
                          </Button>
                        </CollapsibleTrigger>
                        <Button variant="ghost" size="sm" onClick={() => setView("review")} data-testid="button-open-review">
                          <Pencil className="mr-1 h-4 w-4" /> {hasText ? "Edit" : "Type"}
                        </Button>
                      </div>
                      <CollapsibleContent>
                        <Card className="mt-2 rounded-2xl">
                          <CardContent className="p-4">
                            {hasText ? (
                              <p className="whitespace-pre-wrap break-words text-sm leading-relaxed" data-testid="text-transcript">{composer}</p>
                            ) : (
                              <p className="text-sm text-muted-foreground" data-testid="empty-transcript">
                                {capture ? "Draft capture is on: each clip saves to your draft quote when you stop recording." : "Your words appear here after each recording. You can edit them before saving."}
                              </p>
                            )}
                          </CardContent>
                        </Card>
                      </CollapsibleContent>
                    </Collapsible>
                  </>
                ) : (
                  <div className="space-y-2 pt-2">
                    <div className="flex items-center justify-between">
                      <h2 className="text-lg font-bold">Review and edit · {MODE_LABEL[mode]}</h2>
                      <Button variant="ghost" size="sm" onClick={() => setView("chat")} data-testid="button-back-capture"><ArrowLeft className="mr-1 h-4 w-4" /> Capture</Button>
                    </div>
                    <Textarea
                      value={composer}
                      onChange={(e) => setComposer(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); } }}
                      placeholder={MODE_PLACEHOLDER[mode]}
                      aria-label="Note"
                      className="min-h-56 resize-none rounded-2xl bg-card p-4 text-base leading-relaxed"
                      data-testid="input-assistant-message"
                    />
                  </div>
                )}

                {status && (
                  <p role="status" aria-live="polite" data-testid={status.testId}
                    className={cn("text-sm", status.tone === "destructive" ? "text-destructive" : "text-muted-foreground")}>
                    {status.text}
                  </p>
                )}
                {recorder.error && <p className="text-xs text-destructive" role="alert" data-testid="text-mic-error">{recorder.error}</p>}
                {busy === "message" && <Skeleton className="h-10 w-2/3 rounded-xl" />}
                {reply && busy !== "message" && (
                  <p className="whitespace-pre-wrap break-words rounded-xl bg-muted p-3 text-xs text-muted-foreground" data-testid="text-assistant-reply">{reply}</p>
                )}
                {confirmation && <ActionCard action={confirmation} history={session?.actions} busy onDecide={() => undefined} onOpen={() => setOpen(false)} />}

                <Collapsible open={actionsOpen} onOpenChange={setActionsOpen}>
                  <div className="flex items-center justify-between">
                    <CollapsibleTrigger asChild>
                      <Button variant="ghost" size="sm" className="-ml-2 gap-1" data-testid="button-toggle-actions">
                        <span className="field-label">Review and activity{pending.length > 0 ? ` (${pending.length} to review)` : ""}</span>
                        <ChevronDown className={cn("h-4 w-4 transition-transform", actionsOpen && "rotate-180")} />
                      </Button>
                    </CollapsibleTrigger>
                    {session && (
                      <Button size="icon" variant="ghost" className={iconBtn} onClick={() => void run({ kind: "load", id: session.id })} disabled={busy !== null} aria-label="Reload conversation" data-testid="button-assistant-reload">
                        <RotateCw className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                  <CollapsibleContent className="space-y-2 pt-2">
                    <Card className="rounded-2xl">
                      <CardContent className="space-y-2 p-3">
                        <div className="flex items-center justify-between gap-3">
                          <div>
                            <p className="text-sm font-semibold">Draft capture</p>
                            <p className="text-xs text-muted-foreground">Off by default. When on, each voice clip is transcribed and saved to your draft quote as soon as you press stop, and typed notes also update the draft. Only drafts autosave; anything else still needs your approval. When off, transcripts stay in the note until you press Save.</p>
                          </div>
                          <Switch checked={capture} disabled={busy !== null} onCheckedChange={toggleCapture} aria-label="Draft capture" data-testid="switch-draft-capture" />
                        </div>
                        {capture && <Badge data-testid="status-capture-on">Capturing to draft</Badge>}
                        {session?.activeQuoteId != null && (
                          <Link href={`/quotes/manual/${session.activeQuoteId}`} className="inline-flex items-center gap-1 text-sm font-semibold underline" data-testid="link-active-draft">
                            Open active draft quote #{session.activeQuoteId}
                          </Link>
                        )}
                      </CardContent>
                    </Card>
                    {view !== "voice" && pending.map((a) => (
                      <ActionCard key={a.id} action={a} history={session?.actions} busy={busy !== null} onDecide={(decision, input) => void run({ kind: "decide", actionId: a.id, decision, input })} onOpen={() => setOpen(false)} />
                    ))}
                    {decided.length > 0 && <p className="field-label pt-2">Completed actions</p>}
                    {decided.filter(a => a.id !== confirmation?.id).map((a) => <ActionCard key={a.id} action={a} history={session?.actions} busy onDecide={() => undefined} onOpen={() => setOpen(false)} />)}
                  </CollapsibleContent>
                </Collapsible>
              </>
            )}
          </div>

          {view !== "sessions" && view !== "voice" && (
            <footer className="flex items-center gap-1.5 border-t bg-card px-2 pt-3 min-[361px]:gap-2 min-[361px]:px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              <Button
                size="icon"
                variant={recording ? "destructive" : "outline"}
                className="h-11 w-11 shrink-0 rounded-full min-[361px]:h-12 min-[361px]:w-12"
                onClick={() => { if (recording) recorder.stop(); else void recorder.start(); }}
                disabled={!recording && (busy !== null || recorder.state === "starting")}
                aria-label={recording ? "Stop recording" : "Start recording"}
                aria-pressed={recording}
                data-testid={recording ? "button-stop-recording" : "button-start-recording"}
              >
                <Mic className="h-5 w-5" />
              </Button>
              <ModeSelector mode={mode} onChange={setMode} disabled={busy !== null} />
              <Button
                className="h-11 shrink-0 rounded-full px-3 min-[361px]:h-12 min-[361px]:px-4"
                onClick={save}
                disabled={!hasText || busy !== null || recorder.state !== "idle"}
                data-testid="button-send-message"
              >
                Save
              </Button>
            </footer>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
