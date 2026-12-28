/**
 * Server-held conversation memory and deterministic record selection.
 * Record IDs live here (never in user-facing text) so follow-ups can target them.
 */
import type { PageContext, SessionState, ToolName } from "./contracts";

export type RecordType = "enquiry" | "quote" | "invoice" | "job" | "calendar_event";
export type RecordOption = {
  type: string; id: number; label?: string; matchQuality?: "exact" | "fuzzy";
  customerName?: string | null; project?: string | null; description?: string | null;
  location?: string | null; status?: string | null; createdAt?: string | null; quoted?: boolean;
};
export type FocusedRecord = { id: number; label: string; customerName?: string | null; project?: string | null; createdAt?: string | null };
export type ConversationMemory = {
  /** The records currently being talked about, at most one per type. */
  focus: Partial<Record<RecordType, FocusedRecord>>;
  /** Linked records where more than one of a type exists. */
  linked?: RecordOption[];
  /** Page on which the user last explicitly chose the focused record. */
  chosenPage?: string;
  focusTurn?: string;
  presented?: RecordOption[];
  presentedAt?: number;
  recent: Array<{ kind: "job_cost" | "calendar_event"; id: number; label: string; jobId?: number; costKind?: string }>;
  pendingRequest?: string;
};
type MemoryResult = { text?: string; data?: unknown; recordType?: string; recordId?: number; candidates?: RecordOption[] };

const RECORD_TYPES = ["enquiry", "quote", "invoice", "job", "calendar_event"];
const PRESENTED_TURNS = 3;

export const pageKey = (context: PageContext) =>
  context.id != null && context.type !== "page" ? `${context.type}:${context.id}` : "page";

export function ensureMemory(state: SessionState): ConversationMemory {
  state.memory ??= { focus: {}, recent: [] };
  return state.memory;
}

/** The list the user can still be choosing from. */
export function activeOptions(state: SessionState): RecordOption[] {
  const memory = state.memory;
  if (!memory?.presented || memory.presentedAt == null) return [];
  return state.requests.length - memory.presentedAt <= PRESENTED_TURNS ? memory.presented : [];
}

export function present(state: SessionState, options: RecordOption[]) {
  const memory = ensureMemory(state);
  memory.presented = options.slice(0, 10);
  memory.presentedAt = state.requests.length;
}

const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const string = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const isoDate = (value: unknown) => value instanceof Date ? value.toISOString() : string(value);

function toOption(type: RecordType, value: unknown): RecordOption | null {
  const row = object(value);
  if (!row || !Number.isInteger(row.id)) return null;
  const customerName = string(row.customerName) ?? string(row.customerDetails)?.split("\n")[0] ?? null;
  const project = string(row.projectType) ?? string(row.title);
  const reference = string(row.reference) ?? string(row.invoiceNumber)
    ?? (type === "job" ? `J-${row.id}` : type === "enquiry" ? `E-${row.id}` : type === "quote" ? `Q-${row.id}` : null);
  return {
    type, id: Number(row.id), customerName, project,
    description: string(row.projectDescription)?.slice(0, 200) ?? null,
    location: string(row.location), status: string(row.status), createdAt: isoDate(row.createdAt),
    label: [customerName, reference, project, string(row.status)].filter(Boolean).join(" · "),
  };
}

function linkedOptions(data: Record<string, unknown> | null): RecordOption[] {
  const links = object(data?.linkedRecords);
  if (!links) return [];
  const found: Array<RecordOption | null> = [];
  const add = (type: RecordType, value: unknown) => {
    for (const item of Array.isArray(value) ? value : [value]) found.push(toOption(type, item));
  };
  add("enquiry", links.enquiry);
  add("job", links.jobs);
  add("quote", links.quotes); add("quote", links.relatedQuotes);
  add("invoice", links.invoices); add("invoice", links.relatedInvoices);
  add("calendar_event", links.calendarEvents);
  const unique = new Map(found.filter((item): item is RecordOption => !!item).map(item => [`${item.type}:${item.id}`, item]));
  return [...unique.values()];
}

