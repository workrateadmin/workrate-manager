import type { AssistantVoiceAudioPreferences } from "@/lib/assistant-api";

export const DEFAULT_ASSISTANT_VOICE_AUDIO_PREFERENCES: AssistantVoiceAudioPreferences = {
  voiceInputMode: "hands_free",
  microphonePlacement: "near_field",
  realtimeVoice: "ballad",
};

export function assistantVoiceAudioPreferenceStorageKey(ownerId: string): string {
  return `workrate-assistant-audio:${encodeURIComponent(ownerId)}`;
}

export function parseAssistantVoiceAudioPreferences(value: unknown): AssistantVoiceAudioPreferences {
  if (!value || typeof value !== "object") return DEFAULT_ASSISTANT_VOICE_AUDIO_PREFERENCES;
  const settings = value as Partial<AssistantVoiceAudioPreferences>;
  return {
    voiceInputMode: settings.voiceInputMode === "push_to_talk" ? "push_to_talk" : "hands_free",
    microphonePlacement: settings.microphonePlacement === "far_field" ? "far_field" : "near_field",
    realtimeVoice: settings.realtimeVoice === "cedar" || settings.realtimeVoice === "ballad"
      ? settings.realtimeVoice
      : "marin",
  };
}

export function buildMicrophoneConstraints(settings: AssistantVoiceAudioPreferences): MediaStreamConstraints {
  return {
    audio: {
      echoCancellation: { ideal: true },
      noiseSuppression: { ideal: true },
      autoGainControl: { ideal: settings.voiceInputMode === "hands_free" },
    },
    video: false,
  };
}

export function isNonSpeechVoiceInput(text: string): boolean {
  const normalized = text
    .trim()
    .toLocaleLowerCase("en-GB")
    .replace(/[.,!?;:…]+/g, "")
    .replace(/\s+/g, " ");
  if (!normalized) return true;
  if (/^(?:\[|\()?[\s]*(?:background noise|noise|silence|no speech|inaudible|unintelligible|music|blank audio)[\s]*(?:\]|\))?$/.test(normalized)) {
    return true;
  }
  return /^(?:um+|uh+|erm+|er+|hmm+|hm+|mm+|mhm+|ah+|eh+|euh+|oh+)$/.test(normalized);
}

export function pushToTalkStartEvents(interrupting: boolean): { type: string }[] {
  return [
    { type: "input_audio_buffer.clear" },
    ...(interrupting ? [
      { type: "response.cancel" },
      { type: "output_audio_buffer.clear" },
    ] : []),
  ];
}

export function pushToTalkEndEvents(submitTurn: boolean): { type: string }[] {
  return submitTurn
    ? [{ type: "input_audio_buffer.commit" }]
    : [{ type: "input_audio_buffer.clear" }];
}

export function pushToTalkResponseEvents(): { type: string }[] {
  return [{ type: "response.create" }];
}

export function interruptAssistantEvents(): { type: string }[] {
  return [{ type: "response.cancel" }, { type: "output_audio_buffer.clear" }];
}
