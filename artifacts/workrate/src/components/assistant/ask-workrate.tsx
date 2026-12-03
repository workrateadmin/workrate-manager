import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { useUser } from "@clerk/react";
import { useQueryClient } from "@tanstack/react-query";
import { Sparkles, Mic, Plus, History, ArrowLeft, RotateCw, ChevronDown, Pencil, X, ExternalLink } from "lucide-react";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { assistantApi, assistantPageContext, type AssistantAction, type AssistantContext, type AssistantSession } from "@/lib/assistant-api";
import { createEpoch, isAssistantRoute, transcriptRoute, describeAssistantError, newRequestId, pendingActions, type FriendlyError } from "./assistant-state";
import { useVoiceRecorder } from "./use-voice-recorder";
import { ActionCard } from "./action-card";
import { ModeSelector } from "./mode-selector";
import {
  MODE_LABEL, MODE_TARGET, appendTranscript, classifyApproval, classifyPrepare, contextForMode, preparedStillValid, recoverTargets, restoredNote, restoredMode,
  type PreparedSave, type SaveMode, type SaveStage,
} from "./save-flow";

type SessionSummary = { id: string; title: string; updatedAt: string };
type Op =
  | { kind: "list" }
  | { kind: "load"; id: string }
  | { kind: "create"; requestId: string }
  | { kind: "prepare"; requestId: string; text: string; mode: SaveMode; target: string | null; context: AssistantContext }
  | { kind: "approveSave"; prepared: PreparedSave }
  | { kind: "decide"; actionId: string; decision: "approve" | "cancel"; input?: Record<string, unknown> }
  | { kind: "transcribe"; blob: Blob; requestId: string };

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
  const [view, setView] = useState<"capture" | "review" | "sessions">("capture");
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [session, setSession] = useState<AssistantSession | null>(null);
  const [note, setNoteRaw] = useState("");
  const [mode, setModeRaw] = useState<SaveMode>("quotes");
  // Unsaved notes and mode choice kept per session so switching never leaks another session's note.
  const draftsRef = useRef<Record<string, { note: string; mode: SaveMode }>>({});
  const [stage, setStage] = useState<SaveStage>({ kind: "idle" });
  const [busy, setBusy] = useState<Op["kind"] | null>(null);
  const [error, setError] = useState<{ info: FriendlyError; op: Op } | null>(null);
  const [transcriptOpen, setTranscriptOpen] = useState(true);
  const [actionsOpen, setActionsOpen] = useState(false);

  const epochRef = useRef(createEpoch());
  const createReqRef = useRef<string | null>(null);
  const prepareReqRef = useRef<{ key: string; id: string } | null>(null);
  const busyRef = useRef(false);

  const pageContext = useMemo(() => assistantPageContext(location), [location]);

  // A finished save/not-saved status no longer describes edited notes or a different mode.
  const clearOutcome = () => setStage((s) => (s.kind === "saved" || s.kind === "notSaved" ? { kind: "idle" } : s));
  const setNote = (v: string | ((c: string) => string)) => { setNoteRaw(v); clearOutcome(); };
  const setMode = (m: SaveMode) => { setModeRaw(m); clearOutcome(); };

  const onChunk = useCallback((blob: Blob) => {
    void runRef.current({ kind: "transcribe", blob, requestId: newRequestId() });
  }, []);
  const recorder = useVoiceRecorder(onChunk);
  const abortRecRef = useRef(recorder.abort);
  abortRecRef.current = recorder.abort;

  // Account change: drop every piece of user data; in-flight responses are discarded by epoch.
  useEffect(() => {
    epochRef.current.bump();
    abortRecRef.current();
    busyRef.current = false;
    setSession(null); setSessions(null); setNoteRaw(""); setError(null); setBusy(null); setView("capture");
    setModeRaw("quotes"); draftsRef.current = {}; setStage({ kind: "idle" }); setActionsOpen(false);
    createReqRef.current = null; prepareReqRef.current = null;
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

  const resetSessionLocal = () => { prepareReqRef.current = null; setStage({ kind: "idle" }); };
  // Switch to another session: stash the current note/mode, restore the target's.
  const switchTo = (s: AssistantSession | null) => {
    if (session) draftsRef.current[session.id] = { note, mode };
    const local = s ? draftsRef.current[s.id] : undefined;
    setNoteRaw(s ? restoredNote(local?.note, s) : "");
    setModeRaw(restoredMode(local?.mode, s, mode));
    resetSessionLocal();
  };

  const run = async (op: Op) => {
    // One request at a time.
    if (busyRef.current) {
      if (op.kind === "transcribe") {
        setError({ info: { title: "Recording not transcribed yet", detail: "Another request was in progress. Retry to transcribe this recording.", retryable: true }, op });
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
          if (epochRef.current.isCurrent(epoch)) { if (session?.id !== s.id) switchTo(s); setSession(s); setView("capture"); }
          break;
        }
        case "create": {
          const s = await assistantApi.create(op.requestId);
          if (epochRef.current.isCurrent(epoch)) { switchTo(null); setSession(s); createReqRef.current = null; setView("capture"); }
          break;
        }
        case "prepare": {
          let s0 = await ensureSession(epoch);
          if (!s0) return;
          // Legacy capture would autosave; switch it off before preparing anything.
          if (s0.capture) {
            s0 = await assistantApi.capture(s0.id, false);
            if (!epochRef.current.isCurrent(epoch)) return;
            setSession(s0);
          }
          // A changed capture replaces its own unapproved proposal, not the old values.
          // Leave unrelated historic actions intact and visible.
          if (stage.kind === "review" && stage.prepared.sessionId === s0.id) {
            for (const actionId of stage.prepared.actionIds) {
              const prior = s0.actions.find(a => a.id === actionId);
              if (!prior || prior.status === "cancelled" || prior.status === "failed") continue;
              s0 = await assistantApi.decide(s0.id, actionId, "cancel");
              if (!epochRef.current.isCurrent(epoch)) return;
              setSession(s0);
              if (s0.actions.find(a => a.id === actionId)?.status !== "cancelled") {
                throw { status: 409, data: { error: "The previous proposal was already saved. Reload this note before saving again." } };
              }
            }
          }
          const before = s0;
          const s = await assistantApi.message(s0.id, { requestId: op.requestId, text: op.text, context: op.context, saveMode: op.mode });
          if (!epochRef.current.isCurrent(epoch)) return;
          setSession(s);
          const next = classifyPrepare(before, s, { sessionId: s.id, mode: op.mode, text: op.text, target: op.target });
          setStage(next);
          if (next.kind === "review") setActionsOpen(true);
          if (next.kind === "saved") prepareReqRef.current = null;
          void queryClient.invalidateQueries();
          break;
        }
        case "approveSave": {
          if (!session || session.id !== op.prepared.sessionId) return;
          let s = session;
          for (const id of op.prepared.actionIds) {
            const a = s.actions.find((x: AssistantAction) => x.id === id);
            if (!a || a.status !== "pending") continue;
            s = await assistantApi.decide(session.id, id, "approve");
            if (!epochRef.current.isCurrent(epoch)) return;
            setSession(s);
          }
          const next = classifyApproval(s, op.prepared);
          setStage(next);
          if (next.kind === "saved") prepareReqRef.current = null;
          void queryClient.invalidateQueries();
          break;
        }
        case "decide": {
          if (!session) return;
          const s = await assistantApi.decide(session.id, op.actionId, op.decision, op.input);
          if (!epochRef.current.isCurrent(epoch)) return;
          setSession(s);
          const decidedAction = s.actions.find(a => a.id === op.actionId);
          if (decidedAction?.status === "succeeded" && typeof op.input?.notes === "string") {
            // Keep a reviewed notes correction in the main editor too.
            setNoteRaw(op.input.notes);
          }
          // Individual approvals/cancels of the prepared proposal settle the Save status too.
          setStage((st) => {
            if (st.kind !== "review") return st;
            const mine = s.actions.filter((a: AssistantAction) => st.prepared.actionIds.includes(a.id));
            if (mine.some((a: AssistantAction) => a.status === "pending")) return st;
            const next = classifyApproval(s, st.prepared);
            if (next.kind === "saved") prepareReqRef.current = null;
            return next;
          });
          void queryClient.invalidateQueries();
          break;
        }
        case "transcribe": {
          const s0 = await ensureSession(epoch);
          if (!s0) return;
          const { text, session: updated } = await assistantApi.transcribe(s0.id, op.blob, op.requestId);
          if (!epochRef.current.isCurrent(epoch)) return;
          if (updated) setSession(updated);
          // Voice only ever appends editable text, regardless of legacy capture.
          if (transcriptRoute(s0.capture, text) === "composer") { setNote((c) => appendTranscript(c, text)); setTranscriptOpen(true); }
          break;
        }
      }
    } catch (err) {
      if (epochRef.current.isCurrent(epoch)) {
        setError({ info: describeAssistantError(err), op });
        if (op.kind === "prepare" || op.kind === "approveSave") setStage({ kind: "notSaved", reason: "Not saved. Retry when you have signal." });
      }
    } finally {
      if (epochRef.current.isCurrent(epoch)) { busyRef.current = false; setBusy(null); }
    }
  };
  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    if (open && sessions === null && userId) void runRef.current({ kind: "list" });
  }, [open, sessions, userId]);

  useEffect(() => { if (!open) abortRecRef.current(); }, [open]);

  const allowed = isAssistantRoute(location);
  useEffect(() => {
    if (!allowed) { abortRecRef.current(); setOpen(false); }
  }, [allowed]);

  const text = note.trim();
  // Targets are recovered from succeeded actions, so reloaded sessions update rather than duplicate.
  const targets = useMemo(() => recoverTargets(session?.actions ?? []), [session]);
  const currentTarget = targets[mode] ?? null;
  const destinationContext = contextForMode(mode, pageContext, currentTarget);
  const currentTargetHref = destinationContext.type === "page" ? null : destinationContext.page ?? null;
  const prepared = stage.kind === "review" ? stage.prepared : null;
  const canApprove = preparedStillValid(prepared, { sessionId: session?.id, mode, text, target: currentTargetHref })
    && !!session && session.actions.some((a: AssistantAction) => prepared!.actionIds.includes(a.id) && a.status === "pending");
  const staleReview = stage.kind === "review" && !canApprove;

  const save = () => {
    if (!text || busy || recorder.state !== "idle") return;
    if (canApprove && prepared) { void run({ kind: "approveSave", prepared }); return; }
    // Fresh proposal; reuse requestId only while note, mode and target are unchanged so retries never duplicate.
    const key = `${session?.id ?? ""}|${mode}|${currentTargetHref ?? ""}|${text}`;
    if (!prepareReqRef.current || prepareReqRef.current.key !== key) prepareReqRef.current = { key, id: newRequestId() };
    void run({ kind: "prepare", requestId: prepareReqRef.current.id, text, mode, target: currentTargetHref, context: destinationContext });
  };

  const startNew = () => {
    recorder.abort();
    if (!createReqRef.current) createReqRef.current = newRequestId();
    void run({ kind: "create", requestId: createReqRef.current });
  };

  const pending = session ? pendingActions(session.actions) : [];
  const decided = session ? session.actions.filter((a: AssistantAction) => a.status !== "pending") : [];
  const lastReply = session ? [...session.messages].reverse().find((m) => m.role !== "user") : undefined;
  const recording = recorder.state === "recording";

  let status: { text: string; tone: "muted" | "primary" | "destructive"; testId: string } | null = null;
  if (recording) status = { text: "Listening. Tap the mic to stop.", tone: "destructive", testId: "status-recording" };
  else if (recorder.state === "starting") status = { text: "Waiting for microphone access.", tone: "muted", testId: "status-mic-starting" };
  else if (busy === "transcribe") status = { text: "Transcribing your recording.", tone: "muted", testId: "status-transcribing" };
  else if (busy === "prepare") status = { text: `Preparing to save to ${MODE_LABEL[mode]}.`, tone: "muted", testId: "status-preparing" };
  else if (busy === "approveSave") status = { text: `Saving to ${MODE_LABEL[mode]}.`, tone: "muted", testId: "status-saving" };
  else if (staleReview) status = { text: "Note, section or target changed. Save will prepare a fresh proposal.", tone: "muted", testId: "status-stale" };
  else if (stage.kind === "review") status = { text: `Not saved yet. Check the values under Actions, then tap Save again to add them to ${MODE_TARGET[stage.prepared.mode]}.`, tone: "primary", testId: "status-review" };
  else if (stage.kind === "saved") status = { text: `Saved to ${MODE_LABEL[stage.mode]}.`, tone: "primary", testId: "status-saved" };
  else if (stage.kind === "notSaved") status = { text: stage.reason, tone: "destructive", testId: "status-not-saved" };

  if (!userId || !allowed) return null;

  const savedTarget = stage.kind === "saved" && stage.target ? stage.target.page : null;
  const iconBtn = "h-10 w-10 rounded-full";

  return (
    <>
      <Button onClick={() => setOpen(true)} className="fixed bottom-4 right-4 z-40 shadow-lg rounded-full gap-2" data-testid="button-open-assistant">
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
              <DialogTitle className="text-base font-bold">Ask WorkRate</DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">Capture notes hands-free. Nothing changes until you save it.</DialogDescription>
            </div>
            <div className="flex shrink-0 items-center">
              <Button size="icon" variant="ghost" className={iconBtn} disabled={busy !== null} aria-label={view === "sessions" ? "Back" : "Conversations"}
                onClick={() => { if (view === "sessions") setView("capture"); else { setView("sessions"); void run({ kind: "list" }); } }} data-testid="button-assistant-sessions">
                {view === "sessions" ? <ArrowLeft className="h-4 w-4" /> : <History className="h-4 w-4" />}
              </Button>
              <Button size="icon" variant="ghost" className={cn(iconBtn, "hidden min-[360px]:inline-flex")} onClick={startNew} disabled={busy !== null} aria-label="New conversation" data-testid="button-assistant-new">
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
                {view === "capture" ? (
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
                    </div>

                    <Collapsible open={transcriptOpen} onOpenChange={setTranscriptOpen}>
                      <div className="flex items-center justify-between">
                        <CollapsibleTrigger asChild>
                          <Button variant="ghost" size="sm" className="-ml-2 gap-1" data-testid="button-toggle-transcript">
                            <span className="field-label">Live transcript</span>
                            <ChevronDown className={cn("h-4 w-4 transition-transform", transcriptOpen && "rotate-180")} />
                          </Button>
                        </CollapsibleTrigger>
                        <Button variant="ghost" size="sm" onClick={() => setView("review")} data-testid="button-open-review">
                          <Pencil className="mr-1 h-4 w-4" /> {text ? "Edit" : "Type"}
                        </Button>
                      </div>
                      <CollapsibleContent>
                        <Card className="mt-2 rounded-2xl">
                          <CardContent className="p-4">
                            {text ? (
                              <p className="whitespace-pre-wrap break-words text-sm leading-relaxed" data-testid="text-transcript">{note}</p>
                            ) : (
                              <p className="text-sm text-muted-foreground" data-testid="empty-transcript">Your words appear here after each recording. You can edit them before saving.</p>
                            )}
                          </CardContent>
                        </Card>
                      </CollapsibleContent>
                    </Collapsible>
                  </>
                ) : (
                  <div className="space-y-2 pt-2">
                    <div className="flex items-center justify-between">
                      <h2 className="text-lg font-bold">Review and edit</h2>
                      <Button variant="ghost" size="sm" onClick={() => setView("capture")} data-testid="button-back-capture"><ArrowLeft className="mr-1 h-4 w-4" /> Capture</Button>
                    </div>
                    {stage.kind === "saved" && <Badge variant="secondary" data-testid="badge-saved-draft">Saved draft</Badge>}
                    <Textarea
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); } }}
                      placeholder="For example: James Clark, Watford. Pair of garage gates, 2.6m wide x 1.8m high."
                      aria-label="Note to save"
                      className="min-h-56 resize-none rounded-2xl bg-card p-4 text-base leading-relaxed"
                      data-testid="input-assistant-message"
                    />
                  </div>
                )}

                {status && (
                  <p role="status" aria-live="polite" data-testid={status.testId}
                    className={cn("text-sm", status.tone === "destructive" ? "text-destructive" : status.tone === "primary" ? "font-semibold text-foreground" : "text-muted-foreground")}>
                    {status.text}
                    {savedTarget && (
                      <Link href={savedTarget} className="ml-2 inline-flex items-center gap-1 font-semibold text-foreground underline" data-testid="link-saved-target">
                        Open <ExternalLink className="h-3.5 w-3.5" />
                      </Link>
                    )}
                  </p>
                )}
                {recorder.error && <p className="text-xs text-destructive" role="alert" data-testid="text-mic-error">{recorder.error}</p>}
                {lastReply && (stage.kind === "review" || stage.kind === "notSaved") && (
                  <p className="whitespace-pre-wrap break-words rounded-xl bg-muted p-3 text-xs text-muted-foreground" data-testid="text-assistant-reply">{lastReply.content}</p>
                )}

                {session && (session.actions.length > 0 || session.activeQuoteId != null) && (
                  <Collapsible open={actionsOpen} onOpenChange={setActionsOpen}>
                    <div className="flex items-center justify-between">
                      <CollapsibleTrigger asChild>
                        <Button variant="ghost" size="sm" className="-ml-2 gap-1" data-testid="button-toggle-actions">
                          <span className="field-label">Actions{pending.length > 0 ? ` (${pending.length} to review)` : ""}</span>
                          <ChevronDown className={cn("h-4 w-4 transition-transform", actionsOpen && "rotate-180")} />
                        </Button>
                      </CollapsibleTrigger>
                      <Button size="icon" variant="ghost" className={iconBtn} onClick={() => void run({ kind: "load", id: session.id })} disabled={busy !== null} aria-label="Reload conversation" data-testid="button-assistant-reload">
                        <RotateCw className="h-4 w-4" />
                      </Button>
                    </div>
                    <CollapsibleContent className="space-y-2 pt-2">
                      {session.activeQuoteId != null && (
                        <Link href={`/quotes/manual/${session.activeQuoteId}`} className="inline-flex items-center gap-1 text-sm font-semibold underline" data-testid="link-active-draft">
                          Open draft quote #{session.activeQuoteId}
                        </Link>
                      )}
                      {pending.map((a: AssistantAction) => (
                        <ActionCard key={a.id} action={a} busy={busy !== null} onDecide={(decision, input) => void run({ kind: "decide", actionId: a.id, decision, input })} />
                      ))}
                      {decided.length > 0 && <p className="field-label pt-2">Completed</p>}
                      {decided.map((a: AssistantAction) => <ActionCard key={a.id} action={a} busy onDecide={() => undefined} />)}
                    </CollapsibleContent>
                  </Collapsible>
                )}
              </>
            )}
          </div>

          {view !== "sessions" && (
            <footer className="flex items-center gap-1.5 border-t bg-card px-2 pt-3 min-[361px]:gap-2 min-[361px]:px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              <Button
                size="icon"
                variant={recording ? "destructive" : "outline"}
                className="h-11 w-11 shrink-0 rounded-full min-[361px]:h-12 min-[361px]:w-12"
                onClick={() => { if (recording) recorder.stop(); else { clearOutcome(); void recorder.start(); } }}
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
                disabled={!text || busy !== null || recorder.state !== "idle"}
                aria-label={canApprove ? `Save again to approve the reviewed values into ${MODE_LABEL[mode]}` : `Save to ${MODE_LABEL[mode]}`}
                data-testid="button-save"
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
