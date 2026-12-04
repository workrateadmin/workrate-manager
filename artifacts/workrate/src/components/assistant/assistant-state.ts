import type { AssistantAction } from "@/lib/assistant-api";
import type { CaptureMode } from "./capture-modes";

export function newRequestId(): string {
  return crypto.randomUUID();
}

export type FriendlyError = { title: string; detail: string; reference?: string; retryable: boolean };

/** Turns any thrown error (ApiError, network TypeError, etc.) into an actionable message. */
export function describeAssistantError(err: unknown): FriendlyError {
  const e = err as { status?: number; data?: unknown; message?: string; headers?: Headers } | null;
  const status = typeof e?.status === "number" ? e.status : undefined;
  const data = (e?.data && typeof e.data === "object" ? e.data : {}) as Record<string, unknown>;
  const pick = (k: string) => (typeof data[k] === "string" ? (data[k] as string) : undefined);
  const reference = pick("reference") ?? pick("requestId") ?? pick("ref") ?? e?.headers?.get?.("x-request-id") ?? undefined;
  const serverMsg = pick("error") ?? pick("message");
  if (status === undefined) {
    return { title: "Connection problem", detail: "WorkRate could not be reached. Check your signal and retry; your request will not be duplicated.", retryable: true };
  }
  if (status === 503) {
    return { title: "Assistant not available yet", detail: serverMsg ?? "The assistant is not set up on this account yet. The rest of WorkRate works as normal.", reference, retryable: true };
  }
  if (status === 401 || status === 403) {
    return { title: "Not signed in", detail: serverMsg ?? "Your session has expired. Refresh the page and sign in again.", reference, retryable: false };
  }
  if (status === 404) return { title: "Not found", detail: serverMsg ?? "That conversation no longer exists. Start a new one.", reference, retryable: false };
  if (status === 409) return { title: "Already handled", detail: serverMsg ?? "This was already processed. Reload the conversation to see the latest state.", reference, retryable: true };
  if (status === 413) return { title: "Recording too long", detail: serverMsg ?? "Record a shorter clip and try again.", reference, retryable: false };
  if (status === 429) return { title: "Too many requests", detail: serverMsg ?? "Wait a moment, then retry.", reference, retryable: true };
  if (status >= 500) return { title: "Something went wrong", detail: serverMsg ?? "The server hit a problem. Retry, and quote the reference if it keeps happening.", reference, retryable: true };
  return { title: "Request not accepted", detail: serverMsg ?? e?.message ?? "Check the details and try again.", reference, retryable: status === 408 };
}

/** Only same-origin relative app paths are rendered as links. */
export function safeInternalHref(href: unknown): string | null {
  if (typeof href !== "string") return null;
  const h = href.trim();
  if (!h.startsWith("/") || h.startsWith("//") || h.startsWith("/\\")) return null;
  if (/[\s<>"'`]/.test(h) || /^\/+[a-z]+:/i.test(h)) return null;
  return h;
}

export type JsonValidation = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

export function validateJsonPayload(text: string): JsonValidation {
  if (!text.trim()) return { ok: false, error: "Payload cannot be empty." };
  try {
    const v = JSON.parse(text);
    if (v === null || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: "Payload must be a JSON object, e.g. { \"key\": \"value\" }." };
    return { ok: true, value: v as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: `Invalid JSON: ${(err as Error).message}` };
  }
}

const MIME_CANDIDATES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/mp4;codecs=mp4a.40.2", "audio/aac"];

/** Picks a supported recording type; Safari falls back to audio/mp4. Empty string lets the browser decide. */
export function pickRecorderMime(isSupported: (t: string) => boolean): string {
  for (const t of MIME_CANDIDATES) {
    try { if (isSupported(t)) return t; } catch { /* ignore */ }
  }
  return "";
}

export function describeMicError(err: unknown): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "Microphone access was blocked. Allow the microphone for this site in your browser settings, then try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found on this device.";
  if (name === "NotReadableError") return "The microphone is in use by another app. Close it and try again.";
  return "Voice recording is not supported in this browser. Type your message instead.";
}

export function pendingActions(actions: AssistantAction[]): AssistantAction[] {
  return actions.filter((a) => a.status === "pending");
}

/** A Save in Quotes mode is explicit consent to save a draft, not an issued document. */
export function requiresTemporaryQuoteCapture(mode: CaptureMode, captureAlreadyEnabled: boolean): boolean {
  return mode === "quotes" && !captureAlreadyEnabled;
}

/** Monotonic epoch: async results from an older epoch (e.g. previous account) are discarded. */
export function createEpoch() {
  let current = 0;
  return {
    bump: () => ++current,
    get: () => current,
    isCurrent: (e: number) => e === current,
  };
}

/**
 * Guards an async start (e.g. mic permission prompt): only one start in flight,
 * and cancel() invalidates any pending start so a late result is discarded.
 */
export function createStartGate() {
  let generation = 0;
  let inFlight: number | null = null;
  return {
    begin: (): number | null => {
      if (inFlight !== null) return null;
      inFlight = ++generation;
      return inFlight;
    },
    /** Returns true if this start is still valid; always releases the in-flight slot for it. */
    settle: (token: number): boolean => {
      const valid = token === generation && inFlight === token;
      if (inFlight === token) inFlight = null;
      return valid;
    },
    cancel: () => { generation++; inFlight = null; },
    pending: () => inFlight !== null,
  };
}

const ASSISTANT_SECTIONS = ["dashboard", "enquiries", "quotes", "jobs", "schedule", "invoices", "finance", "ai-receptionist", "integrations", "settings"];

/** Assistant UI is shown only on authenticated app sections (not public, auth or onboarding routes). */
export function isAssistantRoute(path: string): boolean {
  const clean = path.split(/[?#]/)[0];
  const first = clean.split("/").filter(Boolean)[0];
  return !!first && ASSISTANT_SECTIONS.includes(first) && (clean === `/${first}` || clean.startsWith(`/${first}/`));
}

/** After a voice chunk is transcribed: capture on saves it straight to the draft; off puts it in the composer for review. */
export function transcriptRoute(capture: boolean, text: string | undefined | null): "autosave" | "composer" | "ignore" {
  if (!text || !text.trim()) return "ignore";
  return capture ? "autosave" : "composer";
}