const focused = (option: RecordOption): FocusedRecord => ({
  id: option.id, label: option.label ?? `${option.type} ${option.id}`,
  customerName: option.customerName, project: option.project, createdAt: option.createdAt,
});
function setFocus(memory: ConversationMemory, self: RecordOption, links: RecordOption[], turn: string) {
  const type = self.type as RecordType;
  const all = [self, ...links];
  const related = all.some(item => memory.focus[item.type as RecordType]?.id === item.id);
  if (!related) {
    // Two unrelated records in one turn (a comparison) leaves nothing safely in focus.
    const conflicting = memory.focusTurn === turn && Object.keys(memory.focus).length > 0;
    memory.focus = {}; memory.linked = []; delete memory.chosenPage;
    if (conflicting) return;
  }
  memory.focusTurn = turn;
  // A write result carries no names; keep the ones already known for the same record.
  if (self.customerName || memory.focus[type]?.id !== self.id) memory.focus[type] = focused(self);
  for (const linkType of RECORD_TYPES as RecordType[]) {
    if (linkType === type) continue;
    const matches = links.filter(item => item.type === linkType);
    if (matches.length === 1) memory.focus[linkType] = focused(matches[0]);
    else if (matches.length > 1) {
      if (!matches.some(item => item.id === memory.focus[linkType]?.id)) delete memory.focus[linkType];
      memory.linked = [...(memory.linked ?? []).filter(item => item.type !== linkType), ...matches].slice(0, 20);
    }
  }
}

/** Record what one successful tool result showed, so later turns can refer to it. */
export function rememberResult(state: SessionState, tool: ToolName, result: MemoryResult, context: PageContext, turn: string) {
  const memory = ensureMemory(state);
  const data = object(result.data);

  if (tool === "search_records" || tool === "search_customers" || tool === "read_customer_overview") {
    const candidates = result.candidates ?? [];
    if (!candidates.length) return;
    present(state, candidates);
    if (candidates.length === 1 && candidates[0].matchQuality !== "fuzzy") {
      const hydrated = object(data?.hydratedRecord);
      setFocus(memory, candidates[0], linkedOptions(hydrated), turn);
      memory.chosenPage = pageKey(context);
    } else {
      // A new list replaces the subject unless the focused record is still in it.
      // A fuzzy match is never in focus until the user confirms it.
      const stillListed = candidates.some(item => item.matchQuality !== "fuzzy" && memory.focus[item.type as RecordType]?.id === item.id);
      if (!stillListed) { memory.focus = {}; memory.linked = []; delete memory.chosenPage; }
    }
    return;
  }
  if (tool === "read_unpaid_invoices" && Array.isArray(result.data)) {
    present(state, result.data.map(row => toOption("invoice", row)).filter((item): item is RecordOption => !!item));
    return;
  }
  if (tool === "read_schedule" && Array.isArray(result.data)) {
    present(state, result.data.map(row => toOption("job", row)).filter((item): item is RecordOption => !!item));
    return;
  }

  const rememberRecent = (item: ConversationMemory["recent"][number]) => {
    memory.recent = [...memory.recent.filter(old => !(old.kind === item.kind && old.id === item.id && old.costKind === item.costKind)), item].slice(-10);
  };
  const rememberEvent = (value: unknown) => {
    const event = object(value);
    if (!event || !Number.isInteger(event.id)) return;
    rememberRecent({
      kind: "calendar_event", id: Number(event.id),
      ...(Number.isInteger(event.jobId) ? { jobId: Number(event.jobId) } : {}),
      label: [string(event.customerName), string(event.title), isoDate(event.startsAt)].filter(Boolean).join(" · "),
    });
  };
  if (tool === "read_calendar_events" && Array.isArray(data?.events)) {
    data.events.slice(0, 10).forEach(rememberEvent);
    present(state, data.events.map(row => toOption("calendar_event", row)).filter((item): item is RecordOption => !!item));
    if (data.events.length === 1) {
      const only = toOption("calendar_event", data.events[0]);
      if (only) setFocus(memory, only, [], turn);
    }
    return;
  }
  if ((tool === "create_calendar_event" || tool === "update_calendar_event") && data) rememberEvent(data);
  if (tool === "add_job_cost" && Array.isArray(data?.items)) {
    for (const value of data.items) {
      const item = object(value);
      if (item && Number.isInteger(item.id)) rememberRecent({
        kind: "job_cost", id: Number(item.id), jobId: Number(data.jobId), costKind: String(item.kind),
        label: `${String(item.description)} £${Number(item.amount).toFixed(2)}`,
      });
    }
  }
  if (tool === "update_job_cost" && data) rememberRecent({
    kind: "job_cost", id: Number(data.costId), jobId: Number(data.jobId), costKind: String(data.kind),
    label: `${String(data.description)} £${Number(data.amount).toFixed(2)}`,
  });

  if (result.recordType && result.recordId != null && RECORD_TYPES.includes(result.recordType)) {
    const type = result.recordType as RecordType;
    const own = toOption(type, { ...data, id: result.recordId });
    const self: RecordOption = own?.customerName ? own
      : { type, id: result.recordId, label: (result.text ?? `${type} ${result.recordId}`).slice(0, 160) };
    setFocus(memory, self, linkedOptions(data), turn);
  }
}

