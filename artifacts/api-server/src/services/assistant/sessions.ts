import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { db, assistantSessionsTable as sessions, assistantActionsTable as audit, companiesTable, quotesTable } from "@workspace/db";
import { tenantEntitlements } from "../billing/authorization";
import { AssistantError, mayAutosave, parseTool, writeTools, type SessionState, type Action, type PageContext, type SaveMode } from "./contracts";
import { executeTool, targetVersion, ownedQuote, assertEditableDraft, type AssistantTx } from "./tools";
import { planTurn, transcribeChunk, type AssistantPlan } from "./provider";

const scope = (owner: string, id: string) => and(eq(sessions.ownerUserId, owner), eq(sessions.id, id));
export type AssistantProviders = { plan: typeof planTurn; transcribe: typeof transcribeChunk };
const providers: AssistantProviders = { plan: planTurn, transcribe: transcribeChunk };

export async function createSession(owner: string, requestId: string) {
  const [company] = await db.select({ id: companiesTable.id }).from(companiesTable).where(eq(companiesTable.ownerUserId, owner)).limit(1);
  if (!company) throw new AssistantError("Complete your business profile before using WorkRate Assistant.", 409);
  const id = createHash("sha256").update(`${owner}:${requestId}`).digest("hex");
  const state: SessionState = { id, messages: [], actions: [], capture: false, requests: [], transcriptions: {} };
  await db.insert(sessions).values({ id, ownerUserId: owner, companyId: company.id, state }).onConflictDoNothing();
  return readSession(owner, id);
}
export async function readSession(owner: string, id: string) {
  const [row] = await db.select().from(sessions).where(scope(owner, id)).limit(1);
  if (!row) throw new AssistantError("Conversation not found.", 404);
  return row.state as SessionState;
}
export async function listSessions(owner: string) {
  const rows = await db.select().from(sessions).where(eq(sessions.ownerUserId, owner)).orderBy(desc(sessions.updatedAt)).limit(30);
  return rows.map(row => ({ id: row.id, updatedAt: row.updatedAt.toISOString(),
    title: (row.state as SessionState).messages.find(m => m.role === "user")?.content.slice(0, 90) || "New conversation" }));
}
async function locked<T>(owner: string, id: string, fn: (tx: AssistantTx, state: SessionState) => Promise<T>) {
  return db.transaction(async tx => {
    const [row] = await tx.select().from(sessions).where(scope(owner, id)).for("update");
    if (!row) throw new AssistantError("Conversation not found.", 404);
    const state = row.state as SessionState;
    const result = await fn(tx, state);
    await tx.update(sessions).set({ state, updatedAt: new Date() }).where(scope(owner, id));
    return result;
  });
}
async function logAction(tx: AssistantTx, owner: string, state: SessionState, action: Action, approval: string, requestId: string) {
  const match = action.result?.href?.match(/^\/(quotes|enquiries|jobs|invoices)\/(\d+)/);
  await tx.insert(audit).values({
    id: randomUUID(), sessionId: state.id, ownerUserId: owner, action: action.tool, approval,
    requestId, outcome: action.status, recordType: match?.[1] ?? null, recordId: match ? Number(match[2]) : null,
  });
}
/** Reserve a bounded provider attempt durably BEFORE any provider call.
 * Per-owner advisory lock prevents concurrent tabs/instances exceeding the daily cap.
 * Failures consume an attempt too; retries of one request never incur duplicate spend.
 */
