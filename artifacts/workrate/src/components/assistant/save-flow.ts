import { assistantPageContext, type AssistantAction, type AssistantContext, type AssistantSession } from "@/lib/assistant-api";

export type SaveMode = "quotes" | "enquiries" | "invoices";
export const SAVE_MODES: SaveMode[] = ["quotes", "enquiries", "invoices"];

export const MODE_LABEL: Record<SaveMode, string> = { quotes: "Quotes", enquiries: "Enquiries", invoices: "Invoices" };
export const MODE_TARGET: Record<SaveMode, string> = { quotes: "a draft quote", enquiries: "an enquiry", invoices: "a draft invoice" };
const SAVING_TOOLS: Record<SaveMode, string[]> = {
  quotes: ["create_draft_quote", "update_draft_quote"],
  enquiries: ["create_enquiry", "update_enquiry"],
  invoices: ["create_draft_invoice", "update_draft_invoice"],
};

/** Swipe / arrow step between modes, clamped at the ends. */
export function stepMode(mode: SaveMode, delta: number): SaveMode {
  const i = SAVE_MODES.indexOf(mode) + delta;
  return SAVE_MODES[Math.max(0, Math.min(SAVE_MODES.length - 1, i))];
}


/** A typed save target: the same shape as page context, so /quotes/N stays an enquiry id. */
export type SaveTarget = AssistantContext & { id: number; page: string };

function hrefContext(href: string): SaveTarget | null {
  const c = assistantPageContext(href.split(/[?#]/)[0]);
  return c.type !== "page" && c.id != null && c.page ? (c as SaveTarget) : null;
}

/** Which page/result locations belong to each section. /quotes/N (enquiry-led quote) belongs to Quotes only. */
export function belongsToMode(mode: SaveMode, c: AssistantContext): boolean {
  const page = c.page ?? "";
  if (mode === "quotes") return (c.type === "quote" && page.startsWith("/quotes/manual/")) || (c.type === "enquiry" && /^\/quotes\/\d+$/.test(page));
  if (mode === "enquiries") return c.type === "enquiry" && page.startsWith("/enquiries/");
  return c.type === "invoice" && page.startsWith("/invoices/");
}

/**
 * Context sent with a Save. A remembered target for this session+mode wins, then the
 * current page entity only if it belongs to the selected section. Unrelated entities are dropped.
 */
export function contextForMode(mode: SaveMode, page: AssistantContext, target?: SaveTarget | null): AssistantContext {
  if (target) return target;
  if (page.id != null && belongsToMode(mode, page)) return page;
  return { type: "page", page: page.page };
}

/** Extracts a saved target from an action result link when it belongs to the mode. */
export function targetFromAction(mode: SaveMode, action: AssistantAction): SaveTarget | null {
  if (action.status !== "succeeded" || typeof action.result?.href !== "string") return null;
  // Reads/reminder drafts may link to an existing document, but never saved it.
  if (!SAVING_TOOLS[mode].includes(action.tool)) return null;
  const c = hrefContext(action.result.href);
  return c && belongsToMode(mode, c) ? c : null;
}

/** Rebuilds per-mode targets from a session's succeeded actions (latest wins). */
export function recoverTargets(actions: AssistantAction[]): Partial<Record<SaveMode, SaveTarget>> {
  const out: Partial<Record<SaveMode, SaveTarget>> = {};
  for (const a of actions) for (const m of SAVE_MODES) { const t = targetFromAction(m, a); if (t) out[m] = t; }
  return out;
}

/** Horizontal swipe only: ignores short moves and mostly-vertical scrolls. */
export function swipeDirection(dx: number, dy: number): -1 | 0 | 1 {
  if (Math.abs(dx) < 32 || Math.abs(dx) < Math.abs(dy) * 1.5) return 0;
  return dx < 0 ? 1 : -1;
}

/** Note to show when opening a session: local unsaved draft first, else the last user note. */
export function restoredNote(local: string | undefined, session: AssistantSession): string {
  if (local !== undefined) return local;
  const lastUser = session.messages.map(m => m.role).lastIndexOf("user");
  let note = lastUser < 0 ? "" : session.messages[lastUser].content;
  const prefix = "Voice transcript saved for review (not yet applied):\n";
  for (const message of session.messages.slice(lastUser + 1)) {
    if (message.id.startsWith("audio:") && message.content.startsWith(prefix)) {
      note = appendTranscript(note, message.content.slice(prefix.length));
    }
  }
  return note;
}

/** Recover a reopened destination from actual save actions, never read-only links. */
export function restoredMode(local: SaveMode | undefined, session: AssistantSession | null, fallback: SaveMode): SaveMode {
  if (local) return local;
  for (const action of [...(session?.actions ?? [])].reverse()) {
    const mode = SAVE_MODES.find(m => SAVING_TOOLS[m].includes(action.tool));
    if (mode) return mode;
  }
  return fallback;
}

export type PreparedSave = {
  sessionId: string;
  mode: SaveMode;
  text: string;
  /** Target href (page) at preparation time, or null. */
  target: string | null;
  actionIds: string[];
};

/** A prepared proposal may only be approved if nothing that shaped it has changed. */
export function preparedStillValid(
  p: PreparedSave | null,
  now: { sessionId: string | undefined; mode: SaveMode; text: string; target: string | null },
): boolean {
  return !!p && p.sessionId === now.sessionId && p.mode === now.mode && p.text === now.text.trim() && p.target === now.target;
}

export type SaveStage =
  | { kind: "idle" }
  | { kind: "review"; prepared: PreparedSave }
  | { kind: "saved"; mode: SaveMode; target: SaveTarget | null }
  | { kind: "notSaved"; reason: string };

/** Classifies the result of a prepare call by comparing actions before/after. */
export function classifyPrepare(
  before: AssistantSession | null,
  after: AssistantSession,
  base: Omit<PreparedSave, "actionIds">,
): SaveStage {
  const seen = new Set((before?.actions ?? []).map((a: AssistantAction) => a.id));
  const fresh = after.actions.filter((a: AssistantAction) => !seen.has(a.id));
  const pendingIds = fresh.filter((a: AssistantAction) => a.status === "pending").map((a: AssistantAction) => a.id);
  if (pendingIds.length > 0) return { kind: "review", prepared: { ...base, actionIds: pendingIds } };
  if (fresh.some((a: AssistantAction) => a.status === "failed")) return { kind: "notSaved", reason: "WorkRate could not prepare this. Check the note and try again." };
  const done = fresh.map((a: AssistantAction) => targetFromAction(base.mode, a)).find((t) => t != null);
  if (done) return { kind: "saved", mode: base.mode, target: done };
  return { kind: "notSaved", reason: "Nothing was saved yet. Add a little more detail, then Save again." };
}

/** Outcome after approving prepared actions. */
export function classifyApproval(after: AssistantSession, prepared: PreparedSave): SaveStage {
  const mine = after.actions.filter((a: AssistantAction) => prepared.actionIds.includes(a.id));
  if (mine.length === 0 || mine.some((a: AssistantAction) => a.status === "failed" || a.status === "pending" || a.status === "cancelled")) {
    return { kind: "notSaved", reason: "Not saved. Open Actions to see what needs attention." };
  }
  const target = mine.map((a: AssistantAction) => targetFromAction(prepared.mode, a)).find((t) => t != null) ?? (prepared.target ? hrefContext(prepared.target) : null);
  return { kind: "saved", mode: prepared.mode, target };
}

export function appendTranscript(current: string, text: string): string {
  const t = text.trim();
  if (!t) return current;
  return current.trim() ? `${current.trimEnd()} ${t}` : t;
}
