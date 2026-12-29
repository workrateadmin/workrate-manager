import { afterEach, describe, expect, it, vi } from "vitest";
import { assistantApi, assistantPageContext } from "./assistant-api";

afterEach(() => vi.unstubAllGlobals());
describe("assistant request contract", () => {
  it("distinguishes manual quote IDs from enquiry quote URLs", () => {
    expect(assistantPageContext("/quotes/manual/42")).toEqual({ type: "quote", id: 42, page: "/quotes/manual/42" });
    expect(assistantPageContext("/quotes/7")).toEqual({ type: "enquiry", id: 7, page: "/quotes/7" });
    expect(assistantPageContext("/quotes/new")).toEqual({ type: "page", page: "/quotes/new" });
    expect(assistantPageContext("/jobs/3")).toEqual({ type: "job", id: 3, page: "/jobs/3" });
  });
  it("sends reviewed text, context and stable retry identity, and returns the actual state", async () => {
    const state = { id: "session", messages: [], actions: [], capture: false };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(state), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    const input = { requestId: "same-on-retry", text: "Add wardrobes", context: assistantPageContext("/quotes/manual/42") };
    expect(await assistantApi.message("session", input)).toEqual(state);
    const [url, request] = fetch.mock.calls[0];
    expect(String(url)).toContain("/api/assistant/sessions/session/messages");
    expect(JSON.parse(request.body)).toEqual(input);
    expect(request.method).toBe("POST");
  });
  it("approval is a separate explicit request with the edited proposal, not an auto-save", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "session", messages: [], actions: [], capture: false }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    await assistantApi.decide("session", "action", "approve", { id: 42, notes: "Approved" });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ decision: "approve", input: { id: 42, notes: "Approved" } });
    expect(String(fetch.mock.calls[0][0])).toContain("/actions/action");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("uploads voice bytes only to the authenticated backend and preserves the retry ID", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ text: "Width 2460 mm" }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    expect(await assistantApi.transcribe("session", new Blob(["audio"], { type: "audio/mp4" }), "audio-id")).toEqual({ text: "Width 2460 mm" });
    const [url, request] = fetch.mock.calls[0];
    expect(String(url)).toContain("/api/assistant/sessions/session/transcribe");
    expect(request.body).toBeInstanceOf(FormData);
    expect(request.body.get("requestId")).toBe("audio-id");
    expect(request.body.get("audio").name).toBe("capture.mp4");
  });
  it("reads and writes voice preference through the authenticated API client", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ voiceRepliesEnabled: false }), { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ voiceRepliesEnabled: true }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    expect(await assistantApi.voicePreference()).toEqual({ voiceRepliesEnabled: false });
    expect(await assistantApi.setVoicePreference({ voiceRepliesEnabled: true })).toEqual({ voiceRepliesEnabled: true });
    expect(String(fetch.mock.calls[0][0])).toContain("/api/assistant/preferences/voice");
    expect(fetch.mock.calls[1][1].method).toBe("PATCH");
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ voiceRepliesEnabled: true });
  });
  it("sends selected audio settings only when starting the authenticated voice session", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      callId: "call-id",
      answerSdp: "v=0",
      sessionUpdate: {},
    }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    const input = {
      requestId: "request-id",
      offerSdp: "v=0",
      context: assistantPageContext("/assistant"),
      audioSettings: { voiceInputMode: "push_to_talk", microphonePlacement: "far_field", realtimeVoice: "cedar" },
    };
    await assistantApi.startRealtime("session", input);
    expect(String(fetch.mock.calls[0][0])).toContain("/api/assistant/sessions/session/realtime");
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual(input);
  });
  it("sends generation-scoped heartbeat, recovery, and end requests for realtime voice", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, lastHeartbeatAt: "2026-12-22T12:00:00.000Z" }), { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ recovered: true, alreadyRecovered: false }), { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "session", messages: [], actions: [], capture: false }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    await assistantApi.heartbeatRealtime("session", "req-1", "call-1");
    await assistantApi.recoverRealtime("session", "tok-1", "req-2");
    await assistantApi.endRealtime("session", "req-1");
    expect(String(fetch.mock.calls[0][0])).toContain("/api/assistant/sessions/session/realtime/heartbeat");
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ requestId: "req-1", callId: "call-1" });
    expect(String(fetch.mock.calls[1][0])).toContain("/api/assistant/sessions/session/realtime/recover");
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ recoveryToken: "tok-1", requestId: "req-2" });
    expect(String(fetch.mock.calls[2][0])).toContain("/api/assistant/sessions/session/realtime/end");
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ requestId: "req-1" });
  });
});
