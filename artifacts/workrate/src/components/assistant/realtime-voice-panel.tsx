import { useRef, type FormEvent, type KeyboardEvent } from "react";
import { Alert, AlertDescription, AlertTitle } from "@workspace/memphis-bold/components/ui/alert";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader,
  AlertDialogTitle, AlertDialogTrigger,
} from "@workspace/memphis-bold/components/ui/alert-dialog";
import { Button } from "@workspace/memphis-bold/components/ui/button";
import { Card, CardContent } from "@workspace/memphis-bold/components/ui/card";
import { Input } from "@workspace/memphis-bold/components/ui/input";
import { cn } from "@workspace/memphis-bold/lib/utils";
import { AlertCircle, AudioLines, LoaderCircle, Mic, MicOff, PhoneOff, Square } from "lucide-react";
import type { AssistantVoiceRecoveryConflict } from "@/lib/assistant-api";

export type RealtimeVoiceState =
  | "idle"
  | "connecting"
  | "listening"
  | "thinking"
  | "speaking"
  | "paused"
  | "error";

export type RealtimeTranscriptLine = {
  id: string;
  text: string;
  speaker?: "you" | "assistant";
  timestamp?: string;
};

export type RealtimeVoicePanelProps = {
  state: RealtimeVoiceState;
  voiceInputMode?: "hands_free" | "push_to_talk";
  pushToTalkActive?: boolean;
  transcriptLines: readonly RealtimeTranscriptLine[];
  typedText: string;
  microphoneActive: boolean;
  microphoneError?: string | null;
  playbackError?: string | null;
  sessionError?: string | null;
  isSendingText?: boolean;
  recoveryConflict?: AssistantVoiceRecoveryConflict | null;
  isRecovering?: boolean;
  onTypedTextChange: (value: string) => void;
  onSendText: (text: string) => void;
  onToggleMicrophone: () => void;
  onPushToTalk?: (active: boolean, commitOnRelease?: boolean) => void;
  onInterruptAssistant?: () => void;
  onEndConversation: () => void;
  onRecoverPrevious?: () => void;
  className?: string;
};

const statePresentation: Record<RealtimeVoiceState, {
  label: string;
  detail: string;
  colorClass: string;
  isActive: boolean;
}> = {
  idle: { label: "Ready", detail: "Start speaking when you are ready.", colorClass: "bg-muted text-muted-foreground", isActive: false },
  connecting: { label: "Connecting", detail: "Getting your voice session ready.", colorClass: "bg-muted text-muted-foreground", isActive: true },
  listening: { label: "Listening", detail: "Go ahead. WorkRate is listening.", colorClass: "bg-primary text-primary-foreground", isActive: true },
  thinking: { label: "Thinking", detail: "WorkRate is working on a response.", colorClass: "bg-accent text-accent-foreground", isActive: true },
  speaking: { label: "Speaking", detail: "WorkRate is speaking. Select Stop speaking to interrupt; background audio will not interrupt it.", colorClass: "bg-secondary text-secondary-foreground", isActive: true },
  paused: { label: "Paused", detail: "Microphone paused. You can still type a message.", colorClass: "bg-muted text-muted-foreground", isActive: false },
  error: { label: "Voice unavailable", detail: "Voice is unavailable. You can continue by typing.", colorClass: "bg-destructive text-destructive-foreground", isActive: false },
};