/** The user picked one of the offered records. */
export function choose(state: SessionState, option: RecordOption, context: PageContext, turn: string) {
  const memory = ensureMemory(state);
  memory.focus = {}; memory.linked = [];
  setFocus(memory, option, [], turn);
  memory.chosenPage = pageKey(context);
}

export function describeOption(option: RecordOption) {
  if (!option.customerName) return option.label ?? `${option.type} ${option.id}`;
  const date = option.createdAt && !Number.isNaN(Date.parse(option.createdAt))
    ? new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "numeric", month: "short" }).format(new Date(option.createdAt))
    : null;
  const what = option.project ?? option.description?.slice(0, 60);
  const reference = option.label?.match(/\b(?:J|E|Q)-\d+\b/)?.[0];
  return `${option.customerName}${what ? `, ${what}` : ""} (${[option.type.replace("_", " "), reference, date].filter(Boolean).join(", ")})`;
}

export function choiceQuestion(options: RecordOption[], lead = "I found more than one match.") {
  const shown = options.slice(0, 4);
  return `${lead} ${shown.map((option, index) => `${index + 1}) ${describeOption(option)}`).join("; ")}. Which one do you mean?`;
}

const CHANGE_WORDS = /\b(?:add|update|change|amend|edit|correct|set|move|reschedule|rearrange|push|book|schedule|cancel|create|make|record|log|save|draft|prepare|note|put|mark|remove|rename)\b/i;
const QUESTION_START = /^\s*(?:what|when|who|how|has|have|is|are|did|does|where|why|which|any)\b/i;
/** A write may only be proposed after reads when the user's own words asked for a change. */
export function asksForChange(text: string | undefined) {
  return !!text && !QUESTION_START.test(text) && CHANGE_WORDS.test(text);
}

const ORDINALS: Record<string, number> = { first: 0, "1st": 0, second: 1, "2nd": 1, third: 2, "3rd": 2, fourth: 3, "4th": 3, fifth: 4, "5th": 4 };
const NOUNS = "one|option|result|record|job|quote|invoice|enquiry|event|appointment";
const STOP = new Set(("a an and the that this these those one ones option result record job jobs quote quotes invoice invoices enquiry enquiries event appointment "
  + "latest newest most recent last oldest earliest first second third fourth fifth from for in at on of to with we weve i ive already quoted yesterday today week "
  + "please yes yeah no not sorry mean meant use choose pick open show me it is was and").split(" "));
const stem = (word: string) => word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word;
const words = (value: string): string[] => value.toLowerCase().replace(/[’']s\b/g, "").replace(/[’']/g, "").match(/[a-z0-9]+/g) ?? [];
const londonDay = (date: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);

export type Selection = { kind: "one"; option: RecordOption } | { kind: "many"; options: RecordOption[]; pure: boolean };

/**
 * Resolve "the latest one", "the wardrobe job", "the one from yesterday" etc. against
 * the list last offered. Returns undefined when the words are not a selection.
 */
