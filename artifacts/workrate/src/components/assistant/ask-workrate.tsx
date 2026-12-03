import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { useUser } from "@clerk/react";
import { useQueryClient } from "@tanstack/react-query";
import { Sparkles, Mic, Square, Send, Plus, History, ArrowLeft, RotateCw, FileText, Loader2 } from "lucide-react";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent } from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { assistantApi, assistantPageContext, type AssistantContext, type AssistantSession } from "@/lib/assistant-api";
import { createEpoch, isAssistantRoute, transcriptRoute, describeAssistantError, newRequestId, pendingActions, type FriendlyError } from "./assistant-state";
import { useVoiceRecorder } from "./use-voice-recorder";
import { ActionCard } from "./action-card";

type SessionSummary = { id: string; title: string; updatedAt: string };
type Op =
  | { kind: "list" }
  | { kind: "load"; id: string }
  | { kind: "create"; requestId: string }
  | { kind: "message"; requestId: string; text: string; context: AssistantContext }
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
  const [view, setView] = useState<"chat" | "sessions">("chat");
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [session, setSession] = useState<AssistantSession | null>(null);
  const [composer, setComposer] = useState("");
  const [busy, setBusy] = useState<Op["kind"] | null>(null);
  const [error, setError] = useState<{ info: FriendlyError; op: Op } | null>(null);

  const epochRef = useRef(createEpoch());
  const createReqRef = useRef<string | null>(null);
  const messageReqRef = useRef<{ text: string; id: string } | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  const context = useMemo(() => assistantPageContext(location), [location]);

  // Context is captured when the recording stops, not when the upload finishes.
  const contextRef = useRef(context);
  contextRef.current = context;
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
    busyRef.current = false;
    setSession(null); setSessions(null); setComposer(""); setError(null); setBusy(null); setView("chat");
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
          const s = await assistantApi.message(s0.id, { requestId: op.requestId, text: op.text, context: op.context });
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

  useEffect(() => { if (!open) abortRecRef.current(); }, [open]);

  // Mounted once across routes; leaving the authenticated app closes the drawer and releases the mic.
  const allowed = isAssistantRoute(location);
  useEffect(() => {
    if (!allowed) { abortRecRef.current(); setOpen(false); }
  }, [allowed]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ block: "end" }); }, [session?.messages.length, session?.actions.length]);

  const send = () => {
    const text = composer.trim();
    if (!text || busy) return;
    // Reuse the same requestId while the text is unchanged so retries never duplicate.
    if (!messageReqRef.current || messageReqRef.current.text !== text) messageReqRef.current = { text, id: newRequestId() };
    void run({ kind: "message", requestId: messageReqRef.current.id, text, context });
  };

  const startNew = () => {
    recorder.abort();
    if (!createReqRef.current) createReqRef.current = newRequestId();
    void run({ kind: "create", requestId: createReqRef.current });
  };

  const toggleCapture = (enabled: boolean) => {
    const quoteId = context.type === "quote" ? context.id : session?.activeQuoteId;
    void run({ kind: "capture", enabled, quoteId });
  };

  const pending = session ? pendingActions(session.actions) : [];
  const decided = session ? session.actions.filter((a) => a.status !== "pending") : [];
  const contextLabel = context.type === "page" ? (context.page ?? "/") : `${context.type} #${context.id}`;

  if (!userId || !allowed) return null;

  return (
    <>
      <Button
        onClick={() => setOpen(true)}
        className="fixed bottom-4 right-4 z-40 shadow-lg rounded-full gap-2"
        data-testid="button-open-assistant"
      >
        <Sparkles className="w-4 h-4" /> Ask WorkRate
      </Button>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" className="w-full sm:max-w-lg p-0 flex flex-col gap-0" data-testid="panel-assistant">
          <SheetHeader className="px-4 py-3 border-b text-left space-y-1 pr-12">
            <SheetTitle className="flex items-center gap-2 text-base">
              <Sparkles className="w-4 h-4 text-primary" /> Ask WorkRate
            </SheetTitle>
            <SheetDescription className="text-xs">
              Context: <span className="font-mono" data-testid="text-assistant-context">{contextLabel}</span>.{" "}
              {session?.capture
                ? "Draft capture is on: notes save to a draft quote automatically. Everything else waits for your approval."
                : "Nothing changes until you approve it, unless you turn on draft capture."}
            </SheetDescription>
            <div className="flex gap-2 pt-1">
              <Button size="sm" variant={view === "sessions" ? "secondary" : "outline"} disabled={busy !== null} onClick={() => { setView(view === "sessions" ? "chat" : "sessions"); if (view === "chat") void run({ kind: "list" }); }} data-testid="button-assistant-sessions">
                {view === "sessions" ? <ArrowLeft className="w-4 h-4 mr-1" /> : <History className="w-4 h-4 mr-1" />}
                {view === "sessions" ? "Back" : "Conversations"}
              </Button>
              <Button size="sm" variant="outline" onClick={startNew} disabled={busy !== null} data-testid="button-assistant-new">
                <Plus className="w-4 h-4 mr-1" /> New
              </Button>
              {session && view === "chat" && (
                <Button size="sm" variant="ghost" onClick={() => void run({ kind: "load", id: session.id })} disabled={busy !== null} data-testid="button-assistant-reload" title="Reload this conversation from WorkRate">
                  <RotateCw className="w-4 h-4 mr-1" /> Reload
                </Button>
              )}
            </div>
          </SheetHeader>

          <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
            {error && (
              <Alert variant="destructive" data-testid="alert-assistant-error">
                <AlertTitle>{error.info.title}</AlertTitle>
                <AlertDescription className="space-y-2">
                  <p>{error.info.detail}</p>
                  {error.info.reference && <p className="text-xs font-mono">Reference: {error.info.reference}</p>}
                  <div className="flex gap-2">
                    {error.info.retryable && (
                      <Button size="sm" variant="outline" onClick={() => void run(error.op)} disabled={busy !== null} data-testid="button-assistant-retry">
                        <RotateCw className="w-4 h-4 mr-1" /> Retry
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => setError(null)} data-testid="button-assistant-dismiss-error">Dismiss</Button>
                  </div>
                </AlertDescription>
              </Alert>
            )}

            {view === "sessions" ? (
              <div className="space-y-2" data-testid="list-assistant-sessions">
                {sessions === null || busy === "list" ? (
                  [0, 1, 2].map((i) => <Skeleton key={i} className="h-14 w-full" />)
                ) : sessions.length === 0 ? (
                  <Card><CardContent className="p-6 text-center space-y-2">
                    <History className="w-6 h-6 mx-auto text-muted-foreground" />
                    <p className="text-sm font-semibold">No conversations yet</p>
                    <p className="text-xs text-muted-foreground">Start one to ask about jobs, quotes or invoices.</p>
                    <Button size="sm" onClick={startNew} data-testid="button-assistant-new-empty"><Plus className="w-4 h-4 mr-1" /> New conversation</Button>
                  </CardContent></Card>
                ) : (
                  sessions.map((s) => (
                    <button
                      key={s.id}
                      onClick={() => void run({ kind: "load", id: s.id })}
                      disabled={busy !== null}
                      className="w-full text-left rounded-lg border bg-card p-3 hover:bg-accent transition-colors"
                      data-testid={`button-session-${s.id}`}
                    >
                      <p className="text-sm font-semibold truncate">{s.title || "Untitled conversation"}</p>
                      <p className="text-xs text-muted-foreground">{formatWhen(s.updatedAt)}</p>
                      {session?.id === s.id && <Badge variant="secondary" className="mt-1">Open</Badge>}
                    </button>
                  ))
                )}
              </div>
            ) : busy === "load" || busy === "create" ? (
              <div className="space-y-3">
                <Skeleton className="h-12 w-3/4" /><Skeleton className="h-16 w-5/6 ml-auto" /><Skeleton className="h-12 w-2/3" />
              </div>
            ) : (
              <>
                <Card>
                  <CardContent className="p-3 space-y-2">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <p className="text-sm font-semibold">Draft capture</p>
                        <p className="text-xs text-muted-foreground">Off by default. When on, each voice clip is transcribed and saved to your draft quote as soon as you press stop, and typed messages also update the draft. Only drafts autosave; anything else the assistant proposes still needs your approval. When off, transcripts appear in the box below and are only sent when you press Send.</p>
                      </div>
                      <Switch
                        checked={!!session?.capture}
                        disabled={busy !== null}
                        onCheckedChange={toggleCapture}
                        aria-label="Draft capture"
                        data-testid="switch-draft-capture"
                      />
                    </div>
                    {session?.capture && <Badge data-testid="status-capture-on">Capturing to draft</Badge>}
                    {session?.activeQuoteId != null && (
                      <Link href={`/quotes/manual/${session.activeQuoteId}`} className="inline-flex items-center gap-1 text-sm font-semibold text-primary hover:underline" data-testid="link-active-draft">
                        <FileText className="w-4 h-4" /> Open active draft quote #{session.activeQuoteId}
                      </Link>
                    )}
                  </CardContent>
                </Card>

                {!session || session.messages.length === 0 ? (
                  <div className="text-center py-8 space-y-2" data-testid="empty-assistant">
                    <Sparkles className="w-6 h-6 mx-auto text-muted-foreground" />
                    <p className="text-sm font-semibold">How can WorkRate help?</p>
                    <p className="text-xs text-muted-foreground max-w-xs mx-auto">Type or record a note, for example what you measured on site. You review every change before it is made.</p>
                  </div>
                ) : (
                  <div className="space-y-3" data-testid="list-assistant-messages">
                    {session.messages.map((m) => (
                      <div key={m.id} className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
                        <div
                          className={m.role === "user" ? "max-w-[85%] rounded-lg px-3 py-2 text-sm bg-primary text-primary-foreground whitespace-pre-wrap break-words" : "max-w-[85%] rounded-lg px-3 py-2 text-sm bg-muted whitespace-pre-wrap break-words"}
                          data-testid={`text-message-${m.id}`}
                        >
                          {m.content}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {pending.length > 0 && (
                  <div className="space-y-2">
                    <p className="field-label">Waiting for your approval ({pending.length})</p>
                    {pending.map((a) => (
                      <ActionCard key={a.id} action={a} busy={busy !== null} onDecide={(decision, input) => void run({ kind: "decide", actionId: a.id, decision, input })} />
                    ))}
                  </div>
                )}
                {decided.length > 0 && (
                  <div className="space-y-2">
                    <p className="field-label">Completed actions</p>
                    {decided.map((a) => <ActionCard key={a.id} action={a} busy onDecide={() => undefined} />)}
                  </div>
                )}
                {busy === "message" && <Skeleton className="h-10 w-2/3" />}
                <div ref={bottomRef} />
              </>
            )}
          </div>

          {view === "chat" && (
            <div className="border-t p-3 space-y-2">
              {recorder.error && <p className="text-xs text-destructive" role="alert" data-testid="text-mic-error">{recorder.error}</p>}
              {recorder.state === "recording" && <p className="text-xs font-semibold text-destructive" data-testid="status-recording">{session?.capture ? "Recording. Press stop to save this clip to your draft." : "Recording. Press stop to transcribe."}</p>}
              {busy === "transcribe" && <p className="text-xs text-muted-foreground flex items-center gap-1"><Loader2 className="w-3 h-3 animate-spin" /> {session?.capture ? "Transcribing and saving to your draft." : "Transcribing. Review the text before sending."}</p>}
              <Textarea
                value={composer}
                onChange={(e) => setComposer(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); } }}
                placeholder="Ask about this job, or describe work for a draft quote"
                className="min-h-20 resize-none"
                data-testid="input-assistant-message"
              />
              <div className="flex items-center justify-between gap-2">
                {recorder.state === "recording" ? (
                  <Button variant="destructive" size="sm" onClick={recorder.stop} data-testid="button-stop-recording">
                    <Square className="w-4 h-4 mr-1" /> Stop
                  </Button>
                ) : (
                  <Button variant="outline" size="sm" onClick={() => void recorder.start()} disabled={busy !== null || recorder.state === "starting"} data-testid="button-start-recording">
                    <Mic className="w-4 h-4 mr-1" /> {recorder.state === "starting" ? "Waiting for microphone" : composer.trim() ? "Record more" : "Record"}
                  </Button>
                )}
                <Button size="sm" onClick={send} disabled={!composer.trim() || busy !== null || recorder.state !== "idle"} data-testid="button-send-message">
                  <Send className="w-4 h-4 mr-1" /> Send
                </Button>
              </div>
            </div>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
