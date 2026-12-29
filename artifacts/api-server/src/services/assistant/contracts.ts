import type { ConversationMemory, RecordOption } from "./memory";
import { z } from "zod/v4";

const text = z.string().trim().min(1).max(12000);
const id = z.number().int().positive();
const money = z.number().finite().min(0).max(9999999);
export const pageContextSchema = z.object({
  type: z.enum(["page", "quote", "enquiry", "job", "invoice"]),
  id: id.optional(), page: z.string().max(300).optional(),
}).strict();
export type PageContext = z.infer<typeof pageContextSchema>;
export const lineSchema = z.object({
  description: text, quantity: z.number().finite().positive().max(1000000),
  unitPrice: money, unit: z.string().trim().max(40).nullish(),
}).strict();
const quoteFields = {
  customerName: z.string().trim().min(1).max(300).optional(),
  customerEmail: z.string().trim().email().or(z.literal("")).optional(),
  customerPhone: z.string().trim().max(100).optional(),
  projectType: z.string().max(200).optional(), location: z.string().max(500).optional(),
  projectDescription: text.optional(), notes: z.string().max(12000).optional(),
  assumptions: z.string().max(12000).optional(), termsAndConditions: z.string().max(12000).optional(),
  lineItems: z.array(lineSchema).min(1).max(150).optional(),
  vatRate: z.number().min(0).max(100).optional(),
  depositType: z.enum(["none", "fixed", "percentage"]).optional(),
  depositPercent: z.number().min(0).max(100).optional(), depositFixed: money.optional(),
};
export const measurementSchema = z.object({
  label: z.string().trim().min(1).max(120).regex(/^[^\r\n:[\]]+$/), value: z.number().finite().positive().max(1000000),
  unit: z.enum(["mm", "cm", "m", "ft", "in"]),
  source: z.string().trim().min(1).max(500),
}).strict();
export type Measurement = z.infer<typeof measurementSchema>;
export const jobCostItemSchema = z.object({
  kind: z.enum(["labour", "materials", "direct"]),
  description: text,
  amount: money,
  workDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).strict();
export type JobCostItem = z.infer<typeof jobCostItemSchema>;
const searchDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const toolSchemas = {
  search_customers: z.object({ query: z.string().trim().min(1).max(200) }).strict(),
  search_records: z.object({
    query: z.string().trim().min(1).max(200).optional(),
    recordTypes: z.array(z.enum(["enquiry", "quote", "invoice", "job", "calendar_event"])).min(1).max(5).optional(),
    status: z.string().trim().min(1).max(80).optional(),
    statusGroup: z.enum(["active", "upcoming", "completed", "outstanding"]).optional(),
    createdFrom: searchDate.optional(), createdTo: searchDate.optional(),
    updatedFrom: searchDate.optional(), updatedTo: searchDate.optional(),
    scheduledFrom: searchDate.optional(), scheduledTo: searchDate.optional(),
    completedFrom: searchDate.optional(), completedTo: searchDate.optional(),
    dateField: z.enum(["createdAt", "updatedAt", "scheduledAt", "completedAt"]).optional(),
    dateWindow: z.enum(["today", "tomorrow", "last_week", "this_week", "next_week", "last_month", "this_month", "next_month"]).optional(),
    sortBy: z.enum(["relevance", "createdAt", "updatedAt", "scheduledAt", "completedAt"]).optional(),
    sortOrder: z.enum(["asc", "desc"]).optional(),
    limit: z.number().int().min(1).max(25).optional(),
  }).strict()
    .refine(value => !!value.query || !!value.recordTypes?.length || !!value.status || !!value.statusGroup ||
      !!value.createdFrom || !!value.createdTo || !!value.updatedFrom || !!value.updatedTo ||
      !!value.scheduledFrom || !!value.scheduledTo || !!value.completedFrom || !!value.completedTo || !!value.dateWindow,
    { message: "Provide recordTypes, a query, status, or date filter." })
    .refine(value => Boolean(value.dateField) === Boolean(value.dateWindow),
      { path: ["dateField"], message: "Choose both a dateField and dateWindow for relative dates." })
    .refine(value => !value.createdFrom || !value.createdTo || value.createdFrom <= value.createdTo,
      { path: ["createdTo"], message: "createdTo must be on or after createdFrom." })
    .refine(value => !value.updatedFrom || !value.updatedTo || value.updatedFrom <= value.updatedTo,
      { path: ["updatedTo"], message: "updatedTo must be on or after updatedFrom." })
    .refine(value => !value.scheduledFrom || !value.scheduledTo || value.scheduledFrom <= value.scheduledTo,
      { path: ["scheduledTo"], message: "scheduledTo must be on or after scheduledFrom." })
    .refine(value => !value.completedFrom || !value.completedTo || value.completedFrom <= value.completedTo,
      { path: ["completedTo"], message: "completedTo must be on or after completedFrom." }),
  read_enquiry: z.object({ id }).strict(),
  create_enquiry: z.object({
    customerName: z.string().trim().min(1).max(300), customerEmail: z.string().email().optional(),
    customerPhone: z.string().max(100).optional(), projectType: z.string().max(300).optional(),
    location: z.string().max(500).optional(), description: text.optional(),
    budget: z.string().max(500).optional(), timescale: z.string().max(500).optional(),
  }).strict(),
  update_enquiry: z.object({
    id, customerName: z.string().trim().min(1).max(300).optional(),
    customerEmail: z.string().email().optional(), customerPhone: z.string().max(100).optional(),
    location: z.string().max(500).optional(), description: text.optional(),
  }).strict(),
  create_draft_quote: z.object({
    ...quoteFields, customerName: z.string().trim().min(1).max(300),
    lineItems: z.array(lineSchema).min(1).max(150),
    vatRate: z.number().min(0).max(100), depositType: z.enum(["none", "fixed", "percentage"]),
    measurements: z.array(measurementSchema).max(50).optional(),
  }).strict(),
  update_draft_quote: z.object({
    ...quoteFields, id, measurements: z.array(measurementSchema).max(50).optional(),
  }).strict(),
  read_quote: z.object({ id }).strict(),
  read_job: z.object({ id }).strict(),
  read_job_costs: z.object({ id }).strict(),
  read_job_profitability: z.object({ id }).strict(),
  read_business_insights: z.object({
    projectType: z.string().trim().max(200).optional(),
  }).strict(),
  read_comparable_jobs: z.object({
    projectType: z.string().trim().max(200).optional(),
    description: z.string().trim().max(1000).optional(),
  }).strict(),
  read_supplier_price_history: z.object({
    query: z.string().trim().min(1).max(200),
  }).strict(),
  add_job_note: z.object({ id, note: text }).strict(),
  add_job_cost: z.object({
    id,
    items: z.array(jobCostItemSchema).min(1).max(30).optional(),
    kind: z.enum(["labour", "materials", "direct"]).optional(),
    description: text.optional(),
    amount: money.optional(),
    workDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).strict().refine(
    value => (value.items?.length ?? 0) > 0 ||
      (value.kind !== undefined && value.description !== undefined && value.amount !== undefined),
    { message: "Provide a cost item or kind, description, and amount." },
  ),
  update_job_cost: z.object({
    id,
    costId: id,
    kind: z.enum(["labour", "materials", "direct"]),
    amount: money.optional(),
    description: text.optional(),
    category: z.string().trim().max(100).nullable().optional(),
  }).strict().refine(
    value => value.amount !== undefined || value.description !== undefined || value.category !== undefined,
    { message: "Provide a corrected amount, description, or category." },
  ).refine(
    value => value.kind === "direct" || value.category === undefined,
    { path: ["category"], message: "Categories can only be changed for direct costs." },
  ),
  read_calendar_events: z.object({
    from: z.string().datetime({ offset: true }),
    to: z.string().datetime({ offset: true }),
    eventType: z.enum(["site_survey", "installation", "fitting", "delivery", "other"]).optional(),
    status: z.enum(["scheduled", "completed", "cancelled"]).optional(),
    customerName: z.string().trim().min(1).max(100).optional(),
  }).strict(),
  create_calendar_event: z.object({
    customerName: z.string().trim().min(1).max(300),
    title: z.string().trim().min(1).max(200),
    eventType: z.enum(["site_survey", "installation", "fitting", "delivery", "other"]),
    startsAt: z.string().datetime({ offset: true }),
    endsAt: z.string().datetime({ offset: true }),
    jobId: id.optional(),
    location: z.string().max(500).optional(),
    notes: z.string().max(4000).optional(),
  }).strict().refine(value => Date.parse(value.endsAt) > Date.parse(value.startsAt), {
    message: "End time must be after start time.",
  }),
  update_calendar_event: z.object({
    id,
    customerName: z.string().trim().min(1).max(300).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    eventType: z.enum(["site_survey", "installation", "fitting", "delivery", "other"]).optional(),
    status: z.enum(["scheduled", "completed", "cancelled"]).optional(),
    startsAt: z.string().datetime({ offset: true }).optional(),
    endsAt: z.string().datetime({ offset: true }).optional(),
    jobId: id.nullable().optional(),
    location: z.string().max(500).nullable().optional(),
    notes: z.string().max(4000).nullable().optional(),
  }).strict(),
  read_unpaid_invoices: z.object({}).strict(),
  draft_payment_reminder: z.object({ id }).strict(),
  read_schedule: z.object({}).strict(),
  business_summary: z.object({}).strict(),
  read_customer_overview: z.object({ query: z.string().trim().min(1).max(200) }).strict(),
  read_record_timeline: z.object({
    recordType: z.enum(["enquiry", "job"]),
    id,
    category: z.enum(["messages", "calls", "quotes", "jobs", "invoices_payments"]).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  }).strict(),
} as const;
export type ToolName = keyof typeof toolSchemas;
export type SearchRecordsInput = z.infer<typeof toolSchemas.search_records>;
export type SearchMatchQuality = "exact" | "fuzzy";
export const writeTools = new Set<ToolName>([
  "create_enquiry", "update_enquiry", "create_draft_quote", "update_draft_quote",
  "add_job_note", "add_job_cost", "update_job_cost",
  "create_calendar_event", "update_calendar_event",
]);
export const captureTools = new Set<ToolName>(["create_draft_quote", "update_draft_quote"]);
export const MAX_READ_TOOL_STEPS = 4;
export const MAX_REASONING_DURATION_MS = 25_000;
export const MAX_TOOL_RESULT_PROMPT_CHARS = 12_000;
export const MAX_TOTAL_TRACE_PROMPT_CHARS = 30_000;
export type ReadToolStep = {
  tool: ToolName;
  input: Record<string, unknown>;
  text: string;
  data?: unknown;
  href?: string;
  candidates?: Array<{ type: string; id: number; label?: string; matchQuality?: SearchMatchQuality }>;
};
export type Action = {
  id: string; tool: ToolName; title: string; input: Record<string, unknown>;
  status: "pending" | "approved" | "cancelled" | "succeeded" | "failed";
  result?: { text: string; href?: string; data?: unknown };
  preview?: string;
  recordVersion?: string;
  sourceText?: string;
  candidates?: RecordOption[];
};
export type SessionState = {
  id: string; messages: Array<{ id: string; role: "user" | "assistant"; content: string }>;
  actions: Action[]; capture: boolean; activeQuoteId?: number;
  selectedRecord?: {
    type: "enquiry" | "quote" | "invoice" | "job" | "calendar_event";
    id: number;
    label: string;
    matchQuality?: SearchMatchQuality;
    confirmed?: boolean;
    selectedAtRequestId?: string;
  };
  requests: string[]; transcriptions: Record<string, string>;
  memory?: ConversationMemory;
  voiceCall?: {
    status: "starting" | "active" | "ending";
    requestId: string;
    providerCallId?: string;
    context: PageContext;
    inputMode?: "hands_free" | "push_to_talk";
    startedAt: string;
    lastHeartbeatAt?: string;
    recoveryToken?: string;
    recoveryRequestId?: string;
  };
};
export type VoiceConflictDetails = {
  recoveryToken: string;
  scope: "same_session" | "another_session";
  status: "starting" | "active" | "ending";
  startedAt: string;
  ageMs: number;
  lastHeartbeatAt: string | null;
  lastHeartbeatAgeMs: number | null;
};
export class AssistantError extends Error {
  constructor(
    message: string,
    public status = 400,
    public providerDiagnostics?: {
      upstreamHttpStatus: number;
      openaiErrorType?: string;
      openaiErrorCode?: string;
      openaiErrorMessage?: string;
    },
    public safeDetails?: { voiceConflict?: VoiceConflictDetails },
  ) { super(message); }
}
export function parseTool(name: string, input: unknown): { tool: ToolName; input: Record<string, unknown> } {
  if (!Object.hasOwn(toolSchemas, name)) throw new AssistantError("That action is not supported. Open the record to continue.");
  const tool = name as ToolName;
  const parsed = toolSchemas[tool].safeParse(input);
  if (!parsed.success) throw new AssistantError(`Check the action details: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return { tool, input: parsed.data };
}

export function mayAutosave(state: Pick<SessionState, "capture" | "activeQuoteId">, action: Pick<Action, "tool" | "input">) {
  if (!state.capture || !captureTools.has(action.tool)) return false;
  return action.tool === "create_draft_quote" ? state.activeQuoteId == null : state.activeQuoteId === action.input.id;
}

/** Exact source-backed values; unit conversion never depends on model arithmetic. */
export function mergeMeasurements(previous: Measurement[], incoming: Measurement[], transcript: string): Measurement[] {
  const result = new Map(previous.map(item => [item.label.toLowerCase(), item]));
  for (const raw of incoming) {
    const item = measurementSchema.parse(raw);
    if (!transcript.toLowerCase().includes(item.source.toLowerCase())) throw new AssistantError("Please repeat the measurement with its unit.");
    const aliases: Record<Measurement["unit"], string> = {
      mm: "(?:mm|millimet(?:er|re)s?)", cm: "(?:cm|centimet(?:er|re)s?)",
      m: "(?:m|met(?:er|re)s?)", ft: "(?:ft|feet|foot|')", in: '(?:in|inches|inch|")',
    };
    const escaped = String(item.value).replace(".", "\\.");
    const pattern = new RegExp(`(?:^|[^\\d.])${escaped}\\s*${aliases[item.unit]}(?=\\W|$)`, "i");
    const source = item.source.replace(/(\d),(?=\d{3}(?:\D|$))/g, "$1");
    const previous = result.get(item.label.toLowerCase());
    const reusesKnownUnit = previous?.unit === item.unit &&
      new RegExp(`(?:^|[^\\d.])${escaped}(?=\\D|$)`).test(source) &&
      !/\d\s*(?:(?:mm|cm|m|ft|in|feet|foot|inches|inch|metres?|meters?|millimetres?|centimetres?)\b|['"])/i.test(source);
    if (!pattern.test(source) && !reusesKnownUnit) throw new AssistantError("Please give the measurement as a number followed by mm, cm, metres, feet or inches.");
    result.set(item.label.toLowerCase(), item);
  }
  return [...result.values()];
}