export function resolveSelection(text: string, options: RecordOption[], previousAssistantText = "", now = new Date()): Selection | undefined {
  if (!options.length) return undefined;
  // Words being dictated into a record ("…note: order the second one") are not a choice.
  const lower = text.toLocaleLowerCase("en-GB").replace(/’/g, "'").split(/:|\b(?:saying|that says)\b/)[0].trim();
  if (options.length === 1 && options[0].matchQuality === "fuzzy"
    && /\b(?:yes|yeah|yep|correct|that's right|thats right|you got it)\b/.test(lower)
    && /\b(?:confirm|did you mean|is that|correct)\b/i.test(previousAssistantText)) {
    return { kind: "one", option: options[0] };
  }
  const count = words(lower).length;
  const referential = lower.match(new RegExp(`\\b(?:the|that|this)\\s+((?:[\\w'-]+\\s+){0,4}?)(${NOUNS})\\b`));
  const ordinalMatches = [...lower.matchAll(new RegExp(`\\b(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th)\\b(?=\\s+(?:${NOUNS})\\b|\\s*(?:please)?[.!?]*$)`, "g"))];
  const numbered = lower.match(/\b(?:number|option)\s+([1-9])\b/);
  const lastOne = new RegExp(`\\blast\\s+(?:${NOUNS})\\b`).test(lower);
  const explicit = !!ordinalMatches.length || !!numbered || lastOne;
  const searching = /^(?:please\s+)?(?:find|show|search|list|look|what|what's|any|give me|do i|have i)\b/.test(lower);
  if (searching && !explicit && referential?.[2] !== "one") return undefined;

  const typeHint = /\bjobs?\b/.test(lower) ? "job" : /\binvoices?\b/.test(lower) ? "invoice"
    : /\bquotes?\b/.test(lower) ? "quote" : /\benquir(?:y|ies)\b/.test(lower) ? "enquiry"
      : /\b(?:events?|appointments?)\b/.test(lower) ? "calendar_event" : undefined;
  // "The wardrobe job" still works when the list holds enquiries: the type is a hint, not a filter.
  const typed = typeHint ? options.filter(option => option.type === typeHint) : [];
  let pool = typed.length ? typed : options;
  let narrowed = false;
  const eligible = !!referential || explicit || count <= 5;
  const done = (): Selection | undefined => {
    if (!pool.length) return undefined;
    if (pool.length === 1) return { kind: "one", option: pool[0] };
    return { kind: "many", options: pool, pure: count <= 8 && !asksForChange(text) };
  };

  if (eligible) {
    const trailing = lower.match(/\b(?:one|job|enquiry|quote)\s+(?:in|at|for)\s+([a-z' -]{3,40})/)?.[1] ?? "";
    // A short command ("add £20 for oak") is not a choice just because a word matches.
    const described = referential ? `${referential[1]} ${trailing}` : count <= 5 && !asksForChange(text) ? lower : "";
    const haystacks = new Map(pool.map(option => [option, new Set(words(
      [option.customerName, option.project, option.description, option.location, option.status?.replaceAll("_", " "), option.label].filter(Boolean).join(" "),
    ).map(stem))]));
    const wanted = words(described).filter(word => word.length > 2 && !STOP.has(word)).map(stem);
    const known = wanted.filter(word => pool.some(option => haystacks.get(option)!.has(word)));
    // "The kitchen one" with no kitchen listed is a new request, not a selection.
    if (referential && wanted.length && !known.length) return undefined;
    // "Latest invoices" after a list of jobs is a new request.
    if (typeHint && !typed.length && !known.length) return undefined;
    if (known.length) {
      pool = pool.filter(option => known.every(word => haystacks.get(option)!.has(word)));
      narrowed = true;
    }
    if (/\bquoted\b/.test(lower)) {
      const want = !/\b(?:not|haven't|hasn't|havent|hasnt)\b[^.]*\bquoted\b|\bunquoted\b/.test(lower);
      pool = pool.filter(option => option.quoted === want);
      narrowed = true;
    }
    const day = /\byesterday\b/.test(lower) ? londonDay(new Date(now.getTime() - 86_400_000))
      : /\btoday\b/.test(lower) ? londonDay(now) : null;
    if (day && (referential || count <= 5)) {
      pool = pool.filter(option => option.createdAt && londonDay(new Date(option.createdAt)) === day);
      narrowed = true;
    }
    const byDate = () => pool.filter(option => option.createdAt).sort((a, b) => Date.parse(b.createdAt!) - Date.parse(a.createdAt!));
    if (ordinalMatches.length || numbered) {
      const index = numbered ? Number(numbered[1]) - 1 : ORDINALS[ordinalMatches.at(-1)![1]];
      return pool[index] ? { kind: "one", option: pool[index] } : undefined;
    }
    if (/\b(?:latest|newest|most recent)\b/.test(lower) || /\b(?:oldest|earliest)\b/.test(lower)) {
      const sorted = byDate();
      if (sorted.length === pool.length && sorted.length) {
        return { kind: "one", option: /\b(?:oldest|earliest)\b/.test(lower) ? sorted.at(-1)! : sorted[0] };
      }
      return done();
    }
    if (lastOne) {
      const position = pool.at(-1);
      const newest = byDate()[0];
      // "Last" can mean bottom of the list or most recent. Ask when they differ.
      if (position && newest && position.id !== newest.id) return { kind: "many", options: [position, newest], pure: true };
      return position ? { kind: "one", option: position } : undefined;
    }
    if (narrowed) return done();
  }

  const named = pool.filter(option => (option.label ?? "").split(" · ")
    .map(part => part.trim().toLocaleLowerCase("en-GB")).filter(part => part.length >= 3)
    .some(part => lower.includes(part)
      && pool.every(other => other === option || !(other.label ?? "").toLocaleLowerCase("en-GB").includes(part))));
  if (named.length === 1) return { kind: "one", option: named[0] };
  if (pool.length === 1 && pool[0].matchQuality !== "fuzzy" && (typed.length || !typeHint)
    && /\b(?:that one|that job|that quote|that invoice|that enquiry|that event|it|him|her)\b/.test(lower)) {
    return { kind: "one", option: pool[0] };
  }
  return undefined;
}
