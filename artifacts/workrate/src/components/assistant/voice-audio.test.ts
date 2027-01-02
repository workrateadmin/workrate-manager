import { describe, expect, it } from "vitest";
import {
  assistantVoiceAudioPreferenceStorageKey,
  buildMicrophoneConstraints,
  interruptAssistantEvents,
  isNonSpeechVoiceInput,
  parseAssistantVoiceAudioPreferences,
  pushToTalkEndEvents,
  pushToTalkResponseEvents,
  pushToTalkStartEvents,
} from "./voice-audio";

describe("realtime microphone audio handling", () => {
  it("requests browser echo/noise processing and disables AGC for push-to-talk", () => {
    expect(buildMicrophoneConstraints({
      voiceInputMode: "push_to_talk",
      microphonePlacement: "far_field",
      realtimeVoice: "cedar",
    })).toEqual({
      audio: {
        echoCancellation: { ideal: true },
        noiseSuppression: { ideal: true },
        autoGainControl: { ideal: false },
      },
      video: false,
    });
  });

  it("keeps hands-free gain control as a browser preference, not an assumed guarantee", () => {
    expect(buildMicrophoneConstraints({
      voiceInputMode: "hands_free",
      microphonePlacement: "near_field",
      realtimeVoice: "marin",
    }).audio).toMatchObject({ autoGainControl: { ideal: true } });
  });

  it("filters empty, filler-only, and noise-marker input without classifying business commands as noise", () => {
    expect(isNonSpeechVoiceInput("")).toBe(true);
    expect(isNonSpeechVoiceInput("  um… ")).toBe(true);
    expect(isNonSpeechVoiceInput("[background noise]")).toBe(true);
    expect(isNonSpeechVoiceInput("unintelligible")).toBe(true);
    expect(isNonSpeechVoiceInput("Approve the second one")).toBe(false);
    for (const shortResponse of ["yes", "no", "stop", "cancel", "the second one"]) {
      expect(isNonSpeechVoiceInput(shortResponse)).toBe(false);
    }
    expect(isNonSpeechVoiceInput("Add £45 for timber")).toBe(false);
  });

  it("keeps push-to-talk as one explicit turn and separates deliberate interruption from noise", () => {
    expect(pushToTalkStartEvents(false)).toEqual([
      { type: "input_audio_buffer.clear" },
    ]);
    expect(pushToTalkStartEvents(true)).toEqual([
      { type: "input_audio_buffer.clear" },
      { type: "response.cancel" },
      { type: "output_audio_buffer.clear" },
    ]);
    expect(pushToTalkEndEvents(true)).toEqual([
      { type: "input_audio_buffer.commit" },
    ]);
    expect(pushToTalkResponseEvents()).toEqual([
      { type: "response.create" },
    ]);
    expect(pushToTalkEndEvents(false)).toEqual([
      { type: "input_audio_buffer.clear" },
    ]);
    expect(interruptAssistantEvents()).toEqual([
      { type: "response.cancel" },
      { type: "output_audio_buffer.clear" },
    ]);
  });

  it("scopes saved audio options to the signed-in browser profile and falls back safely on malformed settings", () => {
    expect(assistantVoiceAudioPreferenceStorageKey("user/one")).toContain("user%2Fone");
    expect(parseAssistantVoiceAudioPreferences({ voiceInputMode: "push_to_talk", realtimeVoice: "cedar" })).toEqual({
      voiceInputMode: "push_to_talk",
      microphonePlacement: "near_field",
      realtimeVoice: "cedar",
    });
    expect(parseAssistantVoiceAudioPreferences(null)).toEqual({
      voiceInputMode: "hands_free",
      microphonePlacement: "near_field",
      realtimeVoice: "ballad",
    });
    expect(parseAssistantVoiceAudioPreferences({ realtimeVoice: "ballad" })).toEqual({
      voiceInputMode: "hands_free",
      microphonePlacement: "near_field",
      realtimeVoice: "ballad",
    });
  });
});
