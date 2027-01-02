import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { db, assistantSessionsTable as sessions, assistantActionsTable as audit, companiesTable, quotesTable } from "@workspace/db";
import { featureAccess, tenantEntitlements } from "../billing/authorization";
import {
  AssistantError, MAX_READ_TOOL_STEPS, MAX_REASONING_DURATION_MS, mayAutosave, parseTool, writeTools,
  type SessionState, type Action, type PageContext, type ReadToolStep, type SearchMatchQuality, type VoiceConflictDetails,
} from "./contracts";
import {
  executeTool, targetVersion, ownedQuote, ownedJob, assertEditableDraft,
  previewAssistantAction, type AssistantTx,
} from "./tools";
import { planTurn, synthesizeTurn, transcribeChunk, type AssistantPlan } from "./provider";
import { hangupRealtimeCall } from "./realtime";
import {
  activeOptions, asksForChange, choiceQuestion, choose, describeOption, ensureMemory, pageKey,
  present, rememberResult, resolveSelection, type RecordOption, type RecordType,
} from "./memory";

const scope = (owner: string, id: string) => and(eq(sessions.ownerUserId, owner), eq(sessions.id, id));
export type AssistantProviders = { plan: typeof planTurn; synthesize?: typeof synthesizeTurn; transcribe: typeof transcribeChunk };
const providers: AssistantProviders = { plan: planTurn, synthesize: synthesizeTurn, transcribe: transcribeChunk };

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
      : "I'm already working on that request. You don't need to submit it again.", 409);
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
  const tool = context.type === "quote" || context.type === "invoice" ? "read_quote" : context.type === "job" ? "read_job" : "read_enquiry";
  return (await executeTool(tx, owner, tool, { id: context.id })).data;
}
function quoteSourceForAction(state: SessionState) {
  const previous = [...state.actions].reverse().find(action =>
    (action.tool === "create_draft_quote" || action.tool === "update_draft_quote") &&
    action.status === "succeeded" && action.result?.text,
  );
  let start = 0;
  const previousResult = previous?.result?.text ? cleanUserText(previous.result.text) : undefined;
  if (previousResult) {
    let savedAt = -1;
    for (let index = 0; index < state.messages.length; index++) {
      const message = state.messages[index];
      if (message.role === "assistant" && message.content.startsWith(previousResult)) savedAt = index;
    }
    if (savedAt >= 0) start = savedAt + 1;
  }
  return state.messages.slice(start).filter(message => message.role === "user")
    .map(message => message.content.trim())
    .filter(text => text && !/^(?:please\s+)?(?:save|save it|save this|create quote|make quote|draft it)[.! ]*$/i.test(text))
    .join("\n");
}
function formatResult(result: Awaited<ReturnType<typeof executeTool>>) {
  return result.text + (result.data ? `\n\n${JSON.stringify(result.data, null, 2)}` : "");
}
function cleanUserText(content: string): string {
  return content
    .replace(/\n\s*\n(?:\{|\[)[\s\S]*$/m, "")
    .replace(/```(?:json)?[\s\S]*?```/gi, "")
    .trim();
}
function buildDeterministicFallback(trace: ReadToolStep[], initialReply?: string): string {
  const uniqueTexts: string[] = [];
  const hasFuzzy = trace.some(step => step.candidates?.some(c => c.matchQuality === "fuzzy"));
  const cleanInitial = initialReply ? cleanUserText(initialReply) : "";
  if (hasFuzzy && cleanInitial && /\?/.test(cleanInitial)) {
    uniqueTexts.push(cleanInitial);
  }
  for (const step of trace) {
    const cleaned = cleanUserText(step.text);
    if (cleaned && !uniqueTexts.includes(cleaned)) uniqueTexts.push(cleaned);
  }
  return uniqueTexts.join("\n\n") || "I checked your WorkRate records, but no matching details were returned.";
}
function actionDataObject(action: Action | undefined): Record<string, unknown> | null {
  if (!action?.result) return null;
  if (action.result.data && typeof action.result.data === "object" && !Array.isArray(action.result.data)) {
    return action.result.data as Record<string, unknown>;
  }
  const start = action.result.text?.search(/\n\s*[\[{]/) ?? -1;
  if (start >= 0 && action.result.text) {
    try {
      const parsed = JSON.parse(action.result.text.slice(start).trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* fail closed */ }
  }
  return null;
}
const asSelected = (option: RecordOption, requestId: string) => ({
  type: option.type as NonNullable<SessionState["selectedRecord"]>["type"],
  id: option.id, label: option.label ?? `${option.type} ${option.id}`,
  matchQuality: (option.matchQuality ?? "exact") as SearchMatchQuality, confirmed: true, selectedAtRequestId: requestId,
});
/** Options to offer when a change cannot be tied to one record. */
function targetChoices(state: SessionState, type: RecordType): RecordOption[] {
  const focused = state.memory?.focus[type];
  const pool = [
    ...activeOptions(state), ...(state.memory?.linked ?? []),
    ...(focused ? [{ type, ...focused }] : []),
  ].filter(option => option.type === type);
  return [...new Map(pool.map(option => [option.id, option])).values()].slice(0, 4);
}
const targetType = (tool: Action["tool"]): RecordType =>
  tool.includes("calendar") ? "calendar_event" : tool.includes("quote") ? "quote" : tool.includes("enquiry") ? "enquiry" : "job";
function recordLabel(result: Awaited<ReturnType<typeof executeTool>>) {
  const data = result.data && typeof result.data === "object" && !Array.isArray(result.data)
    ? result.data as Record<string, unknown> : {};
  const name = typeof data.customerName === "string" ? data.customerName
    : typeof data.customerDetails === "string" ? data.customerDetails.split("\n")[0]
      : typeof data.title === "string" ? data.title : result.text;
  return String(name).slice(0, 240);
}
function inFocus(state: SessionState, type: RecordType, target: number, context: PageContext) {
  const memory = state.memory;
  if (memory?.focus[type]?.id !== target) return false;
  // A record page wins over the conversation unless the user chose the record while on that page.
  const conflicting = context.id != null && context.type !== "page" && !(context.type === type && context.id === target);
  return !conflicting || memory.chosenPage === pageKey(context);
}
export function assertActionTarget(state: SessionState, action: Action, text: string, context: PageContext, current: unknown) {
  if (action.tool === "update_job_cost") {
    const jobId = Number(action.input.id);
    const costId = Number(action.input.costId);
    const record = current && typeof current === "object" ? current as Record<string, unknown> : {};
    // Another Job's page wins. Cost identifiers must come from a successful, tenant-authorized read.
    if (context.type === "job" && (context.id !== jobId || Number(record.id) !== jobId)) {
      throw new AssistantError("Open the Job whose cost you want to correct. I won't guess which Job you mean.");
    }
    const lastRead = [...state.actions].reverse().find(item =>
      item.tool === "read_job_costs" && item.status === "succeeded" && Number(item.input.id) === jobId,
    );
    const readData = actionDataObject(lastRead);
    const readItems = Array.isArray(readData?.items) ? readData.items as Array<Record<string, unknown>> : [];
    const lastAdd = [...state.actions].reverse().find(item =>
      item.tool === "add_job_cost" && item.status === "succeeded" && Number(item.input.id) === jobId,
    );
    const addData = actionDataObject(lastAdd);
    const addedItems = Array.isArray(addData?.items) ? addData.items as Array<Record<string, unknown>> : [];
    const fromRead = readItems.find(item => Number(item.id) === costId && item.kind === action.input.kind);
    const fromRecentAdd = addedItems.find(item => Number(item.id) === costId && item.kind === action.input.kind);
    const selected = fromRead ?? fromRecentAdd;
    if (!selected) throw new AssistantError("Read this Job's recorded costs before selecting one to correct. Nothing was changed.");
    if (selected.editable !== true && !(fromRecentAdd === selected && selected.hasReceipt === false && selected.hasExpense !== true)) {
      throw new AssistantError("This cost is not editable here because it is unconfirmed or linked to financial evidence. Nothing was changed.");
    }
    return;
  }
  if (action.tool === "create_calendar_event" || action.tool === "update_calendar_event") {
    if (action.tool === "update_calendar_event") {
      const lastRead = [...state.actions].reverse().find(item =>
        item.tool === "read_calendar_events" && item.status === "succeeded",
      );
      const readData = actionDataObject(lastRead);
      const events = Array.isArray(readData?.events) ? readData.events as Array<Record<string, unknown>> : [];
      const remembered = state.memory?.recent.some(item => item.kind === "calendar_event" && item.id === Number(action.input.id));
      if (!remembered && !events.some(event => Number(event.id) === Number(action.input.id))) {
        throw new AssistantError("Read the matching calendar event before changing it. Nothing was changed.");
      }
    }
    const jobId = action.input.jobId;
    if (jobId == null || action.tool === "update_calendar_event") return;
    const record = current && typeof current === "object" ? current as Record<string, unknown> : {};
    if (context.type === "job" && context.id === Number(jobId) && Number(record.id) === Number(jobId)) return;
    if (inFocus(state, "job", Number(jobId), context)) return;
    const selected = state.selectedRecord;
    const hasConflictingContext = !!context.id && context.type !== "page" &&
      !(context.type === "job" && context.id === Number(jobId));
    const selectedInThisTurn = selected?.selectedAtRequestId === state.messages.at(-1)?.id;
    const selectedIsConfirmed = selected?.matchQuality !== "fuzzy" || selected.confirmed === true;
    if (selected?.type === "job" && selected.id === Number(jobId) && selectedIsConfirmed &&
      (!hasConflictingContext || selectedInThisTurn)) return;
    const search = [...state.actions].reverse().find(item =>
      (item.tool === "search_customers" || item.tool === "search_records") && item.status === "succeeded",
    );
    const matches = search?.candidates?.filter(candidate => candidate.type === "job") ?? [];
    if (matches.length === 1 && matches[0].id === Number(jobId) && matches[0].matchQuality !== "fuzzy"
      && !hasConflictingContext) return;
    throw new AssistantError("Open the intended Job or select one matching Job before linking this event.");
  }
  if (!writeTools.has(action.tool) || action.input.id == null) return;
  const type = action.tool.includes("quote") ? "quote" : action.tool.includes("enquiry") ? "enquiry" : "job";
  const target = Number(action.input.id);
  if (type === "quote" && state.capture && state.activeQuoteId === target) return;
  const record = current && typeof current === "object" ? current as Record<string, unknown> : {};
  const currentType = record.documentType ? (record.documentType === "quote" ? "quote" : "invoice")
    : context.type === "job" || context.type === "enquiry" ? context.type : undefined;
  if (currentType === type && record.id === target) return;
  // "This job" always means the page the user is looking at.
  if (context.id != null && context.type === type && new RegExp(`\\bthis\\s+${type}\\b`, "i").test(text)) {
    throw new AssistantError(`Which ${type} do you mean? I will not guess which record to change.`);
  }
  if (inFocus(state, type, target, context)) return;
  if (new RegExp(`\\b${type}\\s*(?:number\\s*|#)?${target}\\b`, "i").test(text)) return;
  const selected = state.selectedRecord;
  const hasConflictingContext = !!context.id && context.type !== "page" &&
    !(context.type === type && context.id === target);
  const selectedInThisTurn = selected?.selectedAtRequestId === state.messages.at(-1)?.id;
  const selectedIsConfirmed = selected?.matchQuality !== "fuzzy" || selected.confirmed === true;
  if (selected?.type === type && selected.id === target && selectedIsConfirmed &&
    (!hasConflictingContext || selectedInThisTurn)) return;
  const search = [...state.actions].reverse().find(a =>
    (a.tool === "search_customers" || a.tool === "search_records") && a.status === "succeeded",
  );
  const matches = search?.candidates?.filter(c => c.type === type) ?? [];
  if (matches.length === 1 && matches[0].id === target && matches[0].matchQuality !== "fuzzy"
    && !hasConflictingContext) return;
  throw new AssistantError(`Which ${type} do you mean? Tell me the customer name or project. I will not guess which record to change.`);
}
export async function processMessage(owner: string, id: string, input: { requestId: string; text: string; context: PageContext }, provider: AssistantProviders = providers) {
  const old = await readSession(owner, id);
  if (old.requests.includes(input.requestId)) return old;
  if (old.messages.length >= 500) throw new AssistantError("This conversation is full. Start a new conversation; your quote data is already saved.", 409);
  // Keep captured text even if the model times out or the browser loses signal.
  // A saved user message is not an executed business action.
  const captured = await locked(owner, id, async (_tx, state) => {
    if (!state.messages.some(m => m.id === input.requestId)) state.messages.push({ id: input.requestId, role: "user", content: input.text });
    return state;
  });
  if (captured.requests.includes(input.requestId)) return captured;
  const reservation = `model:${input.requestId}`;
  await reserveProvider(owner, id, reservation);
  const entitlement = await tenantEntitlements(owner);
  const aiReceptionistEntitled = featureAccess(entitlement, "ai_receptionist") === null;
  try {
    const result = await locked(owner, id, async (tx, state) => {
      if (state.requests.includes(input.requestId)) return state;
      const previousAssistantText = [...state.messages].reverse()
        .find(message => message.role === "assistant" && message.id !== input.requestId)?.content ?? "";
      const earlierRequest = state.memory?.pendingRequest;
      if (state.memory) delete state.memory.pendingRequest;
      const selection = resolveSelection(input.text, activeOptions(state), previousAssistantText);
      if (selection?.kind === "many") {
        present(state, selection.options);
        const memory = ensureMemory(state);
        memory.pendingRequest = earlierRequest ?? input.text;
        if (selection.pure) {
          // The words only choose a record, and they match several: offer them by name.
          state.messages = state.messages.filter(m => m.id !== input.requestId && m.id !== `audio:${input.requestId}`);
          state.messages.push({ id: input.requestId, role: "user", content: input.text },
            { id: randomUUID(), role: "assistant", content: choiceQuestion(selection.options) });
          state.requests.push(input.requestId);
          await tx.update(audit).set({ outcome: "succeeded" }).where(and(eq(audit.ownerUserId, owner), eq(audit.sessionId, id), eq(audit.requestId, reservation)));
          return state;
        }
      }
      if (selection?.kind === "one") {
        state.selectedRecord = asSelected(selection.option, input.requestId);
        choose(state, selection.option, input.context, input.requestId);
        // Load the chosen record's links so "the job" or "the quote" can follow from it.
        const readTool = ({ enquiry: "read_enquiry", job: "read_job", quote: "read_quote", invoice: "read_quote" } as const)[selection.option.type as "job"];
        if (readTool) {
          const chosenResult = await executeTool(tx, owner, readTool, { id: selection.option.id }, input.text, undefined, undefined, { aiReceptionistEntitled });
          rememberResult(state, readTool, chosenResult, input.context, input.requestId);
        }
      }
      // An instruction waiting on this choice still counts as the user's request.
      const resumedRequest = selection?.kind === "one" ? earlierRequest : undefined;
      if (resumedRequest) ensureMemory(state).pendingRequest = resumedRequest;
      const changeRequested = asksForChange(input.text) || asksForChange(resumedRequest);
      const record = await currentRecord(tx, owner, input.context, state);
      if (JSON.stringify(record ?? null).length > 60000) throw new AssistantError("This record is too large for the assistant to review safely. Use its normal WorkRate editor.");
      const historyState: SessionState = { ...state, messages: state.messages.filter(m => m.id !== input.requestId && m.id !== `audio:${input.requestId}`) };
      const reasoningStartedAt = Date.now();
      const remainingReasoningMs = () => MAX_REASONING_DURATION_MS - (Date.now() - reasoningStartedAt);
      const plan: AssistantPlan = await provider.plan(
        historyState, input.text, input.context, record, [],
        { timeoutMs: MAX_REASONING_DURATION_MS },
      );
      const messages = [
        { id: input.requestId, role: "user" as const, content: input.text },
        { id: randomUUID(), role: "assistant" as const, content: cleanUserText(plan.reply) },
      ];
      const pendingReply = (action: Action) => action.preview
        ? `I've prepared this change for your approval: ${action.preview} Nothing has changed yet. Approve it if you want me to continue.`
        : `I've prepared this change for your approval: ${action.title}. Nothing has changed yet. Approve it if you want me to continue.`;
      /** Check the target and describe it. Returns false after asking which record was meant. */
      const prepareWrite = async (action: Action, reply: { content: string }) => {
        try {
          assertActionTarget(state, action, input.text, input.context, record);
        } catch (error) {
          const type = targetType(action.tool);
          let options = targetChoices(state, type);
          // Offer the record on screen alongside the one last discussed.
          const viewing = record as { id?: number; customerName?: string | null; projectType?: string | null } | null;
          if (options.length && input.context.type === type && viewing?.id === input.context.id && input.context.id != null) {
            options = [{ type, id: input.context.id, customerName: viewing?.customerName, project: viewing?.projectType },
              ...options.filter(option => option.id !== input.context.id)];
          }
          if (!(error instanceof AssistantError) || !options.length) throw error;
          present(state, options);
          ensureMemory(state).pendingRequest = resumedRequest ?? input.text;
          reply.content = options.length === 1
            ? `Do you mean ${describeOption(options[0])}? Nothing has changed.`
            : choiceQuestion(options, "I need to know which record to change. Nothing has changed.");
          return false;
        }
        action.preview = await previewAssistantAction(tx, owner, action.tool, action.input);
        action.recordVersion = await targetVersion(tx, owner, action.tool, action.input);
        // The request has been turned into a proposal; it is no longer waiting on a choice.
        if (state.memory) delete state.memory.pendingRequest;
        return true;
      };
      if (plan.tool) {
        const firstParsed = parseTool(plan.tool, plan.input ?? {});
        if (writeTools.has(firstParsed.tool)) {
          const sourceText = firstParsed.tool === "create_draft_quote" || firstParsed.tool === "update_draft_quote"
            ? quoteSourceForAction(state) : input.text;
          const action: Action = { id: randomUUID(), ...firstParsed, title: plan.title || firstParsed.tool.replaceAll("_", " "), status: "pending", sourceText };
          if (!(await prepareWrite(action, messages[1]))) {
            // Offered choices instead of guessing; nothing was proposed.
          } else if (mayAutosave(state, action)) {
            const toolResult = await executeTool(tx, owner, action.tool, action.input, action.sourceText ?? input.text, action.recordVersion, action.id, { aiReceptionistEntitled });
            action.status = "succeeded";
            action.result = { text: formatResult(toolResult), href: toolResult.href, data: toolResult.data };
            action.candidates = toolResult.candidates;
            if (toolResult.recordType && toolResult.recordId != null) {
              state.selectedRecord = {
                type: toolResult.recordType as NonNullable<SessionState["selectedRecord"]>["type"],
                id: toolResult.recordId, label: recordLabel(toolResult), matchQuality: "exact",
                confirmed: true, selectedAtRequestId: input.requestId,
              };
            }
            messages[1].content = cleanUserText(toolResult.text) || cleanUserText(plan.reply);
            if (toolResult.recordType === "quote") state.activeQuoteId = toolResult.recordId;
            rememberResult(state, action.tool, toolResult, input.context, input.requestId);
            await logAction(tx, owner, state, action, "capture_opt_in", input.requestId);
            state.actions.push(action);
          } else {
            messages[1].content = pendingReply(action);
            state.actions.push(action);
          }
        } else {
          // Bounded read-only reasoning loop + post-retrieval natural-language synthesis (shared by text and voice).
          const trace: ReadToolStep[] = [];
          const seenCalls = new Set<string>();
          let currentPlan: AssistantPlan | null = plan;
          let synthesizedReply: string | null = null;
          let blockedAutonomousWrite = false;
          let proposed: { parsed: ReturnType<typeof parseTool>; title?: string } | null = null;

          while (currentPlan?.tool && trace.length < MAX_READ_TOOL_STEPS) {
            let parsed: ReturnType<typeof parseTool>;
            try {
              parsed = parseTool(currentPlan.tool, currentPlan.input ?? {});
            } catch (err) {
              if (trace.length === 0) throw err;
              break;
            }
            if (writeTools.has(parsed.tool)) {
              // A write is never executed after reads. It may become one proposal awaiting
              // approval, and only when the user's own words asked for a change.
              if (changeRequested) proposed = { parsed, title: currentPlan.title };
              else blockedAutonomousWrite = true;
              break;
            }
            const callKey = `${parsed.tool}:${JSON.stringify(parsed.input)}`;
            if (seenCalls.has(callKey)) break;
            seenCalls.add(callKey);

            const action: Action = {
              id: randomUUID(), ...parsed,
              title: currentPlan.title || parsed.tool.replaceAll("_", " "),
              status: "pending", sourceText: input.text,
            };
            let toolResult: Awaited<ReturnType<typeof executeTool>>;
            try {
              action.recordVersion = await targetVersion(tx, owner, action.tool, action.input);
              toolResult = await executeTool(tx, owner, action.tool, action.input, input.text, action.recordVersion, action.id, { aiReceptionistEntitled });
            } catch (error) {
              // Keep what was already retrieved if a later lookup is not found or not allowed.
              if (error instanceof AssistantError && trace.length) break;
              throw error;
            }
            if (action.tool === "search_records") {
              const candidates = toolResult.candidates ?? [];
              const match = candidates.length === 1 && candidates[0].matchQuality !== "fuzzy" ? candidates[0] : undefined;
              if (match && ["enquiry", "job", "quote", "invoice"].includes(match.type)) {
                const readTool = match.type === "enquiry" ? "read_enquiry" : match.type === "job" ? "read_job" : "read_quote";
                try {
                  const hydrated = await executeTool(tx, owner, readTool, { id: match.id }, input.text, undefined, undefined, { aiReceptionistEntitled });
                  toolResult.text = hydrated.text;
                  toolResult.href = hydrated.href ?? toolResult.href;
                  if (toolResult.data && typeof toolResult.data === "object" && !Array.isArray(toolResult.data)) {
                    (toolResult.data as Record<string, unknown>).hydratedRecord = hydrated.data;
                  }
                } catch { /* keep base search result if hydration is unavailable */ }
              }
            }
            action.status = "succeeded";
            action.result = { text: cleanUserText(toolResult.text), href: toolResult.href, data: toolResult.data };
            action.candidates = toolResult.candidates;
            rememberResult(state, action.tool, toolResult, input.context, input.requestId);
            if (action.tool === "search_records" || action.tool === "search_customers" || action.tool === "read_customer_overview") {
              const candidates = toolResult.candidates ?? [];
              const match = candidates.length === 1 && candidates[0].matchQuality !== "fuzzy" ? candidates[0] : undefined;
              state.selectedRecord = match ? asSelected(match, input.requestId) : undefined;
              if (!match && candidates.length) ensureMemory(state).pendingRequest = input.text;
            } else if (toolResult.recordType && toolResult.recordId != null) {
              state.selectedRecord = {
                type: toolResult.recordType as NonNullable<SessionState["selectedRecord"]>["type"],
                id: toolResult.recordId, label: recordLabel(toolResult), matchQuality: "exact",
                confirmed: true, selectedAtRequestId: input.requestId,
              };
            }
            await logAction(tx, owner, state, action, "read_only", `${input.requestId}:read:${trace.length}`);
            state.actions.push(action);
            trace.push({
              tool: action.tool,
              input: action.input,
              text: cleanUserText(toolResult.text),
              data: toolResult.data,
              href: toolResult.href,
              candidates: toolResult.candidates,
            });

            const remainingForNext = remainingReasoningMs();
            if (remainingForNext < 1500) break;
            if (trace.length < MAX_READ_TOOL_STEPS) {
              try {
                const nextPlan = await provider.plan(
                  { ...historyState, selectedRecord: state.selectedRecord, memory: state.memory },
                  input.text, input.context, record, [...trace],
                  { allowTools: true, allowWriteTools: changeRequested, timeoutMs: remainingForNext },
                );
                if (!nextPlan) {
                  currentPlan = null;
                  break;
                }
                if (!nextPlan.tool) {
                  synthesizedReply = cleanUserText(nextPlan.reply);
                  currentPlan = null;
                  break;
                }
                currentPlan = nextPlan;
              } catch {
                currentPlan = null;
                break;
              }
            }
          }

          const remainingForSynth = remainingReasoningMs();
          if (!proposed && !synthesizedReply && trace.length > 0 && remainingForSynth >= 1500) {
            try {
              const synth = provider.synthesize
                ? await provider.synthesize({ ...historyState, selectedRecord: state.selectedRecord, memory: state.memory }, input.text, input.context, record, [...trace], remainingForSynth)
                : (await provider.plan(
                  { ...historyState, selectedRecord: state.selectedRecord, memory: state.memory },
                  input.text, input.context, record, [...trace],
                  { allowTools: false, allowWriteTools: false, timeoutMs: remainingForSynth },
                ))?.reply;
              if (synth) synthesizedReply = cleanUserText(synth);
            } catch { /* fall back deterministically below */ }
          }

          const fallback = buildDeterministicFallback(trace, plan.reply);
          messages[1].content = synthesizedReply || fallback;
          if (proposed) {
            const action: Action = {
              id: randomUUID(), ...proposed.parsed,
              title: proposed.title || proposed.parsed.tool.replaceAll("_", " "), status: "pending",
              sourceText: proposed.parsed.tool === "create_draft_quote" || proposed.parsed.tool === "update_draft_quote"
                ? quoteSourceForAction(state) : [resumedRequest, input.text].filter(Boolean).join("\n"),
            };
            try {
              if (await prepareWrite(action, messages[1])) {
                messages[1].content = pendingReply(action);
                state.actions.push(action);
              }
            } catch (error) {
              if (!(error instanceof AssistantError)) throw error;
              messages[1].content = `${fallback}\n\n${error.message} Nothing has changed.`;
            }
          }
          if (blockedAutonomousWrite && !/approval|ask|confirm/i.test(messages[1].content)) {
            messages[1].content += " No changes were made automatically; ask explicitly if you want me to prepare a change for your approval.";
          }
        }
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
export const VOICE_STARTING_STALE_MS = 60_000;
export const VOICE_ENDING_STALE_MS = 30_000;
export const VOICE_ACTIVE_LEASE_STALE_MS = 120_000;
const VOICE_HEARTBEAT_WRITE_INTERVAL_MS = 15_000;

async function withVoiceOwnerLock<T>(owner: string, fn: (tx: AssistantTx) => Promise<T>) {
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`assistant-voice:${owner}`}))`);
    return fn(tx);
  });
}

function ageMs(value: string | undefined, now: number) {
  const timestamp = value ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? Math.max(0, now - timestamp) : 0;
}

function ensureRecoveryToken(state: SessionState) {
  if (!state.voiceCall) throw new Error("Voice recovery token requested without a voice call.");
  state.voiceCall.recoveryToken ??= randomUUID();
  return state.voiceCall.recoveryToken;
}

function describeVoiceConflict(
  state: SessionState,
  conflictScope: VoiceConflictDetails["scope"],
  now: number,
): VoiceConflictDetails {
  const call = state.voiceCall;
  if (!call) throw new Error("Voice conflict requested without a voice call.");
  return {
    recoveryToken: ensureRecoveryToken(state),
    scope: conflictScope,
    status: call.status,
    startedAt: call.startedAt,
    ageMs: ageMs(call.startedAt, now),
    lastHeartbeatAt: call.lastHeartbeatAt ?? null,
    lastHeartbeatAgeMs: call.lastHeartbeatAt ? ageMs(call.lastHeartbeatAt, now) : null,
  };
}

type ReserveOptions = {
  now?: () => Date;
  hangup?: typeof hangupRealtimeCall;
  inputMode?: "hands_free" | "push_to_talk";
};

function isStaleBlocker(call: NonNullable<SessionState["voiceCall"]>, nowMs: number) {
  if (call.status === "starting") {
    return !call.providerCallId && ageMs(call.startedAt, nowMs) >= VOICE_STARTING_STALE_MS;
  }
  if (call.status === "ending") {
    const reference = call.lastHeartbeatAt ?? call.startedAt;
    return ageMs(reference, nowMs) >= VOICE_ENDING_STALE_MS;
  }
  // Never silently terminate an active call on missed heartbeats (e.g. mobile browser
  // suspension or interrupted connectivity). Always require explicit user confirmation.
  return false;
}

export async function reserveRealtimeCall(
  owner: string,
  id: string,
  requestId: string,
  context: PageContext,
  options: ReserveOptions = {},
) {
  const getNow = options.now ?? (() => new Date());
  const hangup = options.hangup ?? hangupRealtimeCall;

  const attemptReserve = () => withVoiceOwnerLock(owner, async tx => {
    const [currentRow] = await tx.select().from(sessions).where(scope(owner, id)).for("update").limit(1);
    if (!currentRow) throw new AssistantError("Conversation not found.", 404);

    const [otherRow] = await tx.select().from(sessions).where(and(
      eq(sessions.ownerUserId, owner),
      sql`${sessions.id} <> ${id}`,
      sql`${sessions.state}->'voiceCall'->>'status' in ('starting', 'active', 'ending')`,
    )).orderBy(sessions.id).for("update").limit(1);
    const now = getNow();
    const nowMs = now.getTime();
    const state = currentRow.state as SessionState;

    const blockerRow = otherRow ?? (state.voiceCall ? currentRow : undefined);
    if (blockerRow) {
      const blockerScope: VoiceConflictDetails["scope"] = blockerRow.id === id ? "same_session" : "another_session";
      const blockerState = blockerRow.id === id ? state : (blockerRow.state as SessionState);
      const blockerCall = blockerState.voiceCall!;
      if (isStaleBlocker(blockerCall, nowMs)) {
        if (!blockerCall.providerCallId) {
          delete blockerState.voiceCall;
          await tx.update(sessions).set({ state: blockerState, updatedAt: now })
            .where(scope(owner, blockerRow.id));
        } else {
          blockerCall.status = "ending";
          blockerCall.recoveryRequestId = requestId;
          const voiceConflict = describeVoiceConflict(blockerState, blockerScope, nowMs);
          await tx.update(sessions).set({ state: blockerState, updatedAt: now })
            .where(scope(owner, blockerRow.id));
          return {
            kind: "auto_recover" as const,
            blockerId: blockerRow.id,
            callRequestId: blockerCall.requestId,
            providerCallId: blockerCall.providerCallId,
            recoveryToken: voiceConflict.recoveryToken,
            voiceConflict,
          };
        }
      } else {
        const voiceConflict = describeVoiceConflict(blockerState, blockerScope, nowMs);
        await tx.update(sessions).set({ state: blockerState, updatedAt: now })
          .where(scope(owner, blockerRow.id));
        return {
          kind: "conflict" as const,
          voiceConflict,
          message: blockerScope === "another_session"
            ? "End the other WorkRate voice conversation before starting another."
            : "This conversation already has a voice session. End it before starting another.",
        };
      }
    }

    const startedAt = now.toISOString();
    state.voiceCall = {
      status: "starting", requestId, context, startedAt,
      inputMode: options.inputMode ?? "hands_free",
      lastHeartbeatAt: startedAt, recoveryToken: randomUUID(),
    };
    await tx.update(sessions).set({ state, updatedAt: now }).where(scope(owner, id));
    return { kind: "reserved" as const, state };
  });

  let outcome = await attemptReserve();
  if (outcome.kind === "auto_recover") {
    const recovery = outcome;
    try {
      await hangup(recovery.providerCallId);
    } catch (error) {
      throw new AssistantError(
        "WorkRate found an abandoned voice session, but could not confirm that OpenAI ended it. Retry recovery before reconnecting.",
        error instanceof AssistantError ? error.status : 502,
        undefined,
        { voiceConflict: recovery.voiceConflict },
      );
    }
    await withVoiceOwnerLock(owner, async tx => {
      const [row] = await tx.select().from(sessions).where(scope(owner, recovery.blockerId)).for("update").limit(1);
      if (!row) return;
      const blockerState = row.state as SessionState;
      const call = blockerState.voiceCall;
      if (
        call &&
        call.recoveryToken === recovery.recoveryToken &&
        call.requestId === recovery.callRequestId &&
        call.recoveryRequestId === requestId &&
        call.status === "ending"
      ) {
        delete blockerState.voiceCall;
        await tx.update(sessions).set({ state: blockerState, updatedAt: getNow() })
          .where(scope(owner, recovery.blockerId));
      }
    });
    outcome = await attemptReserve();
  }

  if (outcome.kind === "conflict") {
    throw new AssistantError(outcome.message, 409, undefined, { voiceConflict: outcome.voiceConflict });
  }
  if (outcome.kind !== "reserved") {
    throw new AssistantError("Another voice session is still closing. Retry in a moment.", 409);
  }
  return outcome.state;
}

export async function activateRealtimeCall(
  owner: string,
  id: string,
  requestId: string,
  providerCallId: string,
  now: () => Date = () => new Date(),
) {
  return withVoiceOwnerLock(owner, async tx => {
    const [row] = await tx.select().from(sessions).where(scope(owner, id)).for("update").limit(1);
    if (!row) throw new AssistantError("Conversation not found.", 404);
    const state = row.state as SessionState;
    if (state.voiceCall?.requestId !== requestId || state.voiceCall.status !== "starting") {
      throw new AssistantError("The voice session changed before it could connect. End it and start again.", 409);
    }
    const currentTime = now();
    state.voiceCall.status = "active";
    state.voiceCall.providerCallId = providerCallId;
    state.voiceCall.lastHeartbeatAt = currentTime.toISOString();
    await tx.update(sessions).set({ state, updatedAt: currentTime }).where(scope(owner, id));
    return state;
  });
}

export async function heartbeatRealtimeCall(
  owner: string,
  id: string,
  requestId: string,
  providerCallId: string,
  now: () => Date = () => new Date(),
) {
  return withVoiceOwnerLock(owner, async tx => {
    const [row] = await tx.select().from(sessions).where(scope(owner, id)).for("update").limit(1);
    if (!row) throw new AssistantError("Conversation not found.", 404);
    const state = row.state as SessionState;
    const call = state.voiceCall;
    if (call?.status !== "active" || call.requestId !== requestId || call.providerCallId !== providerCallId) {
      throw new AssistantError("This voice connection is no longer active. Start a new conversation.", 409);
    }
    const currentTime = now();
    const heartbeatAge = ageMs(call.lastHeartbeatAt, currentTime.getTime());
    if (!call.lastHeartbeatAt || heartbeatAge >= VOICE_HEARTBEAT_WRITE_INTERVAL_MS) {
      call.lastHeartbeatAt = currentTime.toISOString();
      await tx.update(sessions).set({ state, updatedAt: currentTime }).where(scope(owner, id));
    }
    return { ok: true, lastHeartbeatAt: call.lastHeartbeatAt ?? currentTime.toISOString() };
  });
}

export async function failRealtimeCallStart(owner: string, id: string, requestId: string) {
  return withVoiceOwnerLock(owner, async tx => {
    const [row] = await tx.select().from(sessions).where(scope(owner, id)).for("update").limit(1);
    if (!row) return null;
    const state = row.state as SessionState;
    if (state.voiceCall?.requestId === requestId && state.voiceCall.status === "starting") {
      delete state.voiceCall;
      await tx.update(sessions).set({ state, updatedAt: new Date() }).where(scope(owner, id));
    }
    return state;
  });
}

export async function markRealtimeCallEnding(owner: string, id: string, requestId?: string) {
  return withVoiceOwnerLock(owner, async tx => {
    const [row] = await tx.select().from(sessions).where(scope(owner, id)).for("update").limit(1);
    if (!row) throw new AssistantError("Conversation not found.", 404);
    const state = row.state as SessionState;
    const call = state.voiceCall;
    if (!call) return { matched: false as const, providerCallId: undefined, resolvedRequestId: requestId };
    if (requestId) {
      if (call.requestId !== requestId) return { matched: false as const, providerCallId: undefined, resolvedRequestId: requestId };
    } else if (call.recoveryToken) {
      // Do not let an unversioned/cached teardown without requestId terminate a post-deployment call.
      const voiceConflict = describeVoiceConflict(state, "same_session", Date.now());
      throw new AssistantError(
        "Reload WorkRate and confirm ending this voice conversation before starting another.",
        409,
        undefined,
        { voiceConflict },
      );
    }
    call.status = "ending";
    await tx.update(sessions).set({ state, updatedAt: new Date() }).where(scope(owner, id));
    return { matched: true as const, providerCallId: call.providerCallId, resolvedRequestId: call.requestId };
  });
}

export async function finishRealtimeCall(
  owner: string,
  id: string,
  requestId?: string,
  providerCallId?: string,
) {
  return withVoiceOwnerLock(owner, async tx => {
    const [row] = await tx.select().from(sessions).where(scope(owner, id)).for("update").limit(1);
    if (!row) throw new AssistantError("Conversation not found.", 404);
    const state = row.state as SessionState;
    const call = state.voiceCall;
    const matchesRequest = requestId ? call?.requestId === requestId : Boolean(call && !call.recoveryToken);
    if (call && matchesRequest && (!providerCallId || call.providerCallId === providerCallId)) {
      delete state.voiceCall;
      await tx.update(sessions).set({ state, updatedAt: new Date() }).where(scope(owner, id));
    }
    return state;
  });
}

export async function recoverRealtimeCall(
  owner: string,
  targetSessionId: string,
  recoveryToken: string,
  recoveryRequestId: string,
  hangup: typeof hangupRealtimeCall = hangupRealtimeCall,
) {
  const claimed = await withVoiceOwnerLock(owner, async tx => {
    const [target] = await tx.select({ id: sessions.id }).from(sessions)
      .where(scope(owner, targetSessionId)).for("update").limit(1);
    if (!target) throw new AssistantError("Conversation not found.", 404);
    const [blocker] = await tx.select().from(sessions).where(and(
      eq(sessions.ownerUserId, owner),
      sql`${sessions.state}->'voiceCall'->>'recoveryToken' = ${recoveryToken}`,
      sql`${sessions.state}->'voiceCall'->>'status' in ('starting', 'active', 'ending')`,
    )).for("update").limit(1);
    if (!blocker) return { kind: "already_recovered" as const };

    const state = blocker.state as SessionState;
    const call = state.voiceCall!;
    call.status = "ending";
    call.recoveryRequestId = recoveryRequestId;
    const now = new Date();
    const blockerScope: VoiceConflictDetails["scope"] = blocker.id === targetSessionId ? "same_session" : "another_session";
    const voiceConflict = describeVoiceConflict(state, blockerScope, now.getTime());
    await tx.update(sessions).set({ state, updatedAt: now }).where(scope(owner, blocker.id));
    return {
      kind: "claimed" as const,
      blockerId: blocker.id,
      callRequestId: call.requestId,
      providerCallId: call.providerCallId,
      voiceConflict,
    };
  });

  if (claimed.kind === "already_recovered") return { recovered: true, alreadyRecovered: true };
  try {
    if (claimed.providerCallId) await hangup(claimed.providerCallId);
  } catch (error) {
    throw new AssistantError(
      "WorkRate could not confirm that the previous voice connection ended. It remains protected; retry recovery before reconnecting.",
      error instanceof AssistantError ? error.status : 502,
      undefined,
      { voiceConflict: claimed.voiceConflict },
    );
  }

  const cleared = await withVoiceOwnerLock(owner, async tx => {
    const [row] = await tx.select().from(sessions).where(and(
      eq(sessions.ownerUserId, owner), eq(sessions.id, claimed.blockerId),
    )).for("update").limit(1);
    if (!row) return false;
    const state = row.state as SessionState;
    const call = state.voiceCall;
    if (
      call?.recoveryToken !== recoveryToken ||
      call.requestId !== claimed.callRequestId ||
      call.recoveryRequestId !== recoveryRequestId ||
      call.status !== "ending"
    ) return false;
    delete state.voiceCall;
    await tx.update(sessions).set({ state, updatedAt: new Date() }).where(scope(owner, claimed.blockerId));
    return true;
  });
  return { recovered: true, alreadyRecovered: !cleared };
}

function realtimeRequestId(owner: string, sessionId: string, callId: string, toolCallId: string) {
  return `voice:${createHash("sha256").update(`${owner}:${sessionId}:${callId}:${toolCallId}`).digest("hex")}`;
}

function isVoiceConfirmation(text: string, decision: "approve" | "cancel") {
  const normalized = text.trim().toLowerCase().replace(/[.!?]+$/g, "").replace(/\s+/g, " ");
  const plain = normalized.replace(/,/g, "").replace(/\s+/g, " ");
  // Anchored whole-phrase matches only: "yes but change it" is not approval.
  return decision === "approve"
    ? /^(?:(?:yes|yeah|yep|yup|sure|okay|ok)(?: please)?(?: (?:go ahead|go for it|do it|do that|approve(?: it| that)?|please do|that's right))?(?: please)?|(?:please )?(?:go ahead|go for it|do it|do that|approve(?: it| that)?)(?: please)?|please do|that's right|that is right)$/.test(plain)
    : /^(?:(?:no|nope|nah)(?: thanks| thank you)?(?: (?:cancel(?: it| that)?|don't|leave it))?|(?:please )?cancel(?: it| that)?(?: please)?|don't|do not|leave it|not now)$/.test(plain);
}

function safeSpokenText(content: string) {
  return content.replace(/\n\s*\n(?:\{|\[)[\s\S]*$/m, "").trim().slice(0, 6000);
}

function pendingList(pending: Action[]) {
  return `There are ${pending.length} proposed actions: ${pending.slice(0, 4).map((action, index) =>
    `${index + 1}) ${action.preview ?? action.title}`).join("; ")}.`;
}
/** "Approve the second one" when several changes are waiting. */
function voiceOrdinalDecision(text: string) {
  const match = text.trim().toLowerCase().replace(/[.!?,]+/g, "")
    .match(/^(?:(?:yes|yeah|ok|okay) )?(?:please )?(approve|confirm|do|cancel) (?:the )?(first|1st|second|2nd|third|3rd|fourth|4th|last)(?: one| change| action| proposal| cost)?(?: please)?$/);
  if (!match) return undefined;
  const ordinal = match[2];
  const index = ordinal === "last" ? null
    : ordinal === "first" || ordinal === "1st" ? 0
      : ordinal === "second" || ordinal === "2nd" ? 1
        : ordinal === "third" || ordinal === "3rd" ? 2 : 3;
  return { index, decision: match[1] === "cancel" ? "cancel" as const : "approve" as const };
}
function voiceToolReply(state: SessionState) {
  const pending = state.actions.filter(action => action.status === "pending");
  if (pending.length === 1) {
    const action = pending[0];
    return {
      reply: `I've prepared this change for your approval: ${action.preview ?? action.title}. Nothing has changed yet. Approve it if you want me to continue.`,
      approvalRequired: true,
    };
  }
  if (pending.length > 1) {
    return { reply: `I have ${pending.length} proposed changes waiting for approval. ${pendingList(pending)} Which one should I apply? Nothing has changed yet.`, approvalRequired: true };
  }
  const latest = [...state.messages].reverse().find(message => message.role === "assistant");
  return {
    reply: safeSpokenText(latest?.content ?? "I couldn't find a response. Please try again."),
    approvalRequired: false,
  };
}

export async function processRealtimeTurn(
  owner: string,
  id: string,
  input: { callId: string; toolCallId: string; turnId?: string; text: string; context: PageContext },
) {
  const state = await readSession(owner, id);
  if (state.voiceCall?.status !== "active" || state.voiceCall.providerCallId !== input.callId) {
    throw new AssistantError("This voice session has ended. Start a new conversation to continue.", 409);
  }
  if (!state.voiceCall.lastHeartbeatAt || ageMs(state.voiceCall.lastHeartbeatAt, Date.now()) >= VOICE_HEARTBEAT_WRITE_INTERVAL_MS) {
    await heartbeatRealtimeCall(owner, id, state.voiceCall.requestId, input.callId).catch(() => undefined);
  }
  // Keep the record voice started on only while the user has not navigated elsewhere.
  const stayed = !input.context.page || input.context.page === "/assistant" || input.context.page === state.voiceCall.context.page;
  const context = input.context.type === "page" && state.voiceCall.context.type !== "page" && stayed
    ? state.voiceCall.context : input.context;
  const requestId = realtimeRequestId(owner, id, input.callId, input.turnId ?? input.toolCallId);
  if (state.requests.includes(requestId)) return { session: state, ...voiceToolReply(state) };
  const pending = state.actions.filter(action => action.status === "pending");
  const voiceDecision = isVoiceConfirmation(input.text, "approve") ||
    isVoiceConfirmation(input.text, "cancel") || Boolean(voiceOrdinalDecision(input.text));
  if (pending.length > 0 && voiceDecision && state.voiceCall.inputMode !== "push_to_talk") {
    const target = pending.length === 1
      ? pending[0].preview ?? pending[0].title
      : pendingList(pending);
    const reply = `I haven't changed anything. For safety, hands-free audio can't approve or cancel ${target}. Review the matching change card and use its Approve or Cancel button, or start push-to-talk and hold the microphone button while you say your choice.`;
    const updated = await locked(owner, id, async (_tx, current) => {
      if (!current.requests.includes(requestId)) {
        current.messages.push(
          { id: requestId, role: "user", content: input.text },
          { id: `voice-reply:${requestId}`, role: "assistant", content: reply },
        );
        current.requests.push(requestId);
      }
      return current;
    });
    return { session: updated, reply, approvalRequired: true };
  }
  if (pending.length === 1 && isVoiceConfirmation(input.text, "approve")) {
    const updated = await decideAction(owner, id, pending[0].id, "approve", undefined, { requestId, text: input.text });
    return { session: updated, ...voiceToolReply(updated) };
  }
  if (pending.length === 1 && isVoiceConfirmation(input.text, "cancel")) {
    const updated = await decideAction(owner, id, pending[0].id, "cancel", undefined, { requestId, text: input.text });
    return { session: updated, ...voiceToolReply(updated) };
  }
  const ordinal = voiceOrdinalDecision(input.text);
  if (ordinal) {
    const selected = ordinal.index == null ? pending.at(-1) : pending[ordinal.index];
    if (!selected) {
      const reply = pending.length
        ? `I can't identify that pending change. There are ${pending.length} change${pending.length === 1 ? "" : "s"} waiting for approval, and nothing was changed. ${pendingList(pending)}`
        : "I can't identify that pending change. There are no changes waiting for approval, and nothing was changed.";
      const updated = await locked(owner, id, async (_tx, current) => {
        if (!current.requests.includes(requestId)) {
          current.messages.push(
            { id: requestId, role: "user", content: input.text },
            { id: `voice-reply:${requestId}`, role: "assistant", content: reply },
          );
          current.requests.push(requestId);
        }
        return current;
      });
      return { session: updated, reply, approvalRequired: pending.length > 0 };
    }
    const updated = await decideAction(owner, id, selected.id, ordinal.decision, undefined, { requestId, text: input.text });
    const decided = updated.actions.find(action => action.id === selected.id);
    const outcome = decided?.status === "cancelled"
      ? "I've cancelled that proposed change. Nothing was changed."
      : safeSpokenText(decided?.result?.text ?? "I couldn't confirm that change completed. Check the Job before trying again.");
    return { session: updated, reply: outcome, approvalRequired: updated.actions.some(action => action.status === "pending") };
  }
  if (pending.length > 1 && (isVoiceConfirmation(input.text, "approve") || isVoiceConfirmation(input.text, "cancel"))) {
    const question = `${pendingList(pending)} Which proposed action do you mean?`;
    const updated = await locked(owner, id, async (_tx, current) => {
      if (!current.requests.includes(requestId)) {
        current.messages.push(
          { id: requestId, role: "user", content: input.text },
          { id: `voice-reply:${requestId}`, role: "assistant", content: question },
        );
        current.requests.push(requestId);
      }
      return current;
    });
    return { session: updated, reply: question, approvalRequired: true };
  }
  try {
    const updated = await processMessage(owner, id, {
      requestId, text: input.text, context,
    });
    return { session: updated, ...voiceToolReply(updated) };
  } catch (error) {
    if (error instanceof AssistantError && error.status < 500) {
      const recovered = await readSession(owner, id);
      if (error.message === "I'm already working on that request. You don't need to submit it again.") {
        if (recovered.requests.includes(requestId)) return { session: recovered, ...voiceToolReply(recovered) };
        return {
          session: recovered,
          reply: "I'm already working on that request. I'll confirm the result when it's ready.",
          approvalRequired: recovered.actions.some(action => action.status === "pending"),
        };
      }
      return {
        session: recovered,
        reply: safeSpokenText(error.message),
        approvalRequired: recovered.actions.some(action => action.status === "pending"),
      };
    }
    throw error;
  }
}

export async function decideAction(
  owner: string,
  id: string,
  actionId: string,
  decision: "approve" | "cancel",
  edited?: Record<string, unknown>,
  voiceTurn?: { requestId: string; text: string },
) {
  return locked(owner, id, async (tx, state) => {
    if (voiceTurn && state.requests.includes(voiceTurn.requestId)) return state;
    const action = state.actions.find(a => a.id === actionId);
    if (!action) throw new AssistantError("Proposed action not found.", 404);
    if (voiceTurn) {
      state.messages.push({ id: voiceTurn.requestId, role: "user", content: voiceTurn.text });
      state.requests.push(voiceTurn.requestId);
    }
    if (action.status !== "pending") return state; // concurrent/retried approvals execute only once
    if (decision === "cancel") {
      action.status = "cancelled";
       if (voiceTurn) state.messages.push({ id: `voice-reply:${voiceTurn.requestId}`, role: "assistant", content: "I've cancelled that proposed change. Nothing was changed." });
      await logAction(tx, owner, state, action, "cancelled", action.id);
      return state;
    }
    if (!writeTools.has(action.tool)) throw new AssistantError("This is not an editable record action.");
    // The approved edit cannot change action type or target record, nor bypass schemas.
    const next = parseTool(action.tool, edited ?? action.input);
    if (next.input.id !== action.input.id) throw new AssistantError("The target record cannot be changed in an approval. Ask for a new action.");
    try {
      const result = await tx.transaction(savepoint => executeTool(savepoint, owner, action.tool, next.input, action.sourceText ?? "", action.recordVersion, action.id));
      action.input = next.input; action.status = "succeeded"; action.result = { text: formatResult(result), href: result.href, data: result.data };
      rememberResult(state, action.tool, result, { type: "page" }, voiceTurn?.requestId ?? action.id);
      if (result.recordType && result.recordId != null) {
        state.selectedRecord = {
          type: result.recordType as NonNullable<SessionState["selectedRecord"]>["type"],
          id: result.recordId, label: recordLabel(result), matchQuality: "exact",
          confirmed: true, selectedAtRequestId: voiceTurn?.requestId ?? action.id,
        };
      }
      state.messages.push({ id: randomUUID(), role: "assistant", content: cleanUserText(result.text) });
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
