import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@workspace/memphis-bold/components/ui/select";
import { Card, CardContent } from "@workspace/memphis-bold/components/ui/card";
import type { AssistantVoiceAudioPreferences } from "@/lib/assistant-api";

export type RealtimeVoiceSettingsProps = {
  settings: AssistantVoiceAudioPreferences;
  disabled: boolean;
  onChange: (changes: Partial<AssistantVoiceAudioPreferences>) => void;
};

export function RealtimeVoiceSettings({ settings, disabled, onChange }: RealtimeVoiceSettingsProps) {
  return (
    <Card data-testid="card-realtime-voice-settings">
      <CardContent className="space-y-3 p-3">
        <div>
          <p className="text-sm font-semibold">Live voice settings</p>
          <p className="text-xs text-muted-foreground">Saved in this browser and used when the next voice conversation starts.</p>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <label htmlFor="select-assistant-voice-input-mode" className="text-xs font-medium">How you speak</label>
            <Select
              value={settings.voiceInputMode}
              onValueChange={value => onChange({ voiceInputMode: value as AssistantVoiceAudioPreferences["voiceInputMode"] })}
              disabled={disabled}
            >
              <SelectTrigger id="select-assistant-voice-input-mode" aria-label="Voice input mode" data-testid="select-assistant-voice-input-mode">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="hands_free">Hands-free</SelectItem>
                <SelectItem value="push_to_talk">Push-to-talk</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1">
            <label htmlFor="select-assistant-microphone-placement" className="text-xs font-medium">Microphone position</label>
            <Select
              value={settings.microphonePlacement}
              onValueChange={value => onChange({ microphonePlacement: value as AssistantVoiceAudioPreferences["microphonePlacement"] })}
              disabled={disabled}
            >
              <SelectTrigger id="select-assistant-microphone-placement" aria-label="Microphone position" data-testid="select-assistant-microphone-placement">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="near_field">Headset or phone close by</SelectItem>
                <SelectItem value="far_field">Speakerphone or farther away</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1">
            <label htmlFor="select-assistant-realtime-voice" className="text-xs font-medium">Assistant voice</label>
            <Select
              value={settings.realtimeVoice}
              onValueChange={value => onChange({ realtimeVoice: value as AssistantVoiceAudioPreferences["realtimeVoice"] })}
              disabled={disabled}
            >
              <SelectTrigger id="select-assistant-realtime-voice" aria-label="Assistant voice" data-testid="select-assistant-realtime-voice">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="marin">Marin</SelectItem>
                <SelectItem value="cedar">Cedar</SelectItem>
                <SelectItem value="ballad">Ballad</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="space-y-1 text-xs text-muted-foreground">
          <p>
            {settings.voiceInputMode === "push_to_talk"
              ? "Push-to-talk sends microphone audio only while you hold the button, then submits one turn on release so natural pauses do not split requests. It allows deliberate interruptions and spoken approvals. If focus is lost or the button stays held for 60 seconds, the unsent audio is discarded."
              : "Hands-free uses semantic turn detection for natural pauses. Select Stop speaking to interrupt deliberately. For safety, approve or cancel proposed changes with the accessible on-screen controls; spoken approvals require push-to-talk."}
          </p>
          <p>
            Close microphones use near-field filtering; farther-away microphones use far-field filtering. Noise reduction does not identify a specific speaker.
          </p>
          <p>Try Ballad for a more British sound. Generated pronunciation can vary.</p>
        </div>
      </CardContent>
    </Card>
  );
}