export function RealtimeVoicePanel({
  state,
  voiceInputMode = "hands_free",
  pushToTalkActive = false,
  transcriptLines,
  typedText,
  microphoneActive,
  microphoneError,
  playbackError,
  sessionError,
  isSendingText = false,
  recoveryConflict = null,
  isRecovering = false,
  onTypedTextChange,
  onSendText,
  onToggleMicrophone,
  onPushToTalk,
  onInterruptAssistant,
  onEndConversation,
  onRecoverPrevious,
  className,
}: RealtimeVoicePanelProps) {
  const keyboardActivationRef = useRef(false);
  const presentation = statePresentation[state];
  const ageSeconds = Math.floor(Math.max(0, recoveryConflict?.ageMs ?? 0) / 1000);
  const ageText = ageSeconds < 60
    ? `${ageSeconds} seconds`
    : `${Math.floor(ageSeconds / 60)} minutes`;
  const heartbeatSeconds = recoveryConflict?.lastHeartbeatAgeMs == null
    ? null : Math.floor(Math.max(0, recoveryConflict.lastHeartbeatAgeMs) / 1000);
  const heartbeatText = heartbeatSeconds == null ? "not available"
    : heartbeatSeconds < 60 ? `${heartbeatSeconds} seconds ago`
      : `${Math.floor(heartbeatSeconds / 60)} minutes ago`;
  const sendText = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const message = typedText.trim();
    if (message && !isSendingText) onSendText(message);
  };

  return (
    <section
      className={cn("mx-auto flex w-full max-w-2xl flex-col gap-5 bg-background p-4 text-foreground sm:p-6", className)}
      aria-label="WorkRate voice conversation"
      data-testid="panel-realtime-voice"
    >
      <header className="space-y-1">
        <h2 className="text-xl font-bold">Voice conversation</h2>
        <p className="text-sm text-muted-foreground">
          {voiceInputMode === "push_to_talk"
            ? "Hold to speak. WorkRate sends microphone audio only while the button is held."
            : "Hands-free help for your jobs, quotes, costs and appointments."}
        </p>
      </header>

      <div className="flex flex-col items-center gap-4 py-2" data-testid="voice-status">
        <div
          className={cn(
            "flex h-44 w-44 items-center justify-center border-2 border-foreground transition-transform",
            presentation.colorClass,
            presentation.isActive && "scale-105",
          )}
          role="img"
          aria-label={`${presentation.label} voice indicator`}
          data-testid="voice-indicator"
        >
          {state === "connecting" || state === "thinking" ? (
            <LoaderCircle className="h-14 w-14 animate-spin" aria-hidden="true" />
          ) : state === "error" ? (
            <AlertCircle className="h-14 w-14" aria-hidden="true" />
          ) : (
            <AudioLines className="h-16 w-16" aria-hidden="true" />
          )}
        </div>
        <div className="space-y-1 text-center">
          <p className="text-2xl font-bold" data-testid="text-voice-state" aria-live="polite">{presentation.label}</p>
          <p className="text-sm text-muted-foreground" data-testid="text-voice-guidance">{presentation.detail}</p>
          <p className="text-sm font-medium" data-testid="status-microphone-activity" aria-label={voiceInputMode === "push_to_talk"
            ? `Microphone permission ${microphoneActive ? "active" : "inactive"}`
            : `Microphone ${microphoneActive ? "active" : "inactive"}`}>
            {voiceInputMode === "push_to_talk"
              ? `Microphone permission: ${microphoneActive ? "Active — audio sends while held" : "Off"}`
              : `Microphone: ${microphoneActive ? "Active" : "Off"}`}
          </p>
        </div>
      </div>

      {(microphoneError || playbackError || sessionError) && (
        <div className="space-y-3" data-testid="group-voice-errors">
          {microphoneError && (
            <Alert variant="destructive" data-testid="alert-microphone-error">
              <AlertCircle aria-hidden="true" />
              <div><AlertTitle>Microphone unavailable</AlertTitle><AlertDescription>{microphoneError} You can use the text box below instead.</AlertDescription></div>
            </Alert>
          )}
          {playbackError && (
            <Alert variant="destructive" data-testid="alert-playback-error">
              <AlertCircle aria-hidden="true" />
              <div><AlertTitle>Voice playback unavailable</AlertTitle><AlertDescription>{playbackError} The transcript remains available to read.</AlertDescription></div>
            </Alert>
          )}
          {sessionError && (
            <Alert variant="destructive" data-testid="alert-session-error">
              <AlertCircle aria-hidden="true" />
              <div className="space-y-2">
                <AlertTitle>Voice session issue</AlertTitle>
                <AlertDescription>{sessionError} You can use the text box below instead.</AlertDescription>
                {recoveryConflict && onRecoverPrevious && (
                  <div className="space-y-2 rounded-md border p-3" data-testid="voice-recovery-conflict">
                    <p className="text-sm font-medium">
                      {recoveryConflict.scope === "another_session"
                        ? `Another conversation is marked ${recoveryConflict.status}.`
                        : `This conversation is marked ${recoveryConflict.status}.`}
                    </p>
                    <p className="text-sm text-muted-foreground">
                      Started {ageText} ago. Last connection check: {heartbeatText}. It may still be active.
                    </p>
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button type="button" variant="outline" disabled={isRecovering} data-testid="button-recover-voice-session">
                          {isRecovering ? "Ending previous session…" : "End previous and reconnect"}
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>End the previous voice conversation?</AlertDialogTitle>
                          <AlertDialogDescription>
                            WorkRate will ask OpenAI to end the previous call if it has a provider call ID. If it is still active on another tab or device, that conversation will be disconnected. WorkRate will reconnect here only after it confirms the previous session is released.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>Keep it active</AlertDialogCancel>
                          <AlertDialogAction onClick={onRecoverPrevious} data-testid="button-confirm-voice-recovery">
                            End and reconnect
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  </div>
                )}
              </div>
            </Alert>
          )}
        </div>
      )}

      {state === "error" && !microphoneError && !playbackError && !sessionError && (
        <Alert variant="destructive" data-testid="alert-voice-error">
          <AlertCircle aria-hidden="true" />
          <div><AlertTitle>Voice conversation unavailable</AlertTitle><AlertDescription>You can continue with the transcript and typed messages below.</AlertDescription></div>
        </Alert>
      )}

      <Card className="border-2 border-foreground shadow-sm" data-testid="card-voice-transcript">
        <CardContent className="space-y-3 p-4">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-bold">Transcript</h3>
            <span className="text-xs text-muted-foreground">Available throughout your conversation</span>
          </div>
          <div className="max-h-40 space-y-2 overflow-y-auto text-sm text-muted-foreground" aria-label="Conversation transcript" aria-live="polite" data-testid="list-voice-transcript">
            {transcriptLines.length > 0 ? transcriptLines.map(line => (
              <p key={line.id} className="break-words" data-testid={`text-transcript-${line.id}`}>
                {line.speaker && <span className="font-semibold text-foreground">{line.speaker === "you" ? "You: " : "WorkRate: "}</span>}
                {line.text}
                {line.timestamp && <span className="ml-2 text-xs">{line.timestamp}</span>}
              </p>
            )) : <p data-testid="empty-voice-transcript">Your conversation will appear here as text.</p>}
          </div>
        </CardContent>
      </Card>

      <form className="flex flex-col gap-2 sm:flex-row" onSubmit={sendText} data-testid="form-voice-text">
        <Input
          value={typedText}
          onChange={event => onTypedTextChange(event.currentTarget.value)}
          placeholder="Type a message instead"
          aria-label="Type a message"
          autoComplete="off"
          data-testid="input-voice-text"
        />
        <Button type="submit" disabled={!typedText.trim() || isSendingText} data-testid="button-send-voice-text">
          {isSendingText ? "Sending…" : "Send"}
        </Button>
      </form>

      {voiceInputMode === "push_to_talk" && state !== "paused" && state !== "connecting" && state !== "error" && onPushToTalk && (
        <Button
          type="button"
          variant={pushToTalkActive ? "default" : "outline"}
          className="min-h-14 touch-none select-none"
          aria-label={pushToTalkActive ? "Release to stop sending microphone audio" : "Hold to speak"}
          aria-pressed={pushToTalkActive}
          disabled={state === "thinking"}
          data-testid="button-push-to-talk"
          onPointerDown={event => {
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            onPushToTalk(true);
          }}
          onPointerUp={() => onPushToTalk(false, true)}
          onPointerCancel={() => onPushToTalk(false, false)}
          onLostPointerCapture={() => onPushToTalk(false, false)}
          onBlur={() => {
            keyboardActivationRef.current = false;
            onPushToTalk(false, false);
          }}
          onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
            if (event.repeat || (event.key !== " " && event.key !== "Enter")) return;
            event.preventDefault();
            keyboardActivationRef.current = true;
            onPushToTalk(true);
          }}
          onKeyUp={(event: KeyboardEvent<HTMLButtonElement>) => {
            if (event.key !== " " && event.key !== "Enter") return;
            event.preventDefault();
            onPushToTalk(false, true);
            window.setTimeout(() => { keyboardActivationRef.current = false; }, 100);
          }}
          onClick={event => {
            if (event.detail === 0 && !keyboardActivationRef.current) {
              onPushToTalk(!pushToTalkActive, pushToTalkActive);
            } else if (event.detail === 0) {
              keyboardActivationRef.current = false;
            }
          }}
        >
          <Mic aria-hidden="true" />
          {pushToTalkActive ? "Speaking — release to send" : "Hold to speak"}
        </Button>
      )}

      {voiceInputMode === "hands_free" && state === "speaking" && onInterruptAssistant && (
        <Button
          type="button"
          variant="outline"
          onClick={onInterruptAssistant}
          aria-label="Interrupt WorkRate speaking"
          data-testid="button-interrupt-assistant"
        >
          <Square aria-hidden="true" /> Stop speaking
        </Button>
      )}

      <footer className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Button
          type="button"
          variant={microphoneActive ? "secondary" : "outline"}
          onClick={onToggleMicrophone}
          aria-pressed={!microphoneActive}
          aria-label={microphoneActive ? "Pause microphone" : "Resume microphone"}
          data-testid="button-toggle-microphone"
        >
          {microphoneActive ? <Mic aria-hidden="true" /> : <MicOff aria-hidden="true" />}
          {microphoneActive ? "Pause microphone" : "Resume microphone"}
        </Button>
        <Button type="button" variant="destructive" onClick={onEndConversation} data-testid="button-end-conversation">
          <PhoneOff aria-hidden="true" /> End conversation
        </Button>
      </footer>
    </section>
  );
}
