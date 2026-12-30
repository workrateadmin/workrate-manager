import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RealtimeVoiceSettings } from "./realtime-voice-settings";

Object.assign(globalThis, { React });

describe("RealtimeVoiceSettings", () => {
  it("shows accessible saved input, microphone placement, and voice choices", () => {
    const html = renderToStaticMarkup(createElement(RealtimeVoiceSettings, {
      settings: {
        voiceInputMode: "push_to_talk",
        microphonePlacement: "far_field",
        realtimeVoice: "cedar",
      },
      disabled: false,
      onChange: () => undefined,
    }));
    expect(html).toContain('data-testid="select-assistant-voice-input-mode"');
    expect(html).toContain('data-testid="select-assistant-microphone-placement"');
    expect(html).toContain('data-testid="select-assistant-realtime-voice"');
    expect(html).toContain("Saved in this browser");
    expect(html).toContain("audio only while you hold the button");
    expect(html).toContain("Noise reduction does not identify a specific speaker.");
    expect(html).toContain("Try Ballad for a more British sound.");
  });
});
