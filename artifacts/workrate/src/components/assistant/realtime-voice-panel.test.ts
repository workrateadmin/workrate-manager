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
});
