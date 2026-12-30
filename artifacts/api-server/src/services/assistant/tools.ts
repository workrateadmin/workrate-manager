import { and, asc, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import {
  db, aiCallsTable, companiesTable, conceptVisualsTable, enquiriesTable,
  enquiryAttachmentsTable, enquiryMessagesTable, jobsTable, quotesTable,
  calendarEventsTable,
  jobLabourEntriesTable, jobMaterialUsagesTable, jobOtherDirectCostsTable, financeAuditEventsTable,
} from "@workspace/db";
import { CreateEnquiryBody } from "@workspace/api-zod";
import { createManualQuoteDraft, mergeManualQuoteBrandingSnapshot } from "../../lib/manual-quote-draft";
import { hasBrandingSnapshot, hydrateManualQuote } from "../../lib/manual-quote-storage";
import { companyBrandingSnapshot } from "../../lib/document-branding";
import { calculateManualQuoteTotals, calculateManualQuoteDeposit, normalizeManualQuoteLineItems } from "../../lib/manual-quote-financials";
import {
  loadManualJobTimelinePageFromDatabase,
  loadTimelinePageFromDatabase,
  type TimelineCategory,
} from "../../lib/timeline";
import { AssistantError, parseTool, type Measurement, type SearchRecordsInput, type ToolName } from "./contracts";
import { owner, quoteScope, jobScope } from "./scope";
import { searchRecords } from "./record-search";
import { evidenceState, finiteNonNegative } from "../jobCostEvidence";
import { findComparableJobs, getJobProfitability, getSupplierPriceHistory } from "../cost-intelligence";
import { createCalendarEvent, getCalendarEvent, listCalendarEvents, updateCalendarEvent } from "../calendar-events";
import { featureAccess, tenantEntitlements } from "../billing/authorization";
import { capturedContacts, correctCapturedDimensions, quoteCaptureDescription, quoteMeasurements } from "./quote-capture";

export type AssistantTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type ToolExecutionOptions = { aiReceptionistEntitled?: boolean };
export type ToolResult = { text: string; href?: string; data?: unknown; recordType?: string; recordId?: number; candidates?: Array<{ type: string; id: number; label?: string; matchQuality?: "exact" | "fuzzy" }> };
type EditableJobCostKind = "labour" | "materials" | "direct";

function jobCostTable(kind: EditableJobCostKind) {
  return kind === "labour" ? jobLabourEntriesTable
    : kind === "materials" ? jobMaterialUsagesTable : jobOtherDirectCostsTable;
}

async function isAiReceptionistEntitled(userId: string, options?: ToolExecutionOptions): Promise<boolean> {
  if (typeof options?.aiReceptionistEntitled === "boolean") return options.aiReceptionistEntitled;
  const entitlement = await tenantEntitlements(userId);
  return featureAccess(entitlement, "ai_receptionist") === null;
}

function normalizeEmail(value: string | null | undefined): string | null {
  const cleaned = value?.trim().toLowerCase() ?? "";
  return cleaned.includes("@") ? cleaned : null;
}
function normalizePhone(value: string | null | undefined): string | null {
  const digits = (value ?? "").replace(/\D+/g, "");
  if (digits.length < 7) return null;
  if (digits.startsWith("44") && digits.length >= 11) return `0${digits.slice(2)}`;
  return digits;
}
function extractContactFromDetails(details: string | null | undefined, emailRecipient?: string | null) {
  const raw = details ?? "";
  const emailMatch = raw.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  const phoneMatch = raw.match(/(?:\+?44\s?|0)(?:\d[\s-]?){9,10}/);
  return {
    email: normalizeEmail(emailRecipient) ?? normalizeEmail(emailMatch?.[0]),
    phone: normalizePhone(phoneMatch?.[0]),
  };
}

export async function ownedQuote(tx: AssistantTx, userId: string, id: number) {
  const [row] = await tx.select({ quote: quotesTable }).from(quotesTable)
    .leftJoin(enquiriesTable, eq(enquiriesTable.id, quotesTable.enquiryId))
    .where(and(eq(quotesTable.id, id), quoteScope(userId))).limit(1);
  if (!row) throw new AssistantError("Quote or invoice not found in your business.", 404);
  return row.quote;
}
export async function ownedJob(tx: AssistantTx, userId: string, id: number) {
  const [row] = await tx.select({ job: jobsTable }).from(jobsTable)
    .leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId))
    .where(and(eq(jobsTable.id, id), jobScope(userId))).limit(1);
  if (!row) throw new AssistantError("Job not found in your business.", 404);
  return row.job;
}
async function ownedEnquiry(tx: AssistantTx, userId: string, id: number) {
  const [row] = await tx.select().from(enquiriesTable)
    .where(and(eq(enquiriesTable.id, id), owner(userId))).limit(1);
  if (!row) throw new AssistantError("Enquiry not found in your business.", 404);
  return row;
}
export async function targetVersion(tx: AssistantTx, userId: string, tool: ToolName, input: Record<string, unknown>) {
  if (!input.id) return undefined;
  const id = Number(input.id);
  if (tool === "update_calendar_event") {
    const [event] = await tx.select({ updatedAt: calendarEventsTable.updatedAt }).from(calendarEventsTable)
      .where(and(eq(calendarEventsTable.id, id), eq(calendarEventsTable.ownerUserId, userId))).limit(1);
    if (!event) throw new AssistantError("Calendar event not found in your business.", 404);
    return event.updatedAt.toISOString();
  }
  if (tool === "update_job_cost") {
    const table = jobCostTable(input.kind as EditableJobCostKind);
    const [cost] = await tx.select({ updatedAt: table.updatedAt }).from(table).where(and(
      eq(table.id, Number(input.costId)),
      eq(table.jobId, id),
      eq(table.ownerUserId, userId),
    )).limit(1);
    if (!cost) throw new AssistantError("The cost entry was not found on this Job.", 404);
    return cost.updatedAt.toISOString();
  }
  const row = tool.includes("quote") ? await ownedQuote(tx, userId, id)
    : tool.includes("enquiry") ? await ownedEnquiry(tx, userId, id)
    : tool.includes("job") ? await ownedJob(tx, userId, id) : undefined;
  return row?.updatedAt.toISOString();
}
export async function previewAssistantAction(
  tx: AssistantTx,
  userId: string,
  tool: ToolName,
  input: Record<string, unknown>,
) {
  const brief = (value: unknown) => {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    return text.length > 160 ? `${text.slice(0, 157)}...` : text;
  };
  const jobName = async (id: unknown) => {
    const job = await ownedJob(tx, userId, Number(id));
    return `${job.customerName}'s${job.projectType ? ` ${job.projectType}` : ""} job (J-${job.id})`;
  };
  const labels: Record<string, string> = {
    customerName: "customer name", customerEmail: "email", customerPhone: "phone", location: "location", description: "description",
    projectType: "project", projectDescription: "description of work", lineItems: "line items", vatRate: "VAT", notes: "notes",
    assumptions: "assumptions", termsAndConditions: "terms", depositType: "deposit", depositPercent: "deposit percentage",
    depositFixed: "deposit amount", measurements: "measurements",
  };
  const valueSummary = (key: string, value: unknown) => {
    if (key === "lineItems" && Array.isArray(value)) {
      return value.slice(0, 3).map(raw => {
        const item = raw as Record<string, unknown>;
        return `${brief(item.description)}: ${Number(item.quantity)} ${brief(item.unit)} × £${Number(item.unitPrice).toFixed(2)}`;
      }).join("; ") + (value.length > 3 ? `; and ${value.length - 3} more items` : "");
    }
    if (key === "measurements" && Array.isArray(value)) {
      return value.slice(0, 4).map(raw => {
        const item = raw as Record<string, unknown>;
        return `${brief(item.label)} ${brief(item.value)} ${brief(item.unit)}`;
      }).join("; ") + (value.length > 4 ? `; and ${value.length - 4} more measurements` : "");
    }
    if (key === "depositType" && value === "none") return "no deposit";
    if (key === "depositType" && value === "percentage") return "percentage deposit";
    if (key === "depositType" && value === "fixed") return "fixed deposit";
    return `"${brief(value)}"`;
  };
  const changed = () => Object.entries(input).filter(([key]) => labels[key])
    .map(([key, value]) => `${labels[key]} to ${valueSummary(key, value)}`).join("; ") || "details";
  const newQuoteSummary = () => {
    const items = Array.isArray(input.lineItems) ? valueSummary("lineItems", input.lineItems) : "";
    const scope = brief(input.projectDescription);
    const detail = [scope, items, input.vatRate != null ? `VAT ${brief(input.vatRate)}%` : "",
      input.depositType != null ? valueSummary("depositType", input.depositType) : ""].filter(Boolean).join("; ");
    return detail ? `: ${detail}` : "";
  };
  if (tool === "create_enquiry") {
    const detail = [input.projectType ? brief(input.projectType) : "", input.description ? brief(input.description) : "",
      input.location ? `in ${brief(input.location)}` : ""].filter(Boolean).join(", ");
    return `Create a new enquiry for ${brief(input.customerName)}${detail ? `: ${detail}` : ""}?`;
  }
  if (tool === "update_enquiry") {
    const enquiry = await ownedEnquiry(tx, userId, Number(input.id));
    const changes = Object.entries(input).filter(([key]) => labels[key]).map(([key, value]) => `${labels[key]} to "${brief(value)}"`).join(", ");
    return `Change ${changes} on ${enquiry.customerName}'s${enquiry.projectType ? ` ${enquiry.projectType}` : ""} enquiry (E-${enquiry.id})?`;
  }
  if (tool === "add_job_note") return `Add the note "${brief(input.note)}" to ${await jobName(input.id)}?`;
  if (tool === "create_draft_quote") return `Create a draft quote for ${brief(input.customerName)}${input.projectType ? ` (${brief(input.projectType)})` : ""}${newQuoteSummary()}?`;
  if (tool === "update_draft_quote") {
    const quote = await ownedQuote(tx, userId, Number(input.id));
    const customer = quote.customerDetails?.split("\n")[0]?.trim() || "this customer";
    return `Update ${changed()} on ${customer}'s draft quote (Q-${quote.id})?`;
  }
  if (tool === "create_calendar_event") {
    const start = new Date(String(input.startsAt)).toLocaleString("en-GB", { timeZone: "Europe/London" });
    return `Book ${String(input.customerName)} for ${String(input.title)} on ${start}?`;
  }
  if (tool === "update_calendar_event") {
    const event = await getCalendarEvent(tx, userId, Number(input.id));
    if (!event) throw new AssistantError("Calendar event not found in your business.", 404);
    const changes = [
      input.startsAt ? `start ${new Date(String(input.startsAt)).toLocaleString("en-GB", { timeZone: "Europe/London" })}` : "",
      input.endsAt ? `end ${new Date(String(input.endsAt)).toLocaleString("en-GB", { timeZone: "Europe/London" })}` : "",
      input.status ? `status ${String(input.status)}` : "",
      input.title ? `title ${String(input.title)}` : "",
    ].filter(Boolean);
    return `Update ${event.title} for ${event.customerName}${changes.length ? `: ${changes.join(", ")}` : ""}?`;
  }
  if (tool === "add_job_cost") {
    const items = Array.isArray(input.items)
      ? input.items as Array<Record<string, unknown>>
      : [{ description: input.description, amount: input.amount }];
    const detail = items.map(item => `${String(item.description)} £${Number(item.amount).toFixed(2)}`).join(", ");
    return `Add ${detail} to ${await jobName(input.id)}?`;
  }
  if (tool === "update_job_cost") {
    const job = await ownedJob(tx, userId, Number(input.id));
    const kind = input.kind as EditableJobCostKind;
    const table = jobCostTable(kind);
    const [cost] = await tx.select().from(table).where(and(
      eq(table.id, Number(input.costId)),
      eq(table.jobId, job.id),
      eq(table.ownerUserId, userId),
    )).limit(1);
    if (!cost) throw new AssistantError("The cost entry was not found on this Job.", 404);
    if (cost.sourceReceiptId != null || cost.sourceExpenseId != null || cost.confirmationState !== "confirmed") {
      throw new AssistantError("This cost is unconfirmed or linked to financial evidence and cannot be changed through the Assistant.");
    }
    const description = kind === "labour"
      ? (cost as typeof jobLabourEntriesTable.$inferSelect).entryType
        || (cost as typeof jobLabourEntriesTable.$inferSelect).notes
        || (cost as typeof jobLabourEntriesTable.$inferSelect).personName
        || "Labour"
      : kind === "materials"
        ? (cost as typeof jobMaterialUsagesTable.$inferSelect).name
        : (cost as typeof jobOtherDirectCostsTable.$inferSelect).description;
    const nextDescription = input.description == null ? description : String(input.description);
    const amount = cost.actualCost == null ? null : Number(cost.actualCost);
    const nextAmount = input.amount === undefined ? amount : Number(input.amount);
    const category = kind === "direct" ? (cost as typeof jobOtherDirectCostsTable.$inferSelect).category : null;
    const nextCategory = input.category === undefined ? category : input.category as string | null;
    const amountChange = nextAmount == null ? "amount not recorded"
      : `${gbp(amount) ?? "no recorded amount"} to ${gbp(nextAmount)}`;
    const categoryChange = kind === "direct" && nextCategory !== category
      ? `; category ${category || "uncategorised"} to ${nextCategory || "uncategorised"}` : "";
    return `Change cost #${Number(input.costId)} on ${job.customerName}'s Job J-${job.id}: ${description} to ${nextDescription}; amount ${amountChange}${categoryChange}?`;
  }
  return undefined;
}
export function assertEditableDraft(quote: { documentType: string; status: string; proposalStatus: string; acceptedAt: Date | null }) {
  if (quote.documentType !== "quote" || quote.status !== "draft" || quote.proposalStatus !== "draft" || quote.acceptedAt) {
    throw new AssistantError("The assistant can only edit unsent draft quotes. Open this document to continue.", 409);
  }
}
function safeQuote(quote: typeof quotesTable.$inferSelect) {
  const q = hydrateManualQuote(quote);
  return {
    id: q.id, enquiryId: q.enquiryId, documentType: q.documentType, customerName: q.customerName,
    customerPhone: q.customerPhone, projectType: q.projectType, location: q.location, customerDetails: q.customerDetails,
    projectDescription: q.projectDescription, notes: q.notes, assumptions: q.assumptions,
    lineItems: q.lineItems ? JSON.parse(q.lineItems) : null, vatRate: q.vatRate, totalWithVat: q.totalWithVat,
    status: q.status, proposalStatus: q.proposalStatus, depositType: q.depositType, depositPercent: q.depositPercent,
    depositAmount: q.depositAmount == null ? null : Number(q.depositAmount),
    depositPaidAmount: q.depositPaidAmount == null ? 0 : Number(q.depositPaidAmount),
    depositPaidAt: q.depositPaidAt, remainingBalance: q.remainingBalance == null ? null : Number(q.remainingBalance),
    paidAt: q.paidAt,
    invoiceNumber: q.invoiceNumber, dueDate: q.dueDate,
    brandingIdentity: quoteBrandingIdentity(q.brandingSnapshot),
  };
}
function quoteBrandingIdentity(snapshot: string | null) {
  if (!snapshot) return null;
  try {
    const value: unknown = JSON.parse(snapshot);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const source = value as Record<string, unknown>;
    if (!Object.keys(source).some(key => key !== "manualQuoteDetails")) return null;
    const keys = ["documentMode", "name", "address", "phone", "email", "website", "companyRegNumber",
      "vatNumber", "brandColourPrimary", "brandColourSecondary", "logoUrl"] as const;
    return Object.fromEntries(keys.map(key => [key, source[key] ?? null]));
  } catch { return null; }
}
function quoteHref(quote: typeof quotesTable.$inferSelect) {
  return quote.documentType === "invoice" ? `/invoices/${quote.id}`
    : quote.enquiryId == null ? `/quotes/manual/${quote.id}` : `/quotes/${quote.enquiryId}`;
}
function measurementsFrom(snapshot: string | null): Measurement[] {
  if (!snapshot) return [];
  try { return JSON.parse(snapshot).manualQuoteDetails?.assistantMeasurements ?? []; } catch { return []; }
}
function withMeasurements(snapshot: string | null | undefined, measurements: Measurement[]) {
  const value = snapshot ? JSON.parse(snapshot) : {};
  return JSON.stringify({ ...value, manualQuoteDetails: { ...(value.manualQuoteDetails ?? {}), assistantMeasurements: measurements } });
}
function measurementNotes(notes: string | null | undefined, measurements: Measurement[]) {
  const clean = (notes ?? "").replace(/\n?\[WorkRate measurements\][\s\S]*?\[\/WorkRate measurements\]/g, "").trim();
  return [clean, measurements.length ? `[WorkRate measurements]\n${measurements.map(m => `${m.label}: ${m.value} ${m.unit}`).join("\n")}\n[/WorkRate measurements]` : ""].filter(Boolean).join("\n\n");
}
function gbp(value: number | string | null | undefined) {
  const amount = value == null ? NaN : Number(value);
  return Number.isFinite(amount) ? `£${amount.toFixed(2)}` : null;
}
function formatLondonDateTime(value: Date | string) {
  return new Date(value).toLocaleString("en-GB", {
    timeZone: "Europe/London", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
  });
}
function describeDeposit(quote: {
  depositType?: string | null;
  depositAmount?: string | number | null;
  depositPaidAmount?: string | number | null;
  depositPaidAt?: Date | string | null;
}) {
  const required = quote.depositAmount == null ? 0 : Number(quote.depositAmount);
  const paid = quote.depositPaidAmount == null ? 0 : Number(quote.depositPaidAmount);
  if (quote.depositPaidAt || paid > 0) {
    const datePart = quote.depositPaidAt ? ` on ${new Date(quote.depositPaidAt).toISOString().slice(0, 10)}` : "";
    return `deposit ${gbp(paid > 0 ? paid : required) ?? ""} paid${datePart}`.trim();
  }
  if (quote.depositType && quote.depositType !== "none" && required > 0) {
    return `deposit ${gbp(required)} unpaid`;
  }
  return "no deposit due";
}
function safeLinkedQuote(quote: typeof quotesTable.$inferSelect) {
  return {
    id: quote.id,
    documentType: quote.documentType,
    invoiceNumber: quote.invoiceNumber,
    customerName: quote.customerDetails?.split("\n")[0]?.trim() || null,
    status: quote.documentType === "quote" ? quote.proposalStatus || quote.status : quote.status,
    totalWithVat: quote.totalWithVat == null ? null : Number(quote.totalWithVat),
    href: quoteHref(quote),
    depositType: quote.depositType,
    depositAmount: quote.depositAmount == null ? null : Number(quote.depositAmount),
    depositPaidAmount: quote.depositPaidAmount == null ? 0 : Number(quote.depositPaidAmount),
    depositPaidAt: quote.depositPaidAt,
    remainingBalance: quote.remainingBalance == null ? null : Number(quote.remainingBalance),
    paidAt: quote.paidAt,
    dueDate: quote.dueDate,
  };
}
function safeLinkedJob(job: typeof jobsTable.$inferSelect) {
  return {
    id: job.id,
    reference: `J-${job.id}`,
    customerName: job.customerName,
    projectType: job.projectType,
    location: job.location,
    status: job.status,
    siteSurveyDate: job.siteSurveyDate,
    installationStartDate: job.installationStartDate,
    installationEndDate: job.installationEndDate,
    completedAt: job.completedAt,
    href: `/jobs/${job.id}`,
  };
}
function safeLinkedEvent(event: typeof calendarEventsTable.$inferSelect) {
  return {
    id: event.id,
    title: event.title,
    eventType: event.eventType,
    status: event.status,
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    location: event.location,
    jobId: event.jobId,
    href: event.jobId ? `/jobs/${event.jobId}` : "/schedule",
  };
}
async function resolveLinkedRecords(tx: AssistantTx, userId: string, job: typeof jobsTable.$inferSelect) {
  const links = [eq(quotesTable.jobId, job.id)];
  if (job.quoteId != null) links.push(eq(quotesTable.id, job.quoteId));
  if (job.enquiryId != null) links.push(eq(quotesTable.enquiryId, job.enquiryId));
  const rows = await tx.select({ quote: quotesTable }).from(quotesTable)
    .leftJoin(enquiriesTable, eq(enquiriesTable.id, quotesTable.enquiryId))
    .where(and(quoteScope(userId), or(...links)))
    .orderBy(desc(quotesTable.createdAt));
  const unique = [...new Map(rows.map(({ quote }) => [quote.id, quote])).values()];
  const enquiry = job.enquiryId == null ? null : (await tx.select({
    id: enquiriesTable.id, customerName: enquiriesTable.customerName, projectType: enquiriesTable.projectType,
    status: enquiriesTable.status, channel: enquiriesTable.channel, createdAt: enquiriesTable.createdAt,
  }).from(enquiriesTable).where(and(eq(enquiriesTable.id, job.enquiryId), owner(userId))).limit(1))[0] ?? null;
  const calendarEvents = await tx.select().from(calendarEventsTable)
    .where(and(eq(calendarEventsTable.ownerUserId, userId), eq(calendarEventsTable.jobId, job.id)))
    .orderBy(asc(calendarEventsTable.startsAt)).limit(10);
  return {
    enquiry: enquiry ? { ...enquiry, reference: `E-${enquiry.id}`, href: `/enquiries/${enquiry.id}` } : null,
    quotes: unique.filter(quote => quote.documentType === "quote").map(safeLinkedQuote),
    invoices: unique.filter(quote => quote.documentType === "invoice").map(safeLinkedQuote),
    calendarEvents: calendarEvents.map(safeLinkedEvent),
  };
}
async function resolveEnquiryLinks(tx: AssistantTx, userId: string, enquiryId: number, aiReceptionistEntitled: boolean) {
  const quoteRows = await tx.select({ quote: quotesTable }).from(quotesTable)
    .leftJoin(enquiriesTable, eq(enquiriesTable.id, quotesTable.enquiryId))
    .where(and(quoteScope(userId), eq(quotesTable.enquiryId, enquiryId)))
    .orderBy(desc(quotesTable.createdAt));
  const uniqueQuotes = [...new Map(quoteRows.map(({ quote }) => [quote.id, quote])).values()];
  const quoteIds = uniqueQuotes.map(q => q.id);
  const jobLinks = [eq(jobsTable.enquiryId, enquiryId)];
  if (quoteIds.length) jobLinks.push(inArray(jobsTable.quoteId, quoteIds));
  const jobRows = await tx.select({ job: jobsTable }).from(jobsTable)
    .leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId))
    .where(and(jobScope(userId), or(...jobLinks)))
    .orderBy(desc(jobsTable.createdAt));
  const uniqueJobs = [...new Map(jobRows.map(({ job }) => [job.id, job])).values()];
  const jobIds = uniqueJobs.map(j => j.id);
  const calendarEvents = jobIds.length
    ? await tx.select().from(calendarEventsTable)
      .where(and(eq(calendarEventsTable.ownerUserId, userId), inArray(calendarEventsTable.jobId, jobIds)))
      .orderBy(asc(calendarEventsTable.startsAt)).limit(10)
    : [];
  const [[msgCount], [attCount], [visualCount], [callCount]] = await Promise.all([
    tx.select({ count: sql<number>`count(*)::int` }).from(enquiryMessagesTable).where(eq(enquiryMessagesTable.enquiryId, enquiryId)),
    tx.select({ count: sql<number>`count(*)::int` }).from(enquiryAttachmentsTable).where(eq(enquiryAttachmentsTable.enquiryId, enquiryId)),
    tx.select({ count: sql<number>`count(*)::int` }).from(conceptVisualsTable).where(eq(conceptVisualsTable.enquiryId, enquiryId)),
    aiReceptionistEntitled
      ? tx.select({ count: sql<number>`count(*)::int` }).from(aiCallsTable).where(and(eq(aiCallsTable.enquiryId, enquiryId), eq(aiCallsTable.ownerUserId, userId)))
      : Promise.resolve([{ count: 0 }]),
  ]);
  return {
    quotes: uniqueQuotes.filter(q => q.documentType === "quote").map(safeLinkedQuote),
    invoices: uniqueQuotes.filter(q => q.documentType === "invoice").map(safeLinkedQuote),
    jobs: uniqueJobs.map(safeLinkedJob),
    calendarEvents: calendarEvents.map(safeLinkedEvent),
    counts: {
      messages: msgCount?.count ?? 0,
      attachments: attCount?.count ?? 0,
      conceptVisuals: visualCount?.count ?? 0,
      aiCalls: aiReceptionistEntitled ? (callCount?.count ?? 0) : 0,
    },
  };
}
async function resolveQuoteLinks(tx: AssistantTx, userId: string, quote: typeof quotesTable.$inferSelect) {
  const enquiry = quote.enquiryId == null ? null : (await tx.select({
    id: enquiriesTable.id, customerName: enquiriesTable.customerName, projectType: enquiriesTable.projectType,
    status: enquiriesTable.status, channel: enquiriesTable.channel,
  }).from(enquiriesTable).where(and(eq(enquiriesTable.id, quote.enquiryId), owner(userId))).limit(1))[0] ?? null;
  const jobLinks = [eq(jobsTable.quoteId, quote.id)];
  if (quote.jobId != null) jobLinks.push(eq(jobsTable.id, quote.jobId));
  if (quote.enquiryId != null) jobLinks.push(eq(jobsTable.enquiryId, quote.enquiryId));
  const jobRows = await tx.select({ job: jobsTable }).from(jobsTable)
    .leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId))
    .where(and(jobScope(userId), or(...jobLinks)))
    .orderBy(desc(jobsTable.createdAt));
  const uniqueJobs = [...new Map(jobRows.map(({ job }) => [job.id, job])).values()];
  const jobIds = uniqueJobs.map(j => j.id);
  const siblingLinks = [];
  if (quote.jobId != null) siblingLinks.push(eq(quotesTable.jobId, quote.jobId));
  if (jobIds.length) siblingLinks.push(inArray(quotesTable.jobId, jobIds));
  if (quote.enquiryId != null) siblingLinks.push(eq(quotesTable.enquiryId, quote.enquiryId));
  const siblingRows = siblingLinks.length
    ? await tx.select({ quote: quotesTable }).from(quotesTable)
      .leftJoin(enquiriesTable, eq(enquiriesTable.id, quotesTable.enquiryId))
      .where(and(quoteScope(userId), or(...siblingLinks)))
      .orderBy(desc(quotesTable.createdAt))
    : [];
  const siblings = [...new Map(siblingRows.map(({ quote: q }) => [q.id, q])).values()].filter(q => q.id !== quote.id);
  const calendarEvents = jobIds.length
    ? await tx.select().from(calendarEventsTable)
      .where(and(eq(calendarEventsTable.ownerUserId, userId), inArray(calendarEventsTable.jobId, jobIds)))
      .orderBy(asc(calendarEventsTable.startsAt)).limit(10)
    : [];
  return {
    enquiry: enquiry ? { ...enquiry, reference: `E-${enquiry.id}`, href: `/enquiries/${enquiry.id}` } : null,
    jobs: uniqueJobs.map(safeLinkedJob),
    relatedQuotes: siblings.filter(q => q.documentType === "quote").map(safeLinkedQuote),
    relatedInvoices: siblings.filter(q => q.documentType === "invoice").map(safeLinkedQuote),
    calendarEvents: calendarEvents.map(safeLinkedEvent),
  };
}

