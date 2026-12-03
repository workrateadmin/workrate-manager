import { describe, it, expect } from "vitest";
import type { AssistantAction, AssistantSession } from "@/lib/assistant-api";
import { transcriptRoute } from "./assistant-state";
import {
  appendTranscript, classifyApproval, classifyPrepare, contextForMode, preparedStillValid, recoverTargets, restoredNote, restoredMode, stepMode, swipeDirection, targetFromAction,
} from "./save-flow";

const act = (id: string, status: AssistantAction["status"], href?: string): AssistantAction =>
  ({ id, tool: href?.startsWith("/invoices/") ? "create_draft_invoice" : href?.startsWith("/enquiries/") ? "create_enquiry" : "create_draft_quote", title: id, input: {}, status, result: href ? { text: "ok", href } : undefined } as AssistantAction);
const sess = (actions: AssistantAction[]): AssistantSession => ({ id: "s1", messages: [], actions, capture: false });

describe("mode switching", () => {
  it("steps and clamps", () => {
    expect(stepMode("quotes", 1)).toBe("enquiries");
    expect(stepMode("invoices", 1)).toBe("invoices");
    expect(stepMode("quotes", -1)).toBe("quotes");
  });
  it("swipe ignores taps and vertical scrolls", () => {
    expect(swipeDirection(-60, 5)).toBe(1);
    expect(swipeDirection(60, 5)).toBe(-1);
    expect(swipeDirection(10, 0)).toBe(0);
    expect(swipeDirection(40, 80)).toBe(0);
  });
});

describe("contextForMode", () => {
  const quotePage = { type: "quote" as const, id: 4, page: "/quotes/manual/4" };
  it("keeps a matching page entity", () => expect(contextForMode("quotes", quotePage)).toEqual(quotePage));
  it("ignores unrelated entities", () => expect(contextForMode("invoices", quotePage)).toEqual({ type: "page", page: "/quotes/manual/4" }));
  it("prefers remembered target", () => {
    const t = { type: "invoice" as const, id: 9, page: "/invoices/9" };
    expect(contextForMode("invoices", quotePage, t)).toEqual(t);
  });
  it("keeps enquiry-led /quotes/N context for Quotes only", () => {
    const p = { type: "enquiry" as const, id: 7, page: "/quotes/7" };
    expect(contextForMode("quotes", p)).toEqual(p);
    expect(contextForMode("enquiries", p)).toEqual({ type: "page", page: "/quotes/7" });
    const e = { type: "enquiry" as const, id: 7, page: "/enquiries/7" };
    expect(contextForMode("enquiries", e)).toEqual(e);
    expect(contextForMode("quotes", e)).toEqual({ type: "page", page: "/enquiries/7" });
  });
});

describe("staged save", () => {
  const base = { sessionId: "s1", mode: "quotes" as const, text: "gates", target: null };
  it("first save prepares a review, never approves", () => {
    const r = classifyPrepare(sess([act("old", "pending")]), sess([act("old", "pending"), act("a1", "pending")]), base);
    expect(r).toEqual({ kind: "review", prepared: { ...base, actionIds: ["a1"] } });
  });
  it("reports not saved when nothing happened", () => {
    expect(classifyPrepare(sess([]), sess([]), base).kind).toBe("notSaved");
  });
  it("approval only valid when note, mode and target unchanged", () => {
    const p = { ...base, actionIds: ["a1"] };
    expect(preparedStillValid(p, { sessionId: "s1", mode: "quotes", text: " gates ", target: null })).toBe(true);
    expect(preparedStillValid(p, { sessionId: "s1", mode: "quotes", text: "gates 2", target: null })).toBe(false);
    expect(preparedStillValid(p, { sessionId: "s1", mode: "invoices", text: "gates", target: null })).toBe(false);
    expect(preparedStillValid(p, { sessionId: "s1", mode: "quotes", text: "gates", target: "/quotes/3" })).toBe(false);
  });
  it("approval links the saved target for follow-up saves", () => {
    const r = classifyApproval(sess([act("a1", "succeeded", "/quotes/manual/12")]), { ...base, actionIds: ["a1"] });
    expect(r).toEqual({ kind: "saved", mode: "quotes", target: { type: "quote", id: 12, page: "/quotes/manual/12" } });
  });
  it("cancelled or failed approvals are not saved", () => {
    expect(classifyApproval(sess([act("a1", "failed")]), { ...base, actionIds: ["a1"] }).kind).toBe("notSaved");
    expect(classifyApproval(sess([act("a1", "cancelled")]), { ...base, actionIds: ["a1"] }).kind).toBe("notSaved");
  });
  it("only matching section links count as targets", () => {
    expect(targetFromAction("invoices", act("a", "succeeded", "/quotes/manual/1"))).toBeNull();
    expect(targetFromAction("enquiries", act("a", "succeeded", "/enquiries/5"))).toEqual({ type: "enquiry", id: 5, page: "/enquiries/5" });
    expect(targetFromAction("enquiries", act("a", "succeeded", "/quotes/5"))).toBeNull();
    expect(targetFromAction("quotes", act("a", "succeeded", "/quotes/5"))).toEqual({ type: "enquiry", id: 5, page: "/quotes/5" });
  });
});

