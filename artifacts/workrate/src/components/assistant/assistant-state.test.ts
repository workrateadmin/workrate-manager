import { describe, it, expect } from "vitest";
import { describeAssistantError, safeInternalHref, validateJsonPayload, pickRecorderMime, createEpoch, describeMicError, requiresTemporaryQuoteCapture } from "./assistant-state";

describe("safeInternalHref", () => {
  it("allows internal paths", () => expect(safeInternalHref("/quotes/12")).toBe("/quotes/12"));
  it("rejects external and script urls", () => {
    for (const h of ["https://evil.com", "//evil.com", "javascript:alert(1)", "/\\evil.com", "/a b", 5, undefined]) {
      expect(safeInternalHref(h)).toBeNull();
    }
  });
});

describe("validateJsonPayload", () => {
  it("accepts objects", () => expect(validateJsonPayload('{"a":1}')).toEqual({ ok: true, value: { a: 1 } }));
  it("rejects arrays, primitives and bad json", () => {
    expect(validateJsonPayload("[1]").ok).toBe(false);
    expect(validateJsonPayload("3").ok).toBe(false);
    expect(validateJsonPayload("{a:").ok).toBe(false);
    expect(validateJsonPayload(" ").ok).toBe(false);
  });
});

describe("describeAssistantError", () => {
  it("treats network failures as retryable", () => expect(describeAssistantError(new TypeError("fetch failed")).retryable).toBe(true));
  it("handles 503 migration-not-applied with reference", () => {
    const r = describeAssistantError({ status: 503, data: { reference: "ref-1" } });
    expect(r.title).toMatch(/not available/);
    expect(r.reference).toBe("ref-1");
  });
  it("does not retry auth errors", () => expect(describeAssistantError({ status: 401 }).retryable).toBe(false));
});

describe("pickRecorderMime", () => {
  it("prefers webm", () => expect(pickRecorderMime(() => true)).toBe("audio/webm;codecs=opus"));
  it("falls back to mp4 for Safari", () => expect(pickRecorderMime((t) => t.startsWith("audio/mp4"))).toBe("audio/mp4"));
  it("returns empty when nothing supported", () => expect(pickRecorderMime(() => false)).toBe(""));
});

describe("misc", () => {
  it("epoch invalidates older results", () => {
    const e = createEpoch();
    const a = e.bump();
    e.bump();
    expect(e.isCurrent(a)).toBe(false);
  });
  it("mic permission message", () => expect(describeMicError({ name: "NotAllowedError" })).toMatch(/blocked/));
});

import { createStartGate } from "./assistant-state";
describe("createStartGate", () => {
  it("blocks overlapping starts", () => {
    const g = createStartGate();
    const t = g.begin();
    expect(t).not.toBeNull();
    expect(g.begin()).toBeNull();
    expect(g.settle(t!)).toBe(true);
    expect(g.begin()).not.toBeNull();
  });
  it("cancel invalidates a pending start and frees the slot", () => {
    const g = createStartGate();
    const t = g.begin()!;
    g.cancel();
    expect(g.pending()).toBe(false);
    expect(g.settle(t)).toBe(false);
    const t2 = g.begin()!;
    expect(g.settle(t)).toBe(false);
    expect(g.pending()).toBe(true);
    expect(g.settle(t2)).toBe(true);
  });
});

import { isAssistantRoute } from "./assistant-state";
describe("isAssistantRoute", () => {
  it("allows authenticated app sections", () => {
    for (const p of ["/dashboard", "/quotes/manual/4", "/enquiries/2/quote", "/settings?tab=x", "/ai-receptionist", "/integrations/whatsapp"]) expect(isAssistantRoute(p)).toBe(true);
  });
  it("hides on public, auth and onboarding routes", () => {
    for (const p of ["/", "/sign-in", "/sign-up/verify", "/onboarding", "/dashboards", "/quotesx", "/widget/abc"]) expect(isAssistantRoute(p)).toBe(false);
  });
});

import { transcriptRoute } from "./assistant-state";
describe("transcriptRoute", () => {
  it("autosaves only when capture is on", () => {
    expect(transcriptRoute(true, "two sockets in kitchen")).toBe("autosave");
    expect(transcriptRoute(false, "two sockets in kitchen")).toBe("composer");
  });
  it("ignores empty transcripts", () => {
    expect(transcriptRoute(true, "  ")).toBe("ignore");
    expect(transcriptRoute(false, undefined)).toBe("ignore");
  });
});

describe("quote-mode Save", () => {
  it("temporarily opts into draft-only persistence when Save is pressed", () => {
    expect(requiresTemporaryQuoteCapture("quotes", false)).toBe(true);
    expect(requiresTemporaryQuoteCapture("quotes", true)).toBe(false);
    expect(requiresTemporaryQuoteCapture("enquiries", false)).toBe(false);
    expect(requiresTemporaryQuoteCapture("invoices", false)).toBe(false);
  });
});