async function reserveProvider(owner: string, sessionId: string, requestId: string) {
  const entitlement = await tenantEntitlements(owner);
  if (entitlement.access === "none") throw new AssistantError("An active WorkRate subscription is required to use the assistant.", 402);
  await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`assistant-provider:${owner}`}))`);
    const [existing] = await tx.select({ outcome: audit.outcome }).from(audit).where(and(eq(audit.sessionId, sessionId), eq(audit.requestId, requestId))).limit(1);
    if (existing) throw new AssistantError(existing.outcome === "failed"
      ? "The previous attempt failed without changing records. Edit your message and send it again to start a new attempt."
      : "This request is already being processed. Reload the conversation to see its saved result.", 409);
    const since = new Date(); since.setUTCHours(0, 0, 0, 0);
    const [usage] = await tx.select({ count: sql<number>`count(*)::int` }).from(audit)
      .where(and(eq(audit.ownerUserId, owner), eq(audit.action, "provider_request"), gte(audit.createdAt, since)));
    if ((usage?.count ?? 0) >= 100) throw new AssistantError("The assistant's daily safety limit of 100 text/audio requests has been reached. You can still use all normal WorkRate editors.", 429);
    await tx.insert(audit).values({ id: randomUUID(), sessionId, ownerUserId: owner, action: "provider_request", approval: "requested", outcome: "reserved", requestId });
  });
}
async function finishProvider(owner: string, sessionId: string, requestId: string, outcome: string) {
  await db.update(audit).set({ outcome }).where(and(eq(audit.ownerUserId, owner), eq(audit.sessionId, sessionId), eq(audit.requestId, requestId)));
}
async function currentRecord(tx: AssistantTx, owner: string, context: PageContext, state: SessionState) {
  if (state.capture && state.activeQuoteId) return (await executeTool(tx, owner, "read_quote", { id: state.activeQuoteId })).data;
  if (!context.id || context.type === "page") return null;
  if (context.type === "enquiry" && /^\/quotes\/\d+$/.test(context.page ?? "")) {
    await executeTool(tx, owner, "read_enquiry", { id: context.id });
    const [quote] = await tx.select({ id: quotesTable.id }).from(quotesTable)
      .where(and(eq(quotesTable.enquiryId, context.id), eq(quotesTable.documentType, "quote"))).limit(1);
    if (quote) return (await executeTool(tx, owner, "read_quote", { id: quote.id })).data;
  }
  const tool = context.type === "invoice" ? "read_invoice" : context.type === "quote" ? "read_quote" : context.type === "job" ? "read_job" : "read_enquiry";
  return (await executeTool(tx, owner, tool, { id: context.id })).data;
}
function formatResult(result: Awaited<ReturnType<typeof executeTool>>) {
  return result.text + (result.data ? `\n\n${JSON.stringify(result.data, null, 2)}` : "");
}
export function assertActionTarget(state: SessionState, action: Action, text: string, context: PageContext, current: unknown) {
  if (!writeTools.has(action.tool) || action.input.id == null) return;
  const type = action.tool.includes("invoice") ? "invoice" : action.tool.includes("quote") ? "quote" : action.tool.includes("enquiry") ? "enquiry" : "job";
  const target = Number(action.input.id);
  if (type === "quote" && state.capture && state.activeQuoteId === target) return;
  const record = current && typeof current === "object" ? current as Record<string, unknown> : {};
  const currentType = record.documentType ? (record.documentType === "quote" ? "quote" : "invoice")
    : context.type === "job" || context.type === "enquiry" ? context.type : undefined;
  if (currentType === type && record.id === target) return;
  if (new RegExp(`\\b${type}\\s*(?:number\\s*|#)?${target}\\b`, "i").test(text)) return;
  const search = [...state.actions].reverse().find(a => a.tool === "search_customers" && a.status === "succeeded");
  const matches = search?.candidates?.filter(c => c.type === type) ?? [];
  if (matches.length === 1 && matches[0].id === target) return;
  throw new AssistantError(`Please open the intended ${type}, or state its ${type} number. I will not guess which record to change.`);
}
export async function processMessage(owner: string, id: string, input: { requestId: string; text: string; context: PageContext; saveMode?: SaveMode }, provider: AssistantProviders = providers) {
  const old = await readSession(owner, id);
  if (old.requests.includes(input.requestId)) return old;
  if (old.messages.length >= 500) throw new AssistantError("This conversation is full. Start a new conversation; your quote data is already saved.", 409);
  // Keep captured text even if the model times out or the browser loses signal.
  // A saved user message is not an executed business action.
  await locked(owner, id, async (_tx, state) => {
    // Capture/review UI always prepares for an explicit Save, even in old opted-in sessions.
    if (input.saveMode) state.capture = false;
    if (!state.messages.some(m => m.id === input.requestId)) state.messages.push({ id: input.requestId, role: "user", content: input.text });
  });
  const reservation = `model:${input.requestId}`;
  await reserveProvider(owner, id, reservation);
  try {
    const result = await locked(owner, id, async (tx, state) => {
      if (state.requests.includes(input.requestId)) return state;
      const record = await currentRecord(tx, owner, input.context, state);
      if (JSON.stringify(record ?? null).length > 60000) throw new AssistantError("This record is too large for the assistant to review safely. Use its normal WorkRate editor.");
      const plan: AssistantPlan = await provider.plan({ ...state, messages: state.messages.filter(m => m.id !== input.requestId && m.id !== `audio:${input.requestId}`) }, input.text, input.context, record, input.saveMode);
      const messages = [
        { id: input.requestId, role: "user" as const, content: input.text },
        { id: randomUUID(), role: "assistant" as const, content: plan.reply },
      ];
      if (plan.tool) {
        const parsed = parseTool(plan.tool, plan.input ?? {});
        if (input.saveMode && writeTools.has(parsed.tool)) {
          const allowed: Record<SaveMode, string[]> = {
            quotes: ["create_draft_quote", "update_draft_quote"],
            enquiries: ["create_enquiry", "update_enquiry"],
            invoices: ["create_draft_invoice", "update_draft_invoice"],
          };
          if (!allowed[input.saveMode].includes(parsed.tool)) throw new AssistantError(`This note is set to ${input.saveMode}. Choose that section's draft action, or change the selected mode.`);
          const row = record && typeof record === "object" ? record as Record<string, unknown> : null;
          const sameDestination = row?.id && (input.saveMode === "enquiries" ? !row.documentType && input.context.type === "enquiry" : row.documentType === (input.saveMode === "quotes" ? "quote" : "invoice"));
          if (sameDestination && parsed.tool.startsWith("create_")) throw new AssistantError("This capture already targets a saved record. Update that record, or start a new capture to create another.");
        }
        const action: Action = { id: randomUUID(), ...parsed, title: plan.title || parsed.tool.replaceAll("_", " "), status: "pending", sourceText: input.text };
        assertActionTarget(state, action, input.text, input.context, record);
        action.recordVersion = await targetVersion(tx, owner, action.tool, action.input);
        if (!writeTools.has(action.tool) || mayAutosave(state, action)) {
          const result = await executeTool(tx, owner, action.tool, action.input, input.text, action.recordVersion);
          action.status = "succeeded"; action.result = { text: formatResult(result), href: result.href };
          action.candidates = result.candidates;
          messages[1].content += `\n\n${formatResult(result)}`;
          if (mayAutosave(state, action) && result.recordType === "quote") state.activeQuoteId = result.recordId;
          await logAction(tx, owner, state, action, writeTools.has(action.tool) ? "capture_opt_in" : "read_only", input.requestId);
        }
        state.actions.push(action);
      }
      state.messages = state.messages.filter(m => m.id !== input.requestId && m.id !== `audio:${input.requestId}`);
      state.messages.push(...messages); state.requests.push(input.requestId);
      await tx.update(audit).set({ outcome: "succeeded" }).where(and(eq(audit.ownerUserId, owner), eq(audit.sessionId, id), eq(audit.requestId, reservation)));
      return state;
    });
    return result;
  } catch (error) {
    // A lost COMMIT acknowledgement must not be reported as an unapplied write.
    const recovered = await readSession(owner, id);
    if (recovered.requests.includes(input.requestId)) return recovered;
    await finishProvider(owner, id, reservation, "failed");
    await locked(owner, id, async (_tx, state) => {
      const failureId = `failed:${input.requestId}`;
      if (!state.messages.some(m => m.id === failureId)) state.messages.push({
        id: failureId, role: "assistant",
        content: error instanceof AssistantError ? `Not applied: ${error.message}` : "This request was not applied. Your captured text is saved above. Edit and resend it to try again.",
      });
    });
    throw error;
  }
}
export async function decideAction(owner: string, id: string, actionId: string, decision: "approve" | "cancel", edited?: Record<string, unknown>) {
  return locked(owner, id, async (tx, state) => {
    const action = state.actions.find(a => a.id === actionId);
    if (!action) throw new AssistantError("Proposed action not found.", 404);
    if (action.status !== "pending") return state; // concurrent/retried approvals execute only once
    if (decision === "cancel") {
      action.status = "cancelled";
      await logAction(tx, owner, state, action, "cancelled", action.id);
      return state;
    }
    if (!writeTools.has(action.tool)) throw new AssistantError("This is not an editable record action.");
    // The approved edit cannot change action type or target record, nor bypass schemas.
    const next = parseTool(action.tool, edited ?? action.input);
    if (next.input.id !== action.input.id) throw new AssistantError("The target record cannot be changed in an approval. Ask for a new action.");
    try {
      const result = await tx.transaction(savepoint => executeTool(savepoint, owner, action.tool, next.input, action.sourceText ?? "", action.recordVersion));
      action.input = next.input; action.status = "succeeded"; action.result = { text: result.text, href: result.href };
      state.messages.push({ id: randomUUID(), role: "assistant", content: result.text });
    } catch (error) {
      action.status = "failed";
      action.result = { text: error instanceof AssistantError ? error.message : "The action could not be completed. No changes were saved. Ask again to prepare a new action." };
      state.messages.push({ id: randomUUID(), role: "assistant", content: action.result.text });
    }
    await logAction(tx, owner, state, action, "approved", action.id);
    return state;
  });
}
export async function setCapture(owner: string, id: string, enabled: boolean, quoteId?: number) {
  return locked(owner, id, async (tx, state) => {
    if (enabled) {
      const target = quoteId ?? state.activeQuoteId;
      if (target) {
        const quote = await ownedQuote(tx, owner, target);
        assertEditableDraft(quote);
        if (quote.enquiryId != null) throw new AssistantError("On-site capture uses a manual draft quote. Use normal approval to edit an enquiry-generated draft.");
      }
      state.activeQuoteId = target;
    }
    state.capture = enabled;
    await tx.insert(audit).values({ id: randomUUID(), sessionId: id, ownerUserId: owner, action: "draft_capture",
      approval: enabled ? "opt_in" : "stopped", outcome: "succeeded", requestId: randomUUID(), recordId: state.activeQuoteId, recordType: "quote" });
    return state;
  });
}
export async function transcribe(owner: string, id: string, requestId: string, bytes: Buffer, mime: string, provider: AssistantProviders = providers) {
  const state = await readSession(owner, id);
  if (Object.hasOwn(state.transcriptions, requestId)) return { text: state.transcriptions[requestId], session: state };
  if (state.messages.length >= 500 || Object.keys(state.transcriptions).length >= 200) throw new AssistantError("This conversation is full. Start a new conversation; your saved quotes remain available.", 409);
  await reserveProvider(owner, id, `audio:${requestId}`);
  try {
    const text = (await provider.transcribe(bytes, mime)).trim().slice(0, 12000);
    if (!text) throw new AssistantError("No speech was recognised. Try a shorter recording.");
    const saved = await locked(owner, id, async (tx, current) => {
      current.transcriptions[requestId] = text;
      current.messages.push({ id: `audio:${requestId}`, role: "assistant", content: `Voice transcript saved for review (not yet applied):\n${text}` });
      await tx.update(audit).set({ outcome: "succeeded" }).where(and(eq(audit.ownerUserId, owner), eq(audit.sessionId, id), eq(audit.requestId, `audio:${requestId}`)));
      return current;
    });
    return { text, session: saved };
  } catch (error) {
    await finishProvider(owner, id, `audio:${requestId}`, "failed");
    throw error;
  }
}