describe("voice routing and no autosave", () => {
  it("transcripts only append text, even with legacy capture", () => {
    expect(transcriptRoute(true, "two sockets")).toBe("composer");
    expect(appendTranscript("Front door", " two sockets ")).toBe("Front door two sockets");
    expect(appendTranscript("", "hi")).toBe("hi");
    expect(appendTranscript("keep", "  ")).toBe("keep");
  });
});

describe("reopened sessions", () => {
  it("restores the last Save destination unless there is an explicit local selection", () => {
    const session = sess([act("invoice", "succeeded", "/invoices/8"), { ...act("read", "succeeded", "/quotes/manual/9"), tool: "read_quote" }]);
    expect(restoredMode(undefined, session, "quotes")).toBe("invoices");
    expect(restoredMode("enquiries", session, "quotes")).toBe("enquiries");
    expect(restoredMode(undefined, sess([]), "quotes")).toBe("quotes");
  });
  it("never reports a read/reminder as a saved draft or chooses it as a save target", () => {
    const read = { ...act("read", "succeeded", "/invoices/9"), tool: "read_invoice" };
    expect(targetFromAction("invoices", read)).toBeNull();
    expect(recoverTargets([read])).toEqual({});
    expect(classifyPrepare(sess([]), sess([read]), { sessionId: "s1", mode: "invoices", text: "Read this", target: null }).kind).toBe("notSaved");
  });
  it("restores stopped voice clips that have not been submitted for Save yet", () => {
    const audio = (text: string, id: string) => ({ id: `audio:${id}`, role: "assistant" as const, content: `Voice transcript saved for review (not yet applied):\n${text}` });
    expect(restoredNote(undefined, { ...sess([]), messages: [audio("Gates 2.6m wide", "1")] })).toBe("Gates 2.6m wide");
    expect(restoredNote(undefined, { ...sess([]), messages: [
      audio("Earlier note", "1"), { id: "user", role: "user", content: "Gates 2.6m wide" },
      audio("1.8m high", "2"), audio("Painted white", "3"),
    ] })).toBe("Gates 2.6m wide 1.8m high Painted white");
  });
  it("recovers per-mode targets from succeeded actions, latest wins", () => {
    const t = recoverTargets([act("a", "succeeded", "/quotes/manual/1"), act("b", "succeeded", "/quotes/3"), act("c", "pending", "/invoices/2"), act("d", "succeeded", "/invoices/8")]);
    expect(t.quotes).toEqual({ type: "enquiry", id: 3, page: "/quotes/3" });
    expect(t.invoices?.id).toBe(8);
    expect(t.enquiries).toBeUndefined();
  });
  it("restores local unsaved note first, else last user note", () => {
    const s: AssistantSession = { ...sess([]), messages: [
      { id: "1", role: "user", content: "first" }, { id: "2", role: "assistant", content: "ok" }, { id: "3", role: "user", content: "gates 2.6m" },
    ] as AssistantSession["messages"] };
    expect(restoredNote(undefined, s)).toBe("gates 2.6m");
    expect(restoredNote("", s)).toBe("");
    expect(restoredNote(undefined, sess([]))).toBe("");
  });
});
