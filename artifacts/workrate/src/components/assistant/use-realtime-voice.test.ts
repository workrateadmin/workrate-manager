import { beforeEach, describe, expect, it, vi } from "vitest";
import { useRealtimeVoice } from "./use-realtime-voice";
import { assistantApi } from "@/lib/assistant-api";

// The hook only needs these four, so it can run without a DOM.
const states: unknown[] = [];
vi.mock("react", () => ({
  useState: (initial: unknown) => {
    const index = states.push(initial) - 1;
    return [initial, (next: unknown) => { states[index] = typeof next === "function" ? (next as (v: unknown) => unknown)(states[index]) : next; }];
  },
  useRef: (current: unknown) => ({ current }),
  useCallback: (fn: unknown) => fn,
  useEffect: () => undefined,
}));
vi.mock("@/lib/assistant-api", () => ({
  assistantApi: { startRealtime: vi.fn(), realtimeTurn: vi.fn(), endRealtime: vi.fn(), heartbeatRealtime: vi.fn() },
}));

const turnResult = { session: { id: "s", actions: [], messages: [] }, reply: "I've prepared that.", approvalRequired: true };

async function connect() {
  const sent: Array<Record<string, any>> = [];
  const channel = { readyState: "open", send: (data: string) => sent.push(JSON.parse(data)), close: vi.fn(), onmessage: null as any };
  const track = { enabled: true, stop: vi.fn() };
  vi.stubGlobal("navigator", { onLine: true, mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } });
  vi.stubGlobal("RTCPeerConnection", class {
    createDataChannel() { return channel; }
    addTrack() { return {}; }
    async createOffer() { return {}; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    localDescription = { sdp: "v=0" };
    close() {}
  });
  vi.stubGlobal("Audio", class { style = {}; setAttribute() {} pause() {} remove() {} });
  const noop = () => undefined;
  vi.stubGlobal("document", { body: { appendChild: noop }, addEventListener: noop, removeEventListener: noop, visibilityState: "visible" });
  vi.stubGlobal("window", { addEventListener: noop, removeEventListener: noop, setInterval: () => 1, clearInterval: noop, setTimeout, clearTimeout });
  vi.mocked(assistantApi.startRealtime).mockResolvedValue({ callId: "call", answerSdp: "v=0", sessionUpdate: {} } as never);
  const onTurn = vi.fn();
  const voice = useRealtimeVoice(onTurn, () => ({ type: "page", page: "/assistant" }));
  await voice.start("session", { type: "page", page: "/assistant" });
  const emit = async (...events: Array<Record<string, unknown>>) => {
    for (const event of events) channel.onmessage({ data: JSON.stringify(event) });
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  return { voice, emit, sent, onTurn, state: () => states[0] };
}

// Event order as recorded from a real gpt-realtime-2.1 session.
const speech = (item: string) => [
  { type: "input_audio_buffer.speech_started", item_id: item },
  { type: "input_audio_buffer.speech_stopped", item_id: item },
  { type: "input_audio_buffer.committed", item_id: item },
  { type: "conversation.item.added", item: { id: item, role: "user" } },
];
const transcript = (item: string, text: string) => ({ type: "conversation.item.input_audio_transcription.completed", item_id: item, transcript: text });
const created = (id: string) => ({ type: "response.created", response: { id } });
const toolCall = (id: string) => ({ type: "response.function_call_arguments.done", response_id: id, call_id: `c-${id}`, name: "submit_workrate_turn", arguments: "{}" });
const done = (id: string, status = "completed") => ({ type: "response.done", response: { id, status } });
const replies = (sent: Array<Record<string, any>>) => sent.filter(e => e.type === "response.create");
const request = (index = 0) => vi.mocked(assistantApi.realtimeTurn).mock.calls[index][1];

describe("hands-free realtime voice hook", () => {
  beforeEach(() => {
    states.length = 0;
    vi.mocked(assistantApi.realtimeTurn).mockReset().mockResolvedValue(turnResult as never);
  });

  it("sends the transcribed request once, even when the transcript arrives after the response", async () => {
    const { emit, sent, onTurn } = await connect();
    await emit(...speech("i1"), created("r1"), toolCall("r1"), done("r1"));
    expect(assistantApi.realtimeTurn).not.toHaveBeenCalled();
    await emit(transcript("i1", "Add £28 for paint."));
    expect(assistantApi.realtimeTurn).toHaveBeenCalledTimes(1);
    expect(request().text).toBe("Add £28 for paint.");
    expect(onTurn).toHaveBeenCalledTimes(1);
    expect(replies(sent)).toHaveLength(1);
  });

  it("shows Stop speaking while audio plays, and stopping touches no business action", async () => {
    const { voice, emit, sent, state } = await connect();
    await emit(...speech("i1"), transcript("i1", "How are you?"), created("r1"), { type: "output_audio_buffer.started" }, done("r1"));
    expect(state()).toBe("speaking");
    await emit({ type: "output_audio_buffer.stopped" });
    expect(state()).toBe("listening");
    expect(assistantApi.realtimeTurn).not.toHaveBeenCalled();
    expect(sent.some(e => e.type === "conversation.item.create")).toBe(false);
    expect(voice.interruptAssistant).toBeTypeOf("function");
  });

  it("keeps and shows a pending result when the user interrupts with stop, without speaking over them", async () => {
    let finish!: (value: never) => void;
    vi.mocked(assistantApi.realtimeTurn).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const { emit, sent, onTurn } = await connect();
    await emit(...speech("i1"), transcript("i1", "Add £28 for paint."), created("r1"), toolCall("r1"), done("r1"));
    await emit(...speech("i2"), transcript("i2", "Stop."), created("r2"), done("r2"));
    finish(turnResult as never);
    await emit();
    expect(onTurn).toHaveBeenCalledWith(turnResult);
    expect(assistantApi.realtimeTurn).toHaveBeenCalledTimes(1);
    expect(replies(sent)).toHaveLength(0);
    expect(sent.find(e => e.type === "conversation.item.create")?.item.output).toContain("I've prepared that.");
  });

  it("runs an already issued tool call when speech cancels the response or arrives before its transcript", async () => {
    const { emit } = await connect();
    await emit(...speech("i1"), created("r1"), toolCall("r1"));
    await emit({ type: "input_audio_buffer.speech_started", item_id: "i2" }, done("r1", "cancelled"), transcript("i1", "Add £28 for paint."));
    expect(assistantApi.realtimeTurn).toHaveBeenCalledTimes(1);
    expect(request().text).toBe("Add £28 for paint.");
  });

  it("keeps both halves of a sentence split by a pause", async () => {
    const { emit } = await connect();
    await emit(...speech("i1"), transcript("i1", "Add £28 for paint"));
    await emit(...speech("i2"), transcript("i2", "to the Stone job."), created("r2"), toolCall("r2"), done("r2"));
    expect(request().text).toBe("Add £28 for paint to the Stone job.");
  });

  it("ignores noise: no request, no speech, and the earlier result is still spoken", async () => {
    let finish!: (value: never) => void;
    vi.mocked(assistantApi.realtimeTurn).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const { emit, sent, onTurn } = await connect();
    await emit(...speech("i1"), transcript("i1", "Find the latest enquiry."), created("r1"), toolCall("r1"), done("r1"));
    await emit(...speech("i2"), transcript("i2", "um"), created("r2"), done("r2", "cancelled"));
    finish(turnResult as never);
    await emit();
    expect(onTurn).toHaveBeenCalledTimes(1);
    expect(assistantApi.realtimeTurn).toHaveBeenCalledTimes(1);
    expect(replies(sent)).toHaveLength(1);
  });

  it("drops a tool call whose transcript never arrives, then handles the next request", async () => {
    vi.useFakeTimers();
    try {
      const pending = connect();
      await vi.advanceTimersByTimeAsync(0);
      const { emit } = await pending;
      const push = async (...events: Array<Record<string, unknown>>) => { const p = emit(...events); await vi.advanceTimersByTimeAsync(1); await p; };
      await push(...speech("i1"), created("r1"), toolCall("r1"), done("r1"));
      await vi.advanceTimersByTimeAsync(6_000);
      expect(assistantApi.realtimeTurn).not.toHaveBeenCalled();
      await push(...speech("i2"), transcript("i2", "Show my jobs."), created("r2"), toolCall("r2"), done("r2"));
      expect(request().text).toBe("Show my jobs.");
    } finally { vi.useRealTimers(); }
  });
});
