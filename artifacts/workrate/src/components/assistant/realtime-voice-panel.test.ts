import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RealtimeVoicePanel, type RealtimeVoicePanelProps } from "./realtime-voice-panel";

Object.assign(globalThis, { React });

const baseProps: RealtimeVoicePanelProps = {
  state: "listening",
  transcriptLines: [],
  typedText: "",
  microphoneActive: true,
  onTypedTextChange: () => undefined,
  onSendText: () => undefined,
  onToggleMicrophone: () => undefined,
  onEndConversation: () => undefined,
};

describe("RealtimeVoicePanel", () => {
  it("shows listening, microphone activity, transcript, text entry, and end control", () => {
    const html = renderToStaticMarkup(createElement(RealtimeVoicePanel, baseProps));
    expect(html).toContain('data-testid="voice-indicator"');
    expect(html).toMatch(/data-testid="text-voice-state"[^>]*>Listening<\/p>/);
    expect(html).toContain("Microphone: Active");
    expect(html).toContain('data-testid="empty-voice-transcript"');
    expect(html).toContain('data-testid="input-voice-text"');
    expect(html).toContain('data-testid="button-end-conversation"');
  });

  it("keeps transcript text available with microphone and playback fallbacks", () => {
    const html = renderToStaticMarkup(createElement(RealtimeVoicePanel, {
      ...baseProps,
      state: "error",
      microphoneActive: false,
      transcriptLines: [{ id: "line-1", speaker: "you", text: "Check the appointment time." }],
      microphoneError: "Microphone access was blocked.",
      playbackError: "Audio could not be played.",
    }));
    expect(html).toContain("Check the appointment time.");
    expect(html).toContain('data-testid="alert-microphone-error"');
    expect(html).toContain('data-testid="alert-playback-error"');
    expect(html).toContain("Microphone: Off");
    expect(html).toContain('data-testid="input-voice-text"');
  });

  it("shows explicit recovery controls and conflict state when another voice session is active", () => {
    const html = renderToStaticMarkup(createElement(RealtimeVoicePanel, {
      ...baseProps,
      state: "error",
      microphoneActive: false,
      sessionError: "End the other WorkRate voice conversation before starting another.",
      recoveryConflict: {
        recoveryToken: "11111111-1111-4111-8111-111111111111",
        scope: "another_session",
        status: "active",
        startedAt: "2026-12-22T12:00:00.000Z",
        ageMs: 120_000,
        lastHeartbeatAt: null,
        lastHeartbeatAgeMs: null,
      },
      onRecoverPrevious: () => undefined,
    }));
    expect(html).toContain('data-testid="voice-recovery-conflict"');
    expect(html).toContain("Another conversation is marked active.");
    expect(html).toContain('data-testid="button-recover-voice-session"');
    expect(html).toContain("End previous and reconnect");
  });

  it("makes push-to-talk status clear and exposes a hold control", () => {
    const html = renderToStaticMarkup(createElement(RealtimeVoicePanel, {
      ...baseProps,
      voiceInputMode: "push_to_talk",
      pushToTalkActive: false,
      onPushToTalk: () => undefined,
    }));
    expect(html).toContain('data-testid="button-push-to-talk"');
    expect(html).toContain("Hold to speak");
    expect(html).toContain("audio sends while held");
    expect(html).toContain("Microphone permission: Active");
    expect(html).not.toContain("Microphone: Active");
  });

  it("offers a deliberate hands-free interruption control only while WorkRate is speaking", () => {
    const speaking = renderToStaticMarkup(createElement(RealtimeVoicePanel, {
      ...baseProps,
      state: "speaking",
      onInterruptAssistant: () => undefined,
    }));
    expect(speaking).toContain('data-testid="button-interrupt-assistant"');
    expect(speaking).toContain('aria-label="Interrupt WorkRate speaking"');

    const listening = renderToStaticMarkup(createElement(RealtimeVoicePanel, {
      ...baseProps,
      onInterruptAssistant: () => undefined,
    }));
    expect(listening).not.toContain('data-testid="button-interrupt-assistant"');
  });
});