/** Only this allow-listed layer can be called by the model; never accepts SQL or arbitrary record fields. */
export async function executeTool(tx: AssistantTx, userId: string, name: string, raw: unknown, transcript = "", expectedVersion?: string, idempotencyKey?: string, options?: ToolExecutionOptions): Promise<ToolResult> {
  const { tool, input: args } = parseTool(name, raw);
  if (tool === "update_calendar_event") {
    await targetVersion(tx, userId, tool, args);
    await tx.select({ id: calendarEventsTable.id }).from(calendarEventsTable)
      .where(and(eq(calendarEventsTable.id, Number(args.id)), eq(calendarEventsTable.ownerUserId, userId))).for("update");
  } else if (tool === "update_job_cost") {
    const table = jobCostTable(args.kind as EditableJobCostKind);
    await targetVersion(tx, userId, tool, args);
    await tx.select({ id: table.id }).from(table).where(and(
      eq(table.id, Number(args.costId)), eq(table.jobId, Number(args.id)), eq(table.ownerUserId, userId),
    )).for("update");
  } else if (["update_draft_quote", "update_enquiry", "add_job_note", "add_job_cost"].includes(tool)) {
    // Establish ownership before locking, then hold the business record lock through
    // the version check and write. Ordinary editors also wait for PostgreSQL row locks.
    await targetVersion(tx, userId, tool, args);
    if (tool === "update_draft_quote") await tx.select({ id: quotesTable.id }).from(quotesTable).where(eq(quotesTable.id, Number(args.id))).for("update");
    else if (tool === "update_enquiry") await tx.select({ id: enquiriesTable.id }).from(enquiriesTable).where(eq(enquiriesTable.id, Number(args.id))).for("update");
    else await tx.select({ id: jobsTable.id }).from(jobsTable).where(eq(jobsTable.id, Number(args.id))).for("update");
  }
  if (expectedVersion && await targetVersion(tx, userId, tool, args) !== expectedVersion) {
    throw new AssistantError("This record changed after the proposal was prepared. Ask again to review the latest details.", 409);
  }
  switch (tool) {
    case "search_customers": {
      const { query } = args as { query: string };
      // The current product stores customer snapshots on records, not in a customer master table.
      const pattern = `%${query.replace(/[%_\\]/g, "\\$&")}%`;
      const enquiries = await tx.select({ id: enquiriesTable.id, customerName: enquiriesTable.customerName,
        customerEmail: enquiriesTable.customerEmail, customerPhone: enquiriesTable.customerPhone, location: enquiriesTable.location, status: enquiriesTable.status })
        .from(enquiriesTable).where(and(owner(userId), or(
          ilike(enquiriesTable.customerName, pattern),
          ilike(enquiriesTable.customerEmail, pattern),
          ilike(enquiriesTable.customerPhone, pattern),
        ))).limit(25);
      const quotes = await tx.select({ id: quotesTable.id, enquiryId: quotesTable.enquiryId, documentType: quotesTable.documentType, customerDetails: quotesTable.customerDetails, status: quotesTable.status, totalWithVat: quotesTable.totalWithVat })
        .from(quotesTable).leftJoin(enquiriesTable, eq(enquiriesTable.id, quotesTable.enquiryId))
        .where(and(quoteScope(userId), or(ilike(quotesTable.customerDetails, pattern), ilike(quotesTable.emailRecipient, pattern)))).limit(25);
      const jobs = await tx.select({ id: jobsTable.id, customerName: jobsTable.customerName, location: jobsTable.location, status: jobsTable.status })
        .from(jobsTable).leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId))
        .where(and(jobScope(userId), ilike(jobsTable.customerName, pattern))).limit(25);
      const total = enquiries.length + quotes.length + jobs.length;
      const parts = [
        enquiries.length ? `${enquiries.length} enquir${enquiries.length === 1 ? "y" : "ies"} (${enquiries.slice(0, 3).map(e => `${e.customerName} E-${e.id}`).join(", ")})` : "",
        quotes.length ? `${quotes.length} quote/invoice record${quotes.length === 1 ? "" : "s"}` : "",
        jobs.length ? `${jobs.length} job${jobs.length === 1 ? "" : "s"} (${jobs.slice(0, 3).map(j => `${j.customerName} J-${j.id}`).join(", ")})` : "",
      ].filter(Boolean);
      return {
        text: total ? `Found ${parts.join(", ")} matching "${query}". Choose the exact record if more than one matches.` : `No customer records found matching "${query}".`,
        data: { enquiries, quotes, jobs },
        candidates: [
          ...enquiries.map(r => ({ type: "enquiry", id: r.id, label: `${r.customerName} · E-${r.id} · ${r.status}` })),
          ...quotes.map(r => ({ type: r.documentType === "invoice" ? "invoice" : "quote", id: r.id, label: `${r.customerDetails?.split("\n")[0] ?? "Customer"} · ${r.documentType === "invoice" ? `Invoice #${r.id}` : `Quote Q-${r.id}`}` })),
          ...jobs.map(r => ({ type: "job", id: r.id, label: `${r.customerName} · J-${r.id} · ${r.status}` })),
        ],
      };
    }
    case "search_records":
      return searchRecords(tx, userId, args as SearchRecordsInput);
    case "create_enquiry": {
      const fields = CreateEnquiryBody.parse(args);
      const [row] = await tx.insert(enquiriesTable).values({ ...fields, ownerUserId: userId, status: "new_enquiry", channel: "manual" }).returning();
      return { text: `I've created an enquiry for ${row.customerName}.`, href: `/enquiries/${row.id}`, recordType: "enquiry", recordId: row.id };
    }
    case "read_enquiry": {
      const row = await ownedEnquiry(tx, userId, Number(args.id));
      const aiReceptionistEntitled = await isAiReceptionistEntitled(userId, options);
      const linkedRecords = await resolveEnquiryLinks(tx, userId, row.id, aiReceptionistEntitled);
      const {
        id, customerName, customerEmail, customerPhone, location, projectType,
        description, budget, timescale, status, channel, aiSummary, isTest,
        confirmationEmailStatus, confirmationSmsStatus, createdAt, updatedAt,
      } = row;
      const summaryParts = [
        `Enquiry E-${id} for ${customerName}`,
        projectType ? `${projectType}` : null,
        location ? `in ${location}` : null,
        `status ${status.replaceAll("_", " ")}`,
        channel ? `via ${channel}` : null,
        budget ? `budget ${budget}` : null,
        timescale ? `timescale ${timescale}` : null,
      ].filter(Boolean);
      const linkParts: string[] = [];
      if (linkedRecords.quotes.length) {
        const q = linkedRecords.quotes[0];
        linkParts.push(`linked Quote Q-${q.id} (${gbp(q.totalWithVat) ?? "unpriced"}, ${q.status}, ${describeDeposit(q)})`);
      }
      if (linkedRecords.invoices.length) {
        const inv = linkedRecords.invoices[0];
        linkParts.push(`linked Invoice ${inv.invoiceNumber || `#${inv.id}`} (${gbp(inv.totalWithVat) ?? "£0.00"}, ${inv.paidAt || inv.status === "paid" ? "paid" : inv.status})`);
      }
      if (linkedRecords.jobs.length) {
        const j = linkedRecords.jobs[0];
        linkParts.push(`linked Job ${j.reference} (${j.status}${j.installationStartDate ? `, install ${j.installationStartDate}` : j.siteSurveyDate ? `, survey ${j.siteSurveyDate}` : ""})`);
      }
      if (linkedRecords.calendarEvents.length) {
        const ev = linkedRecords.calendarEvents[0];
        linkParts.push(`scheduled ${ev.title} on ${formatLondonDateTime(ev.startsAt)}`);
      }
      const textSummary = `${summaryParts.join(", ")}.${linkParts.length ? ` ${linkParts.join("; ")}.` : ""}`;
      return {
        text: textSummary,
        href: `/enquiries/${id}`,
        recordType: "enquiry",
        recordId: id,
        data: {
          id, reference: `E-${id}`, customerName, customerEmail, customerPhone, location, projectType,
          description, budget, timescale, status, channel, aiSummary, isTest,
          confirmationEmailStatus, confirmationSmsStatus, createdAt, updatedAt,
          linkedRecords,
        },
      };
    }
    case "update_enquiry": {
      const { id, ...updates } = args;
      const enquiry = await ownedEnquiry(tx, userId, Number(id));
      await tx.update(enquiriesTable).set({ ...updates, updatedAt: new Date() }).where(and(eq(enquiriesTable.id, Number(id)), owner(userId)));
      return { text: `I've updated ${enquiry.customerName}'s enquiry details.`, href: `/enquiries/${id}`, recordType: "enquiry", recordId: Number(id) };
    }
    case "create_draft_quote": {
      const { measurements, ...fields } = args;
      for (const [key, value] of Object.entries(capturedContacts(transcript))) if (fields[key] === undefined) fields[key] = value;
      const lines = (fields.lineItems as Array<Record<string, unknown>>).map(({ unit, ...item }) => ({ ...item, ...(unit == null ? {} : { unit }) }));
      const merged = quoteMeasurements([], (measurements ?? []) as Measurement[], transcript);
      const values = {
        ...fields, lineItems: lines,
        projectDescription: quoteCaptureDescription(fields.projectDescription as string | undefined, transcript, [], merged) || undefined,
        ...(merged.length ? { notes: measurementNotes(fields.notes as string | undefined, merged) } : {}),
      };
      let row = await createManualQuoteDraft(tx, userId, values);
      if (merged.length) {
        [row] = await tx.update(quotesTable).set({
          brandingSnapshot: withMeasurements(row.brandingSnapshot, merged),
          updatedAt: new Date(),
        }).where(eq(quotesTable.id, row.id)).returning();
      }
      return { text: `I've saved a draft quote for ${fields.customerName}.`, href: quoteHref(row), recordType: "quote", recordId: row.id, data: safeQuote(row) };
    }
    case "read_quote": {
      const row = await ownedQuote(tx, userId, Number(args.id));
      const safe = safeQuote(row);
      const linkedRecords = await resolveQuoteLinks(tx, userId, row);
      const label = row.documentType === "invoice"
        ? `Invoice ${row.invoiceNumber || `#${row.id}`}`
        : `Quote Q-${row.id}`;
      const customer = safe.customerName || row.customerDetails?.split("\n")[0]?.trim() || "Unknown customer";
      const statusLabel = row.documentType === "invoice"
        ? (row.paidAt || row.status === "paid" ? "paid" : row.status)
        : (row.proposalStatus || row.status);
      const summaryParts = [
        `${label} for ${customer}`,
        `${gbp(row.totalWithVat) ?? "unpriced"}`,
        `status ${statusLabel}`,
        row.documentType === "invoice"
          ? (row.paidAt || row.status === "paid" ? "fully paid" : `${describeDeposit(row)}${safe.remainingBalance != null ? `, remaining balance ${gbp(safe.remainingBalance)}` : ""}${row.dueDate ? `, due ${row.dueDate}` : ""}`)
          : describeDeposit(row),
      ].filter(Boolean);
      const linkNote = linkedRecords.jobs.length
        ? ` Linked to Job ${linkedRecords.jobs[0].reference} (${linkedRecords.jobs[0].status}).`
        : linkedRecords.enquiry ? ` Linked to Enquiry ${linkedRecords.enquiry.reference}.` : "";
      return {
        text: `${summaryParts.join(", ")}.${linkNote}`,
        href: quoteHref(row), recordType: row.documentType, recordId: row.id,
        data: { ...safe, linkedRecords },
      };
    }
    case "update_draft_quote": {
      // Lock the record so simultaneous approval/editor changes cannot race the draft guard.
      await tx.execute(sql`select id from quotes where id = ${Number(args.id)} for update`);
      const stored = await ownedQuote(tx, userId, Number(args.id));
      assertEditableDraft(stored);
      const q = hydrateManualQuote(stored);
      const { id: _id, measurements, ...fields } = args;
      for (const [key, value] of Object.entries(capturedContacts(transcript))) if (fields[key] === undefined) fields[key] = value;
      const sourceLines = fields.lineItems ?? (stored.lineItems ? JSON.parse(stored.lineItems) : null);
      const lines = sourceLines ? normalizeManualQuoteLineItems(sourceLines as Parameters<typeof normalizeManualQuoteLineItems>[0]) : null;
      const vatRate = Number(fields.vatRate ?? stored.vatRate);
      const legacyVat = Math.round(Number(stored.estimatedTotal) * vatRate) / 100;
      const totals = lines ? calculateManualQuoteTotals(lines, vatRate) : {
        subtotal: Number(stored.estimatedTotal),
        vatAmount: fields.vatRate === undefined ? Number(stored.vatAmount) : legacyVat,
        totalWithVat: fields.vatRate === undefined ? Number(stored.totalWithVat) : Number(stored.estimatedTotal) + legacyVat,
      };
      const depositType = String(fields.depositType ?? stored.depositType ?? "none");
      const depositPercent = fields.depositPercent === undefined ? stored.depositPercent : String(fields.depositPercent);
      const depositFixed = fields.depositFixed === undefined ? stored.depositFixed : String(fields.depositFixed);
      calculateManualQuoteDeposit(totals.totalWithVat, depositType, depositPercent == null ? null : Number(depositPercent), depositFixed == null ? null : Number(depositFixed));
      const previousMeasurements = measurementsFrom(stored.brandingSnapshot);
      const merged = quoteMeasurements(previousMeasurements, (measurements ?? []) as Measurement[], transcript);
      const dimensionsChanged = previousMeasurements.some(old => merged.some(next => next.label.toLowerCase() === old.label.toLowerCase() && (next.value !== old.value || next.unit !== old.unit)));
      const correctedLines = lines?.map(line => ({ ...line, description: correctCapturedDimensions(line.description, previousMeasurements, merged) }));
      const customerName = String(fields.customerName ?? q.customerName ?? stored.customerDetails?.split("\n")[0] ?? "");
      if (!customerName.trim()) throw new AssistantError("A customer name is required.");
      const email = String(fields.customerEmail ?? stored.emailRecipient ?? "");
      const phone = String(fields.customerPhone ?? q.customerPhone ?? "");
      const quoteDetails = {
        customerName, customerPhone: phone || null,
        projectType: String(fields.projectType ?? q.projectType ?? "") || null,
        location: String(fields.location ?? q.location ?? "") || null,
        termsAndConditions: String(fields.termsAndConditions ?? q.termsAndConditions ?? "") || null,
      };
      const updates: Partial<typeof quotesTable.$inferInsert> = { updatedAt: new Date() };
      const changesCustomer = ["customerName", "customerEmail", "customerPhone"].some(key => fields[key] !== undefined);
      if (changesCustomer) updates.customerDetails = [customerName, email, phone].filter(Boolean).join("\n");
      if (fields.customerEmail !== undefined) updates.emailRecipient = email || null;
      if (fields.projectDescription !== undefined || transcript.trim()) {
        updates.projectDescription = quoteCaptureDescription(
          fields.projectDescription === undefined ? stored.projectDescription : String(fields.projectDescription),
          transcript, previousMeasurements, merged,
        );
      }
      if (fields.assumptions !== undefined || dimensionsChanged) updates.assumptions = correctCapturedDimensions(String(fields.assumptions ?? stored.assumptions ?? ""), previousMeasurements, merged) || null;
      if (fields.notes !== undefined || merged.length) updates.notes = measurementNotes(correctCapturedDimensions(String(fields.notes ?? stored.notes ?? ""), previousMeasurements, merged), merged) || null;
      let companySnapshot: string | null = null;
      if (!hasBrandingSnapshot(stored.brandingSnapshot)) {
        const [company] = await tx.select().from(companiesTable)
          .where(eq(companiesTable.ownerUserId, userId)).limit(1);
        companySnapshot = companyBrandingSnapshot(company as Record<string, unknown> | undefined, quoteDetails.termsAndConditions);
      }
      const nextBranding = mergeManualQuoteBrandingSnapshot(stored.brandingSnapshot, companySnapshot, quoteDetails);
      updates.brandingSnapshot = merged.length ? withMeasurements(nextBranding, merged) : nextBranding;
      if (fields.lineItems !== undefined || fields.vatRate !== undefined || dimensionsChanged) {
        updates.lineItems = correctedLines ? JSON.stringify(correctedLines) : null;
        updates.vatRate = String(vatRate); updates.estimatedTotal = String(totals.subtotal);
        updates.vatAmount = String(totals.vatAmount); updates.totalWithVat = String(totals.totalWithVat);
      }
      if (fields.depositType !== undefined || fields.depositPercent !== undefined || fields.depositFixed !== undefined) {
        updates.depositType = depositType;
        updates.depositPercent = depositType === "percentage" ? depositPercent : null;
        updates.depositFixed = depositType === "fixed" ? depositFixed : null;
      }
      const [updated] = await tx.update(quotesTable).set(updates).where(eq(quotesTable.id, stored.id)).returning();
      return { text: "I've saved the draft quote. Open the Quote editor to review pricing or issue it.", href: quoteHref(updated), recordType: "quote", recordId: updated.id, data: safeQuote(updated) };
    }
    case "read_job": {
      const row = await ownedJob(tx, userId, Number(args.id));
      const linkedRecords = await resolveLinkedRecords(tx, userId, row);
      const summaryParts = [
        `Job J-${row.id} for ${row.customerName}`,
        row.projectType || null,
        row.location ? `in ${row.location}` : null,
        `status ${row.status}`,
        row.siteSurveyDate ? `survey ${row.siteSurveyDate}` : null,
        row.installationStartDate ? `install ${row.installationStartDate}${row.installationEndDate ? ` to ${row.installationEndDate}` : ""}` : null,
      ].filter(Boolean);
      const linkParts: string[] = [];
      if (linkedRecords.quotes.length) {
        const q = linkedRecords.quotes[0];
        linkParts.push(`Quote Q-${q.id} for ${gbp(q.totalWithVat) ?? "unpriced"} (${describeDeposit(q)})`);
      }
      if (linkedRecords.invoices.length) {
        const inv = linkedRecords.invoices[0];
        linkParts.push(`Invoice ${inv.invoiceNumber || `#${inv.id}`} (${gbp(inv.totalWithVat) ?? "£0.00"}, ${inv.paidAt || inv.status === "paid" ? "paid" : inv.status})`);
      }
      if (linkedRecords.calendarEvents.length) {
        const ev = linkedRecords.calendarEvents[0];
        linkParts.push(`calendar ${ev.title} on ${formatLondonDateTime(ev.startsAt)}`);
      }
      return {
        text: `${summaryParts.join(", ")}.${linkParts.length ? ` ${linkParts.join("; ")}.` : ""}`,
        href: `/jobs/${row.id}`, recordType: "job", recordId: row.id, data: {
          id: row.id, reference: `J-${row.id}`, customerName: row.customerName, projectType: row.projectType,
          location: row.location, projectDescription: row.projectDescription,
          status: row.status, notes: row.notes, siteSurveyDate: row.siteSurveyDate,
          installationStartDate: row.installationStartDate, installationEndDate: row.installationEndDate,
          completedAt: row.completedAt,
          linkedRecords,
        },
      };
    }
    case "read_job_costs": {
      const job = await ownedJob(tx, userId, Number(args.id));
      const [labour, materials, direct] = await Promise.all([
        tx.select().from(jobLabourEntriesTable)
          .where(and(eq(jobLabourEntriesTable.jobId, job.id), eq(jobLabourEntriesTable.ownerUserId, userId)))
          .orderBy(desc(jobLabourEntriesTable.createdAt)).limit(100),
        tx.select().from(jobMaterialUsagesTable)
          .where(and(eq(jobMaterialUsagesTable.jobId, job.id), eq(jobMaterialUsagesTable.ownerUserId, userId)))
          .orderBy(desc(jobMaterialUsagesTable.createdAt)).limit(100),
        tx.select().from(jobOtherDirectCostsTable)
          .where(and(eq(jobOtherDirectCostsTable.jobId, job.id), eq(jobOtherDirectCostsTable.ownerUserId, userId)))
          .orderBy(desc(jobOtherDirectCostsTable.createdAt)).limit(100),
      ]);
      const items = [
        ...labour.map(row => ({
          id: row.id, kind: "labour" as const,
          description: row.entryType || row.notes || row.personName || "Labour",
          amount: row.actualCost == null ? null : Number(row.actualCost),
          workDate: row.workDate, sourceType: row.sourceType, confirmationState: row.confirmationState,
          hasReceipt: row.sourceReceiptId != null, hasExpense: row.sourceExpenseId != null,
          editable: row.confirmationState === "confirmed" && row.sourceReceiptId == null && row.sourceExpenseId == null,
        })),
        ...materials.map(row => ({
          id: row.id, kind: "materials" as const, description: row.name,
          amount: row.actualCost == null ? null : Number(row.actualCost),
          workDate: row.createdAt.toISOString().slice(0, 10), sourceType: row.sourceType, confirmationState: row.confirmationState,
          hasReceipt: row.sourceReceiptId != null, hasExpense: row.sourceExpenseId != null,
          editable: row.confirmationState === "confirmed" && row.sourceReceiptId == null && row.sourceExpenseId == null,
        })),
        ...direct.map(row => ({
          id: row.id, kind: "direct" as const, description: row.description,
          amount: row.actualCost == null ? null : Number(row.actualCost), category: row.category,
          workDate: row.createdAt.toISOString().slice(0, 10), sourceType: row.sourceType, confirmationState: row.confirmationState,
          hasReceipt: row.sourceReceiptId != null, hasExpense: row.sourceExpenseId != null,
          editable: row.confirmationState === "confirmed" && row.sourceReceiptId == null && row.sourceExpenseId == null,
        })),
      ];
      const details = items.length
        ? items.map(item => `Cost #${item.id} (${item.kind}): ${item.description}, ${gbp(item.amount) ?? "amount not recorded"}${"category" in item && item.category ? `, category ${item.category}` : ""}${item.workDate ? `, ${item.workDate}` : ""}${item.editable ? "" : ", not editable through Assistant because it is unconfirmed or linked to financial evidence"}`).join("; ")
        : "No labour, material, or direct costs are recorded.";
      return {
        text: `I found these recorded costs on ${job.customerName}'s Job J-${job.id}: ${details}`,
        href: `/jobs/${job.id}?tab=costs`, recordType: "job", recordId: job.id,
        data: { jobId: job.id, customerName: job.customerName, projectType: job.projectType, items },
      };
    }
    case "read_job_profitability": {
      const result = await getJobProfitability(tx, userId, Number(args.id));
      if (!result) throw new AssistantError("Job not found in your business.", 404);
      const { recordedFacts, calculated } = result;
      const priceLabel = calculated.sellingPriceSource === "quoted fallback" ? "quoted price" : "final charged";
      const summary = calculated.actualCost == null
        ? `No confirmed operational costs are recorded for Job J-${recordedFacts.jobId} (${recordedFacts.customerName}).`
        : calculated.grossProfit == null
          ? `Job J-${recordedFacts.jobId} has £${calculated.actualCost.toFixed(2)} in confirmed costs, but no selling price is recorded.`
          : `Job J-${recordedFacts.jobId} (${recordedFacts.customerName}): £${calculated.grossProfit.toFixed(2)} gross profit and ${calculated.grossMarginPercent}% margin against the ${priceLabel} of £${(recordedFacts.finalAmountCharged ?? recordedFacts.quoteTotal)!.toFixed(2)}.`;
      return { text: summary, href: result.href, data: result };
    }
    case "read_business_insights":
    case "read_comparable_jobs": {
      const result = await findComparableJobs(tx, userId, {
        projectType: args.projectType == null ? undefined : String(args.projectType),
        description: args.description == null ? undefined : String(args.description),
      });
      const calculated = result.calculated;
      const facts = result.recordedFacts;
      const summary = facts.comparableCount === 0
        ? result.fallbackMessage ?? "There is not enough completed-job data to calculate a historic comparison."
        : `Based on ${facts.comparableCount} completed ${args.projectType ? String(args.projectType) + " " : ""}jobs: average price ${
          calculated.averageSellingPrice == null ? "not recorded" : `£${calculated.averageSellingPrice.toFixed(2)}`
        }, average materials ${
          calculated.averageMaterials == null ? "not recorded" : `£${calculated.averageMaterials.toFixed(2)}`
        }, and average gross margin ${
          calculated.averageGrossMarginPercent == null ? "not enough margin evidence" : `${calculated.averageGrossMarginPercent}%`
        }. These are historic records, not a market-price estimate.`;
      return { text: summary, href: "/jobs", data: result };
    }
    case "read_supplier_price_history": {
      const result = await getSupplierPriceHistory(tx, userId, String(args.query));
      return {
        text: result.count
          ? `Found ${result.count} historic confirmed cost records for ${result.query}. These are not live supplier prices.`
          : `No historic confirmed material costs were found for ${result.query}.`,
        href: "/jobs",
        data: result,
      };
    }
    case "add_job_note": {
      await tx.execute(sql`select id from jobs where id = ${Number(args.id)} for update`);
      const row = await ownedJob(tx, userId, Number(args.id));
      await tx.update(jobsTable).set({ notes: [row.notes, String(args.note)].filter(Boolean).join("\n\n"), updatedAt: new Date() }).where(eq(jobsTable.id, row.id));
      return { text: `I've added the note to ${row.customerName}'s Job J-${row.id}.`, href: `/jobs/${row.id}`, recordType: "job", recordId: row.id };
    }
    case "add_job_cost": {
      const job = await ownedJob(tx, userId, Number(args.id));
      const [company] = await tx.select({ id: companiesTable.id }).from(companiesTable).where(eq(companiesTable.ownerUserId, userId)).limit(1);
      if (!company) throw new AssistantError("Set up your business profile before recording costs.");
      const items = Array.isArray(args.items) ? args.items as Array<Record<string, unknown>>
        : [{ kind: args.kind, description: args.description, amount: args.amount, workDate: args.workDate }];
      const created: Array<{ id: number; kind: string; description: string; amount: number; hasReceipt: false; hasExpense: false; editable: true }> = [];
      for (const item of items) {
        const invalidCost = finiteNonNegative(item.amount, "actualCost", true);
        if (invalidCost) throw new AssistantError(invalidCost);
        const common = {
          jobId: job.id, companyId: company.id, ownerUserId: userId, actualCost: Number(item.amount).toFixed(2),
          sourceType: "manual", confirmationState: evidenceState("manual", "confirmed"), confirmedByUserId: userId,
          confirmedAt: new Date(), createdByUserId: userId, updatedByUserId: userId,
        };
        let evidence: { id: number };
        if (item.kind === "labour") {
          [evidence] = await tx.insert(jobLabourEntriesTable).values({
            ...common, notes: String(item.description), workDate: item.workDate as string | undefined,
          }).returning({ id: jobLabourEntriesTable.id });
        } else if (item.kind === "materials") {
          [evidence] = await tx.insert(jobMaterialUsagesTable).values({
            ...common, name: String(item.description),
          }).returning({ id: jobMaterialUsagesTable.id });
        } else {
          [evidence] = await tx.insert(jobOtherDirectCostsTable).values({
            ...common, description: String(item.description),
          }).returning({ id: jobOtherDirectCostsTable.id });
        }
        await tx.insert(financeAuditEventsTable).values({
          companyId: company.id, ownerUserId: userId, actorUserId: userId,
          entityType: item.kind === "direct" ? "other-costs" : String(item.kind), entityId: evidence.id,
          action: "created_confirmed",
          afterData: { ...common, description: item.description, assistantApproved: true },
        });
        created.push({
          id: evidence.id, kind: String(item.kind), description: String(item.description),
          amount: Number(item.amount), hasReceipt: false, hasExpense: false, editable: true,
        });
      }
      const total = created.reduce((sum, item) => sum + item.amount, 0);
      return {
        text: created.length === 1
          ? `I've added £${created[0].amount.toFixed(2)} for ${created[0].description} to ${job.customerName}'s Job J-${job.id}.`
          : `I've added ${created.length} costs totalling £${total.toFixed(2)} to ${job.customerName}'s Job J-${job.id}.`,
        href: `/jobs/${job.id}`, recordType: "job", recordId: job.id,
        data: { jobId: job.id, items: created, total: Math.round(total * 100) / 100 },
      };
    }
    case "update_job_cost": {
      const job = await ownedJob(tx, userId, Number(args.id));
      const kind = args.kind as EditableJobCostKind;
      const table = jobCostTable(kind);
      const [existing] = await tx.select().from(table).where(and(
        eq(table.id, Number(args.costId)),
        eq(table.jobId, job.id),
        eq(table.ownerUserId, userId),
      )).limit(1);
      if (!existing) throw new AssistantError("The cost entry was not found on this Job.", 404);
      if (existing.sourceReceiptId != null || existing.sourceExpenseId != null || existing.confirmationState !== "confirmed") {
        throw new AssistantError("This cost is unconfirmed or linked to financial evidence and cannot be changed through the Assistant.");
      }
      const previousDescription = kind === "labour"
        ? (existing as typeof jobLabourEntriesTable.$inferSelect).entryType
          || (existing as typeof jobLabourEntriesTable.$inferSelect).notes
          || (existing as typeof jobLabourEntriesTable.$inferSelect).personName
          || "Labour"
        : kind === "materials"
          ? (existing as typeof jobMaterialUsagesTable.$inferSelect).name
          : (existing as typeof jobOtherDirectCostsTable.$inferSelect).description;
      const nextDescription = args.description == null ? previousDescription : String(args.description);
      const previousAmount = existing.actualCost == null ? null : Number(existing.actualCost);
      const nextAmount = args.amount === undefined ? previousAmount : Number(args.amount);
      if (nextAmount != null) {
        const invalidCost = finiteNonNegative(nextAmount, "actualCost", true);
        if (invalidCost) throw new AssistantError(invalidCost);
      }
      const previousCategory = kind === "direct"
        ? (existing as typeof jobOtherDirectCostsTable.$inferSelect).category : null;
      const nextCategory = args.category === undefined ? previousCategory : args.category as string | null;
      const scope = and(eq(table.id, Number(args.costId)), eq(table.jobId, job.id), eq(table.ownerUserId, userId));
      let savedDescription: string | null | undefined;
      let savedAmount: string | null | undefined;
      let savedCategory: string | null | undefined;
      if (kind === "labour") {
        const [saved] = await tx.update(jobLabourEntriesTable).set({
          entryType: nextDescription,
          ...(nextAmount == null ? {} : { actualCost: nextAmount.toFixed(2) }),
          updatedByUserId: userId, updatedAt: new Date(),
        }).where(scope).returning({ description: jobLabourEntriesTable.entryType, amount: jobLabourEntriesTable.actualCost });
        savedDescription = saved?.description;
        savedAmount = saved?.amount;
      } else if (kind === "materials") {
        const [saved] = await tx.update(jobMaterialUsagesTable).set({
          name: nextDescription,
          ...(nextAmount == null ? {} : { actualCost: nextAmount.toFixed(2) }),
          updatedByUserId: userId, updatedAt: new Date(),
        }).where(scope).returning({ description: jobMaterialUsagesTable.name, amount: jobMaterialUsagesTable.actualCost });
        savedDescription = saved?.description;
        savedAmount = saved?.amount;
      } else {
        const [saved] = await tx.update(jobOtherDirectCostsTable).set({
          description: nextDescription,
          ...(nextAmount == null ? {} : { actualCost: nextAmount.toFixed(2) }),
          ...(args.category === undefined ? {} : { category: nextCategory }),
          updatedByUserId: userId, updatedAt: new Date(),
        }).where(scope).returning({
          description: jobOtherDirectCostsTable.description,
          amount: jobOtherDirectCostsTable.actualCost,
          category: jobOtherDirectCostsTable.category,
        });
        savedDescription = saved?.description;
        savedAmount = saved?.amount;
        savedCategory = saved?.category;
      }
      const persistedAmount = savedAmount == null ? null : Number(savedAmount);
      const persistedCategory = savedCategory ?? null;
      if (savedDescription !== nextDescription || persistedAmount !== nextAmount
        || (kind === "direct" && persistedCategory !== nextCategory)) {
        throw new AssistantError("I couldn't verify the saved Job cost. Check the record before trying again.", 409);
      }
      const [company] = await tx.select({ id: companiesTable.id }).from(companiesTable)
        .where(eq(companiesTable.ownerUserId, userId)).limit(1);
      if (company) {
        await tx.insert(financeAuditEventsTable).values({
          companyId: company.id, ownerUserId: userId, actorUserId: userId,
          entityType: kind === "labour" ? "labour" : kind === "materials" ? "materials" : "other-costs",
          entityId: Number(args.costId),
          action: "corrected_confirmed",
          beforeData: { description: previousDescription, actualCost: existing.actualCost,
            ...(kind === "direct" ? { category: previousCategory } : {}) },
          afterData: { description: nextDescription, actualCost: savedAmount,
            ...(kind === "direct" ? { category: persistedCategory } : {}), assistantApproved: true },
        });
      }
      return {
        text: `I've updated cost #${Number(args.costId)} on ${job.customerName}'s Job J-${job.id}: ${previousDescription} is now ${nextDescription}${persistedAmount == null ? "" : ` at £${persistedAmount.toFixed(2)}`}${kind === "direct" && persistedCategory !== previousCategory ? `, category ${persistedCategory || "uncategorised"}` : ""}.`,
        href: `/jobs/${job.id}?tab=costs`, recordType: "job", recordId: job.id,
        data: { jobId: job.id, costId: Number(args.costId), kind, description: nextDescription,
          amount: persistedAmount, ...(kind === "direct" ? { category: persistedCategory } : {}) },
      };
    }
    case "read_unpaid_invoices": {
      const rows = await tx.select({ id: quotesTable.id, invoiceNumber: quotesTable.invoiceNumber, customerDetails: quotesTable.customerDetails,
        total: quotesTable.totalWithVat, dueDate: quotesTable.dueDate, status: quotesTable.status, remainingBalance: quotesTable.remainingBalance }).from(quotesTable)
        .leftJoin(enquiriesTable, eq(enquiriesTable.id, quotesTable.enquiryId))
        .where(and(quoteScope(userId), eq(quotesTable.documentType, "invoice"), isNull(quotesTable.paidAt), sql`${quotesTable.status} not in ('draft', 'cancelled', 'paid', 'void')`))
        .orderBy(desc(quotesTable.updatedAt)).limit(50);
      const totalOutstanding = rows.reduce((sum, row) => sum + Number(row.remainingBalance ?? row.total ?? 0), 0);
      const top = rows.slice(0, 5).map(row => {
        const name = row.customerDetails?.split("\n")[0]?.trim() || "Customer";
        const ref = row.invoiceNumber || `#${row.id}`;
        const amt = gbp(row.remainingBalance ?? row.total) ?? "£0.00";
        return `${ref} for ${name} (${amt}${row.dueDate ? `, due ${row.dueDate}` : ""})`;
      }).join("; ");
      const summary = rows.length
        ? `Found ${rows.length} unpaid invoice${rows.length === 1 ? "" : "s"} totalling ${gbp(totalOutstanding)}: ${top}.${rows.length > 5 ? ` Showing the first 5 of ${rows.length}.` : ""}`
        : "There are no unpaid issued invoices.";
      return { text: summary, data: rows, href: "/invoices" };
    }
    case "draft_payment_reminder": {
      const invoice = await ownedQuote(tx, userId, Number(args.id));
      if (invoice.documentType !== "invoice") throw new AssistantError("Select an invoice to draft a payment reminder.");
      if (invoice.paidAt || ["paid", "void", "cancelled", "draft"].includes(invoice.status)) throw new AssistantError("This invoice is not an issued unpaid invoice.");
      const customer = invoice.customerDetails?.split("\n")[0] || "there";
      return { text: `Draft only — nothing sent.\n\nHi ${customer},\nA reminder about invoice ${invoice.invoiceNumber || invoice.id} for £${Number(invoice.totalWithVat).toFixed(2)}${invoice.dueDate ? `, due on ${invoice.dueDate}` : ", which is outstanding"}. Please let us know if you have any questions. If you have already paid, thank you and please disregard this reminder.`, href: `/invoices/${invoice.id}` };
    }
    case "read_schedule": {
      const rows = await tx.select({ id: jobsTable.id, customerName: jobsTable.customerName, status: jobsTable.status,
        siteSurveyDate: jobsTable.siteSurveyDate, installationStartDate: jobsTable.installationStartDate, installationEndDate: jobsTable.installationEndDate, installDate: jobsTable.installDate })
        .from(jobsTable).leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId))
        .where(jobScope(userId)).orderBy(desc(jobsTable.updatedAt)).limit(50);
      const dated = rows.filter(r => r.siteSurveyDate || r.installationStartDate || r.installDate);
      const top = dated.slice(0, 5).map(r => {
        const dates = [
          r.siteSurveyDate ? `survey ${r.siteSurveyDate}` : "",
          r.installationStartDate ? `install ${r.installationStartDate}` : r.installDate ? `install ${r.installDate}` : "",
        ].filter(Boolean).join(", ");
        return `J-${r.id} ${r.customerName} (${dates})`;
      }).join("; ");
      return {
        text: dated.length
          ? `Found ${dated.length} job${dated.length === 1 ? "" : "s"} with scheduled dates: ${top}. No dates have been changed.`
          : "No jobs currently have survey or installation dates recorded.",
        href: "/schedule", data: rows,
      };
    }
    case "read_calendar_events": {
      const from = new Date(String(args.from));
      const to = new Date(String(args.to));
      const events = await listCalendarEvents(tx, userId, from, to, {
        eventType: args.eventType as string | undefined,
        status: args.status as string | undefined,
        customerName: args.customerName as string | undefined,
      });
      const top = events.slice(0, 5).map(ev =>
        `${formatLondonDateTime(ev.startsAt)}: ${ev.customerName} — ${ev.title} (${ev.eventType.replaceAll("_", " ")}, ${ev.status})`,
      ).join("; ");
      return {
        text: events.length
          ? `Found ${events.length} calendar ${events.length === 1 ? "event" : "events"}: ${top}.${events.length > 5 ? ` Showing the first 5 of ${events.length}.` : ""}`
          : "Nothing is scheduled in that date range.",
        href: "/schedule",
        data: { events },
      };
    }
    case "create_calendar_event": {
      const result = await createCalendarEvent(tx, userId, {
        customerName: String(args.customerName),
        title: String(args.title),
        eventType: String(args.eventType),
        startsAt: new Date(String(args.startsAt)),
        endsAt: new Date(String(args.endsAt)),
        jobId: args.jobId == null ? null : Number(args.jobId),
        location: args.location == null ? null : String(args.location),
        notes: args.notes == null ? null : String(args.notes),
        idempotencyKey: `assistant:${userId}:${idempotencyKey ?? "missing-request-id"}`,
      });
      if (result.kind === "missing_company") throw new AssistantError("Complete your business profile before creating calendar events.", 409);
      if (result.kind === "missing_job") throw new AssistantError("Linked Job not found in your business.", 404);
      if (result.kind === "idempotency_conflict") throw new AssistantError("This calendar request conflicts with an earlier request. Reload Schedule before retrying.", 409);
      const event = result.event;
      return {
        text: `${result.kind === "existing" ? "I've confirmed this appointment is already scheduled" : "I've scheduled an appointment"} for ${event.customerName}: ${event.title} at ${new Date(event.startsAt).toLocaleString("en-GB", { timeZone: "Europe/London" })}.`,
        href: event.jobId ? `/jobs/${event.jobId}` : "/schedule",
        recordType: "calendar_event", recordId: event.id, data: event,
      };
    }
    case "update_calendar_event": {
      const { id: eventId, ...updates } = args;
      const event = await getCalendarEvent(tx, userId, Number(eventId));
      if (!event) throw new AssistantError("Calendar event not found in your business.", 404);
      const normalized: Record<string, unknown> = { ...updates };
      if (updates.startsAt != null) normalized.startsAt = new Date(String(updates.startsAt));
      if (updates.endsAt != null) normalized.endsAt = new Date(String(updates.endsAt));
      const result = await updateCalendarEvent(tx, userId, Number(eventId), normalized);
      if (result.kind === "missing_event") throw new AssistantError("Calendar event not found in your business.", 404);
      if (result.kind === "missing_job") throw new AssistantError("Linked Job not found in your business.", 404);
      if (result.kind === "invalid_range") throw new AssistantError("Event end time must be after its start time.");
      return {
        text: result.event.status === "cancelled"
          ? `I've cancelled ${result.event.title} for ${result.event.customerName}.`
          : result.event.status === "completed"
            ? `I've marked ${result.event.title} for ${result.event.customerName} complete.`
            : `I've updated ${result.event.title} for ${result.event.customerName}.`,
        href: result.event.jobId ? `/jobs/${result.event.jobId}` : "/schedule",
        recordType: "calendar_event", recordId: result.event.id, data: result.event,
      };
    }
    case "business_summary": {
      const [invoices] = await tx.select({
        count: sql<number>`count(*)::int`,
        issuedTotal: sql<string>`coalesce(sum(${quotesTable.totalWithVat}) filter (where ${quotesTable.status} not in ('draft','void','cancelled')), 0)`,
        paidTotal: sql<string>`coalesce(sum(${quotesTable.totalWithVat}) filter (where ${quotesTable.paidAt} is not null or ${quotesTable.status} = 'paid'), 0)`,
      }).from(quotesTable).leftJoin(enquiriesTable, eq(enquiriesTable.id, quotesTable.enquiryId))
        .where(and(quoteScope(userId), eq(quotesTable.documentType, "invoice")));
      const [jobs] = await tx.select({ count: sql<number>`count(*)::int` }).from(jobsTable)
        .leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId)).where(jobScope(userId));
      return {
        text: `All-time business summary: ${jobs?.count ?? 0} jobs and ${invoices?.count ?? 0} invoices (${gbp(invoices?.issuedTotal) ?? "£0.00"} issued, ${gbp(invoices?.paidTotal) ?? "£0.00"} paid). These are basic invoice totals, not profit or tax calculations.`,
        href: "/finance", data: { invoices, jobs },
      };
    }
    case "read_customer_overview": {
      const query = String(args.query).trim();
      const pattern = `%${query.replace(/[%_\\]/g, "\\$&")}%`;
      const aiReceptionistEntitled = await isAiReceptionistEntitled(userId, options);
      const enquiries = await tx.select({
        id: enquiriesTable.id, customerName: enquiriesTable.customerName,
        customerEmail: enquiriesTable.customerEmail, customerPhone: enquiriesTable.customerPhone,
        projectType: enquiriesTable.projectType, location: enquiriesTable.location,
        status: enquiriesTable.status, channel: enquiriesTable.channel, createdAt: enquiriesTable.createdAt,
      }).from(enquiriesTable).where(and(owner(userId), or(
        ilike(enquiriesTable.customerName, pattern),
        ilike(enquiriesTable.customerEmail, pattern),
        ilike(enquiriesTable.customerPhone, pattern),
      ))).orderBy(desc(enquiriesTable.createdAt)).limit(10);
      const docRows = await tx.select({ quote: quotesTable }).from(quotesTable)
        .leftJoin(enquiriesTable, eq(enquiriesTable.id, quotesTable.enquiryId))
        .where(and(quoteScope(userId), or(
          ilike(quotesTable.customerDetails, pattern),
          ilike(quotesTable.emailRecipient, pattern),
        ))).orderBy(desc(quotesTable.createdAt)).limit(15);
      const docs = [...new Map(docRows.map(({ quote }) => [quote.id, quote])).values()];
      const quotes = docs.filter(d => d.documentType === "quote").map(safeLinkedQuote);
      const invoices = docs.filter(d => d.documentType === "invoice").map(safeLinkedQuote);
      const jobRows = await tx.select({ job: jobsTable }).from(jobsTable)
        .leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId))
        .where(and(jobScope(userId), ilike(jobsTable.customerName, pattern)))
        .orderBy(desc(jobsTable.createdAt)).limit(10);
      const uniqueJobRows = [...new Map(jobRows.map(({ job }) => [job.id, job])).values()];
      const jobs = uniqueJobRows.map(safeLinkedJob);
      const events = await tx.select().from(calendarEventsTable)
        .where(and(eq(calendarEventsTable.ownerUserId, userId), ilike(calendarEventsTable.customerName, pattern)))
        .orderBy(asc(calendarEventsTable.startsAt)).limit(10);
      const calls = aiReceptionistEntitled
        ? await tx.select({
          id: aiCallsTable.id, callerName: aiCallsTable.callerName, callerPhone: aiCallsTable.callerPhone,
          callStatus: aiCallsTable.callStatus, followUpRequired: aiCallsTable.followUpRequired,
          enquiryId: aiCallsTable.enquiryId, createdAt: aiCallsTable.createdAt,
        }).from(aiCallsTable).where(and(eq(aiCallsTable.ownerUserId, userId), or(
          ilike(aiCallsTable.callerName, pattern),
          ilike(aiCallsTable.callerPhone, pattern),
        ))).orderBy(desc(aiCallsTable.createdAt)).limit(10)
        : [];

      const totalFound = enquiries.length + quotes.length + invoices.length + jobs.length + events.length + calls.length;
      if (totalFound === 0) {
        return {
          text: `No authorised records were found for "${query}".`,
          data: { query, ambiguous: false, enquiries: [], quotes: [], invoices: [], jobs: [], calendarEvents: [], aiCalls: [] },
          candidates: [],
        };
      }

      // Detect distinct customers who happen to share the same name — never combine them automatically.
      type NodeItem = {
        key: string;
        kind: "enquiry" | "quote" | "invoice" | "job" | "event" | "call";
        id: number;
        displayName: string;
        email: string | null;
        phone: string | null;
        location: string | null;
        linkKeys: string[];
      };
      const nodes: NodeItem[] = [
        ...enquiries.map(e => ({
          key: `e:${e.id}`, kind: "enquiry" as const, id: e.id,
          displayName: e.customerName,
          email: normalizeEmail(e.customerEmail),
          phone: normalizePhone(e.customerPhone),
          location: e.location?.trim() || null,
          linkKeys: [`enq:${e.id}`],
        })),
        ...docs.map(d => {
          const contact = extractContactFromDetails(d.customerDetails, d.emailRecipient);
          const linkKeys = [`doc:${d.id}`];
          if (d.enquiryId != null) linkKeys.push(`enq:${d.enquiryId}`);
          if (d.jobId != null) linkKeys.push(`job:${d.jobId}`);
          return {
            key: `d:${d.id}`, kind: (d.documentType === "invoice" ? "invoice" : "quote") as "quote" | "invoice", id: d.id,
            displayName: d.customerDetails?.split("\n")[0]?.trim() || query,
            email: contact.email, phone: contact.phone, location: null,
            linkKeys,
          };
        }),
        ...uniqueJobRows.map(j => {
          const linkKeys = [`job:${j.id}`];
          if (j.enquiryId != null) linkKeys.push(`enq:${j.enquiryId}`);
          if (j.quoteId != null) linkKeys.push(`doc:${j.quoteId}`);
          return {
            key: `j:${j.id}`, kind: "job" as const, id: j.id,
            displayName: j.customerName,
            email: null, phone: null, location: j.location?.trim() || null,
            linkKeys,
          };
        }),
        ...events.map(ev => {
          const linkKeys = [`ev:${ev.id}`];
          if (ev.jobId != null) linkKeys.push(`job:${ev.jobId}`);
          return {
            key: `ev:${ev.id}`, kind: "event" as const, id: ev.id,
            displayName: ev.customerName,
            email: null, phone: null, location: ev.location?.trim() || null,
            linkKeys,
          };
        }),
        ...calls.map(c => {
          const linkKeys = [`call:${c.id}`];
          if (c.enquiryId != null) linkKeys.push(`enq:${c.enquiryId}`);
          return {
            key: `c:${c.id}`, kind: "call" as const, id: c.id,
            displayName: c.callerName?.trim() || query,
            email: null, phone: normalizePhone(c.callerPhone), location: null,
            linkKeys,
          };
        }),
      ];

      const parent = new Map<string, string>(nodes.map(n => [n.key, n.key]));
      const find = (k: string): string => {
        const p = parent.get(k)!;
        if (p === k) return k;
        const root = find(p);
        parent.set(k, root);
        return root;
      };
      const union = (a: string, b: string) => {
        const ra = find(a), rb = find(b);
        if (ra !== rb) parent.set(ra, rb);
      };
      const byLink = new Map<string, string>();
      const byEmail = new Map<string, string>();
      const byPhone = new Map<string, string>();
      for (const node of nodes) {
        for (const lk of node.linkKeys) {
          const existing = byLink.get(lk);
          if (existing) union(node.key, existing);
          else byLink.set(lk, node.key);
        }
        if (node.email) {
          const existing = byEmail.get(node.email);
          if (existing) union(node.key, existing);
          else byEmail.set(node.email, node.key);
        }
        if (node.phone) {
          const existing = byPhone.get(node.phone);
          if (existing) union(node.key, existing);
          else byPhone.set(node.phone, node.key);
        }
      }

      const rawGroups = new Map<string, NodeItem[]>();
      for (const node of nodes) {
        const root = find(node.key);
        const list = rawGroups.get(root) ?? [];
        list.push(node);
        rawGroups.set(root, list);
      }
      const clusterSummaries = [...rawGroups.values()].map(group => {
        const emails = [...new Set(group.map(n => n.email).filter((v): v is string => !!v))];
        const phones = [...new Set(group.map(n => n.phone).filter((v): v is string => !!v))];
        const locations = [...new Set(group.map(n => n.location).filter((v): v is string => !!v))];
        const names = [...new Set(group.map(n => n.displayName.trim()).filter(Boolean))];
        return {
          displayName: names[0] ?? query,
          email: emails[0] ?? null,
          phone: phones[0] ?? null,
          location: locations[0] ?? null,
          emails, phones, locations,
          enquiryIds: group.filter(n => n.kind === "enquiry").map(n => n.id),
          quoteIds: group.filter(n => n.kind === "quote").map(n => n.id),
          invoiceIds: group.filter(n => n.kind === "invoice").map(n => n.id),
          jobIds: group.filter(n => n.kind === "job").map(n => n.id),
          eventIds: group.filter(n => n.kind === "event").map(n => n.id),
          callIds: group.filter(n => n.kind === "call").map(n => n.id),
        };
      });

      const identifiedClusters = clusterSummaries.filter(c => c.emails.length > 0 || c.phones.length > 0);
      const distinctLocations = new Set(clusterSummaries.flatMap(c => c.locations.map(l => l.toLowerCase())));
      const distinctNames = new Set(clusterSummaries.map(c => c.displayName.toLowerCase()));
      const hasMultipleCustomers = identifiedClusters.length >= 2
        || (clusterSummaries.length >= 2 && (distinctLocations.size >= 2 || distinctNames.size >= 2));

      if (hasMultipleCustomers) {
        const distinctCustomers = clusterSummaries.map((c, idx) => {
          const hints = [c.email, c.phone, c.location].filter(Boolean).join(", ");
          const counts = [
            c.enquiryIds.length ? `${c.enquiryIds.length} enquir${c.enquiryIds.length === 1 ? "y" : "ies"}` : "",
            c.quoteIds.length ? `${c.quoteIds.length} quote${c.quoteIds.length === 1 ? "" : "s"}` : "",
            c.invoiceIds.length ? `${c.invoiceIds.length} invoice${c.invoiceIds.length === 1 ? "" : "s"}` : "",
            c.jobIds.length ? `${c.jobIds.length} job${c.jobIds.length === 1 ? "" : "s"}` : "",
          ].filter(Boolean).join(", ");
          return {
            index: idx + 1,
            displayName: c.displayName,
            email: c.email,
            phone: c.phone,
            location: c.location,
            enquiryIds: c.enquiryIds,
            quoteIds: c.quoteIds,
            invoiceIds: c.invoiceIds,
            jobIds: c.jobIds,
            summary: `${idx + 1}) ${c.displayName}${hints ? ` (${hints})` : ""}${counts ? ` — ${counts}` : ""}`,
          };
        });
        const disambiguationCandidates = distinctCustomers.flatMap(c => {
          const hint = [c.email, c.phone, c.location].filter(Boolean).join(" · ");
          if (c.enquiryIds[0] != null) return [{ type: "enquiry", id: c.enquiryIds[0], label: `${c.displayName}${hint ? ` · ${hint}` : ""} · E-${c.enquiryIds[0]}` }];
          if (c.jobIds[0] != null) return [{ type: "job", id: c.jobIds[0], label: `${c.displayName}${hint ? ` · ${hint}` : ""} · J-${c.jobIds[0]}` }];
          if (c.quoteIds[0] != null) return [{ type: "quote", id: c.quoteIds[0], label: `${c.displayName}${hint ? ` · ${hint}` : ""} · Quote Q-${c.quoteIds[0]}` }];
          if (c.invoiceIds[0] != null) return [{ type: "invoice", id: c.invoiceIds[0], label: `${c.displayName}${hint ? ` · ${hint}` : ""} · Invoice #${c.invoiceIds[0]}` }];
          return [];
        });
        return {
          text: `I found ${distinctCustomers.length} different customers matching "${query}" and will not combine them automatically: ${distinctCustomers.map(c => c.summary).join("; ")}. Which customer do you mean?`,
          data: {
            query,
            ambiguous: true,
            distinctCustomers,
            enquiries: [], quotes: [], invoices: [], jobs: [], calendarEvents: [], aiCalls: [],
          },
          candidates: disambiguationCandidates,
        };
      }

      const sections: string[] = [];
      if (enquiries.length) {
        sections.push(`${enquiries.length} enquir${enquiries.length === 1 ? "y" : "ies"} (latest E-${enquiries[0].id}: ${enquiries[0].projectType || "general"}, ${enquiries[0].status.replaceAll("_", " ")})`);
      }
      if (quotes.length) {
        sections.push(`${quotes.length} quote${quotes.length === 1 ? "" : "s"} (latest Q-${quotes[0].id}: ${gbp(quotes[0].totalWithVat) ?? "unpriced"}, ${quotes[0].status}, ${describeDeposit(quotes[0])})`);
      }
      if (invoices.length) {
        sections.push(`${invoices.length} invoice${invoices.length === 1 ? "" : "s"} (latest ${invoices[0].invoiceNumber || `#${invoices[0].id}`}: ${gbp(invoices[0].totalWithVat) ?? "£0.00"}, ${invoices[0].paidAt || invoices[0].status === "paid" ? "paid" : invoices[0].status})`);
      }
      if (jobs.length) {
        sections.push(`${jobs.length} job${jobs.length === 1 ? "" : "s"} (latest ${jobs[0].reference}: ${jobs[0].status})`);
      }
      if (events.length) {
        sections.push(`${events.length} calendar event${events.length === 1 ? "" : "s"} (next: ${events[0].title} on ${formatLondonDateTime(events[0].startsAt)})`);
      }
      if (calls.length) {
        sections.push(`${calls.length} AI receptionist call${calls.length === 1 ? "" : "s"}`);
      }
      const primaryRecord = jobs[0] ? { recordType: "job", recordId: jobs[0].id, href: jobs[0].href }
        : enquiries[0] ? { recordType: "enquiry", recordId: enquiries[0].id, href: `/enquiries/${enquiries[0].id}` }
          : quotes[0] ? { recordType: "quote", recordId: quotes[0].id, href: quotes[0].href }
            : invoices[0] ? { recordType: "invoice", recordId: invoices[0].id, href: invoices[0].href }
              : { href: "/dashboard" };
      const candidates = [
        ...enquiries.map(e => ({ type: "enquiry", id: e.id, label: `${e.customerName} · E-${e.id} · ${e.status}` })),
        ...quotes.map(q => ({ type: "quote", id: q.id, label: `${q.customerName ?? query} · Quote Q-${q.id} · ${q.status}` })),
        ...invoices.map(i => ({ type: "invoice", id: i.id, label: `${i.customerName ?? query} · ${i.invoiceNumber || `Invoice #${i.id}`} · ${i.status}` })),
        ...jobs.map(j => ({ type: "job", id: j.id, label: `${j.customerName} · ${j.reference} · ${j.status}` })),
      ];
      return {
        text: `Customer overview for ${query}: ${sections.join("; ")}.`,
        ...primaryRecord,
        data: {
          query,
          ambiguous: false,
          enquiries: enquiries.map(e => ({ ...e, reference: `E-${e.id}`, href: `/enquiries/${e.id}` })),
          quotes, invoices, jobs,
          calendarEvents: events.map(safeLinkedEvent),
          aiCalls: calls,
        },
        candidates,
      };
    }
    case "read_record_timeline": {
      const recordType = String(args.recordType) as "enquiry" | "job";
      const recordId = Number(args.id);
      const limit = args.limit == null ? 10 : Number(args.limit);
      const category = args.category as TimelineCategory | undefined;
      const aiReceptionistEntitled = await isAiReceptionistEntitled(userId, options);
      if (category === "calls" && !aiReceptionistEntitled) {
        throw new AssistantError("AI Receptionist is not included in your current subscription plan.", 402);
      }
      let page: { events: Array<{ occurredAt: string; title: string; detail: string | null; amount: number | null; status: string | null; category: string }>; hasMore: boolean; nextOffset: number | null } | null = null;
      let label = "";
      let href = "";
      if (recordType === "enquiry") {
        const enquiry = await ownedEnquiry(tx, userId, recordId);
        const [linkedJob] = await tx.select({ id: jobsTable.id }).from(jobsTable)
          .leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId))
          .where(and(jobScope(userId), eq(jobsTable.enquiryId, enquiry.id))).limit(1);
        page = await loadTimelinePageFromDatabase({
          enquiryId: enquiry.id, jobId: linkedJob?.id ?? null, userId,
          limit, offset: 0, order: "newest", category,
        });
        label = `Enquiry E-${enquiry.id} (${enquiry.customerName})`;
        href = `/enquiries/${enquiry.id}`;
      } else {
        const job = await ownedJob(tx, userId, recordId);
        page = job.enquiryId != null
          ? await loadTimelinePageFromDatabase({
            enquiryId: job.enquiryId, jobId: job.id, userId,
            limit, offset: 0, order: "newest", category,
          })
          : await loadManualJobTimelinePageFromDatabase({
            jobId: job.id, userId, limit, offset: 0, order: "newest", category,
          });
        label = `Job J-${job.id} (${job.customerName})`;
        href = `/jobs/${job.id}`;
      }
      const events = (page?.events ?? []).filter(ev => aiReceptionistEntitled || ev.category !== "calls");
      const top = events.slice(0, 5).map(ev => {
        const date = ev.occurredAt.slice(0, 10);
        const amt = ev.amount != null ? ` (${gbp(ev.amount)})` : "";
        return `${date}: ${ev.title}${amt}`;
      }).join("; ");
      return {
        text: events.length
          ? `Timeline for ${label} (${events.length} recent event${events.length === 1 ? "" : "s"}): ${top}.`
          : `No timeline events recorded for ${label}.`,
        href,
        recordType,
        recordId,
        data: { recordType, id: recordId, events, hasMore: page?.hasMore ?? false },
      };
    }
  }
}
