import { and, desc, eq, ilike, isNull, or, sql } from "drizzle-orm";
import {
  db, companiesTable, enquiriesTable, jobsTable, quotesTable,
  calendarEventsTable,
  jobLabourEntriesTable, jobMaterialUsagesTable, jobOtherDirectCostsTable, financeAuditEventsTable,
} from "@workspace/db";
import { CreateEnquiryBody } from "@workspace/api-zod";
import { createManualQuoteDraft, mergeManualQuoteBrandingSnapshot } from "../../lib/manual-quote-draft";
import { hasBrandingSnapshot, hydrateManualQuote } from "../../lib/manual-quote-storage";
import { companyBrandingSnapshot } from "../../lib/document-branding";
import { calculateManualQuoteTotals, calculateManualQuoteDeposit, normalizeManualQuoteLineItems } from "../../lib/manual-quote-financials";
import { AssistantError, parseTool, type Measurement, type SearchRecordsInput, type ToolName } from "./contracts";
import { owner, quoteScope, jobScope } from "./scope";
import { searchRecords } from "./record-search";
import { evidenceState, finiteNonNegative } from "../jobCostEvidence";
import { findComparableJobs, getJobProfitability, getSupplierPriceHistory } from "../cost-intelligence";
import { createCalendarEvent, getCalendarEvent, listCalendarEvents, updateCalendarEvent } from "../calendar-events";
import { capturedContacts, correctCapturedDimensions, quoteCaptureDescription, quoteMeasurements } from "./quote-capture";

export type AssistantTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type ToolResult = { text: string; href?: string; data?: unknown; recordType?: string; recordId?: number; candidates?: Array<{ type: string; id: number; label?: string; matchQuality?: "exact" | "fuzzy" }> };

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
    const table = input.kind === "materials" ? jobMaterialUsagesTable : jobOtherDirectCostsTable;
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
    return `Add ${detail} to this Job?`;
  }
  if (tool === "update_job_cost") {
    const job = await ownedJob(tx, userId, Number(input.id));
    const table = input.kind === "materials" ? jobMaterialUsagesTable : jobOtherDirectCostsTable;
    const [cost] = await tx.select().from(table).where(and(
      eq(table.id, Number(input.costId)),
      eq(table.jobId, job.id),
      eq(table.ownerUserId, userId),
    )).limit(1);
    if (!cost) throw new AssistantError("The cost entry was not found on this Job.", 404);
    if (cost.sourceReceiptId != null || cost.sourceExpenseId != null) {
      throw new AssistantError("Receipt-linked costs cannot be corrected by voice. Review the evidence in Job Costs.");
    }
    const description = input.kind === "materials"
      ? (cost as typeof jobMaterialUsagesTable.$inferSelect).name
      : (cost as typeof jobOtherDirectCostsTable.$inferSelect).description;
    const nextDescription = input.description == null ? description : String(input.description);
    const nextAmount = input.amount == null ? Number(cost.actualCost ?? 0) : Number(input.amount);
    return `Change ${description} on ${job.customerName}'s Job to ${nextDescription} for £${nextAmount.toFixed(2)}?`;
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
async function resolveLinkedRecords(tx: AssistantTx, userId: string, job: typeof jobsTable.$inferSelect) {
  const links = [eq(quotesTable.jobId, job.id)];
  if (job.quoteId != null) links.push(eq(quotesTable.id, job.quoteId));
  if (job.enquiryId != null) links.push(eq(quotesTable.enquiryId, job.enquiryId));
  const rows = await tx.select({ quote: quotesTable }).from(quotesTable)
    .leftJoin(enquiriesTable, eq(enquiriesTable.id, quotesTable.enquiryId))
    .where(and(quoteScope(userId), or(...links)))
    .orderBy(desc(quotesTable.createdAt));
  const unique = [...new Map(rows.map(({ quote }) => [quote.id, quote])).values()];
  const safe = (quote: typeof quotesTable.$inferSelect) => ({
    id: quote.id,
    customerName: quote.customerDetails?.split("\n")[0]?.trim() || null,
    status: quote.documentType === "quote" ? quote.proposalStatus || quote.status : quote.status,
    totalWithVat: quote.totalWithVat == null ? null : Number(quote.totalWithVat),
    href: quoteHref(quote),
    ...(quote.documentType === "quote" ? {
      depositType: quote.depositType,
      depositAmount: quote.depositAmount == null ? null : Number(quote.depositAmount),
      depositPaidAmount: quote.depositPaidAmount == null ? 0 : Number(quote.depositPaidAmount),
      depositPaidAt: quote.depositPaidAt,
    } : {
      paidAt: quote.paidAt,
      dueDate: quote.dueDate,
    }),
  });
  return {
    quotes: unique.filter(quote => quote.documentType === "quote").map(safe),
    invoices: unique.filter(quote => quote.documentType === "invoice").map(safe),
  };
}

/** Only this allow-listed layer can be called by the model; never accepts SQL or arbitrary record fields. */
export async function executeTool(tx: AssistantTx, userId: string, name: string, raw: unknown, transcript = "", expectedVersion?: string, idempotencyKey?: string): Promise<ToolResult> {
  const { tool, input: args } = parseTool(name, raw);
  if (tool === "update_calendar_event") {
    await targetVersion(tx, userId, tool, args);
    await tx.select({ id: calendarEventsTable.id }).from(calendarEventsTable)
      .where(and(eq(calendarEventsTable.id, Number(args.id)), eq(calendarEventsTable.ownerUserId, userId))).for("update");
  } else if (tool === "update_job_cost") {
    const table = args.kind === "materials" ? jobMaterialUsagesTable : jobOtherDirectCostsTable;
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
        customerEmail: enquiriesTable.customerEmail, customerPhone: enquiriesTable.customerPhone, location: enquiriesTable.location })
        .from(enquiriesTable).where(and(owner(userId), ilike(enquiriesTable.customerName, pattern))).limit(25);
      const quotes = await tx.select({ id: quotesTable.id, enquiryId: quotesTable.enquiryId, customerDetails: quotesTable.customerDetails })
        .from(quotesTable).leftJoin(enquiriesTable, eq(enquiriesTable.id, quotesTable.enquiryId))
        .where(and(quoteScope(userId), ilike(quotesTable.customerDetails, pattern))).limit(25);
      const jobs = await tx.select({ id: jobsTable.id, customerName: jobsTable.customerName, location: jobsTable.location })
        .from(jobsTable).leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId))
        .where(and(jobScope(userId), ilike(jobsTable.customerName, pattern))).limit(25);
      return { text: "Matching customer records. Choose the exact record if more than one matches.", data: { enquiries, quotes, jobs },
        candidates: [...enquiries.map(r => ({ type: "enquiry", id: r.id })), ...quotes.map(r => ({ type: "quote", id: r.id })), ...jobs.map(r => ({ type: "job", id: r.id }))] };
    }
    case "search_records":
      return searchRecords(tx, userId, args as SearchRecordsInput);
    case "create_enquiry": {
      const fields = CreateEnquiryBody.parse(args);
      const [row] = await tx.insert(enquiriesTable).values({ ...fields, ownerUserId: userId, status: "new_enquiry", channel: "manual" }).returning();
      return { text: `Created enquiry for ${row.customerName}.`, href: `/enquiries/${row.id}`, recordType: "enquiry", recordId: row.id };
    }
    case "read_enquiry": {
      const row = await ownedEnquiry(tx, userId, Number(args.id));
      const { id, customerName, customerEmail, customerPhone, location, projectType, description, budget, timescale, status } = row;
      return { text: `Enquiry ${id}: ${customerName}.`, href: `/enquiries/${id}`, data: { id, customerName, customerEmail, customerPhone, location, projectType, description, budget, timescale, status } };
    }
    case "update_enquiry": {
      const { id, ...updates } = args;
      await ownedEnquiry(tx, userId, Number(id));
      await tx.update(enquiriesTable).set({ ...updates, updatedAt: new Date() }).where(and(eq(enquiriesTable.id, Number(id)), owner(userId)));
      return { text: "Updated enquiry customer details.", href: `/enquiries/${id}`, recordType: "enquiry", recordId: Number(id) };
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
      return { text: `Saved draft quote for ${fields.customerName}.`, href: quoteHref(row), recordType: "quote", recordId: row.id, data: safeQuote(row) };
    }
    case "read_quote": {
      const row = await ownedQuote(tx, userId, Number(args.id));
      return {
        text: `${row.documentType === "invoice" ? "Invoice" : "Quote"} ${row.id}.`,
        href: quoteHref(row), recordType: row.documentType, recordId: row.id, data: safeQuote(row),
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
      return { text: "Saved the draft quote. Open the Quote editor to review pricing or issue it.", href: quoteHref(updated), recordType: "quote", recordId: updated.id, data: safeQuote(updated) };
    }
    case "read_job": {
      const row = await ownedJob(tx, userId, Number(args.id));
      const linkedRecords = await resolveLinkedRecords(tx, userId, row);
      return { text: `Job ${row.id}: ${row.customerName}.`, href: `/jobs/${row.id}`, recordType: "job", recordId: row.id, data: {
        id: row.id, customerName: row.customerName, location: row.location, projectDescription: row.projectDescription,
        status: row.status, notes: row.notes, siteSurveyDate: row.siteSurveyDate,
        installationStartDate: row.installationStartDate, installationEndDate: row.installationEndDate,
        linkedRecords,
      } };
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
      return { text: "Added the job note.", href: `/jobs/${row.id}`, recordType: "job", recordId: row.id };
    }
    case "add_job_cost": {
      const job = await ownedJob(tx, userId, Number(args.id));
      const [company] = await tx.select({ id: companiesTable.id }).from(companiesTable).where(eq(companiesTable.ownerUserId, userId)).limit(1);
      if (!company) throw new AssistantError("Set up your business profile before recording costs.");
      const items = Array.isArray(args.items) ? args.items as Array<Record<string, unknown>>
        : [{ kind: args.kind, description: args.description, amount: args.amount, workDate: args.workDate }];
      const created: Array<{ id: number; kind: string; description: string; amount: number; hasReceipt: false }> = [];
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
          amount: Number(item.amount), hasReceipt: false,
        });
      }
      const total = created.reduce((sum, item) => sum + item.amount, 0);
      return {
        text: created.length === 1
          ? `Recorded £${created[0].amount.toFixed(2)} ${created[0].description} cost on Job J-${job.id}.`
          : `Recorded ${created.length} costs totalling £${total.toFixed(2)} on Job J-${job.id}.`,
        href: `/jobs/${job.id}`, recordType: "job", recordId: job.id,
        data: { jobId: job.id, items: created, total: Math.round(total * 100) / 100 },
      };
    }
    case "update_job_cost": {
      const job = await ownedJob(tx, userId, Number(args.id));
      const kind = args.kind as "materials" | "direct";
      const table = kind === "materials" ? jobMaterialUsagesTable : jobOtherDirectCostsTable;
      const [existing] = await tx.select().from(table).where(and(
        eq(table.id, Number(args.costId)),
        eq(table.jobId, job.id),
        eq(table.ownerUserId, userId),
      )).limit(1);
      if (!existing) throw new AssistantError("The cost entry was not found on this Job.", 404);
      if (existing.sourceReceiptId != null || existing.sourceExpenseId != null) {
        throw new AssistantError("Receipt-linked costs cannot be corrected by voice. Review the evidence in Job Costs.");
      }
      const previousDescription = kind === "materials"
        ? (existing as typeof jobMaterialUsagesTable.$inferSelect).name
        : (existing as typeof jobOtherDirectCostsTable.$inferSelect).description;
      const nextDescription = args.description == null ? previousDescription : String(args.description);
      const nextAmount = args.amount == null ? Number(existing.actualCost ?? 0) : Number(args.amount);
      const invalidCost = finiteNonNegative(nextAmount, "actualCost", true);
      if (invalidCost) throw new AssistantError(invalidCost);
      if (kind === "materials") {
        await tx.update(jobMaterialUsagesTable).set({
          name: nextDescription, actualCost: nextAmount.toFixed(2), updatedByUserId: userId, updatedAt: new Date(),
        }).where(and(
          eq(jobMaterialUsagesTable.id, Number(args.costId)),
          eq(jobMaterialUsagesTable.jobId, job.id),
          eq(jobMaterialUsagesTable.ownerUserId, userId),
        ));
      } else {
        await tx.update(jobOtherDirectCostsTable).set({
          description: nextDescription, actualCost: nextAmount.toFixed(2), updatedByUserId: userId, updatedAt: new Date(),
        }).where(and(
          eq(jobOtherDirectCostsTable.id, Number(args.costId)),
          eq(jobOtherDirectCostsTable.jobId, job.id),
          eq(jobOtherDirectCostsTable.ownerUserId, userId),
        ));
      }
      const [company] = await tx.select({ id: companiesTable.id }).from(companiesTable)
        .where(eq(companiesTable.ownerUserId, userId)).limit(1);
      if (company) {
        await tx.insert(financeAuditEventsTable).values({
          companyId: company.id, ownerUserId: userId, actorUserId: userId,
          entityType: kind === "materials" ? "materials" : "other-costs", entityId: Number(args.costId),
          action: "corrected_confirmed",
          beforeData: { description: previousDescription, actualCost: existing.actualCost },
          afterData: { description: nextDescription, actualCost: nextAmount.toFixed(2), assistantApproved: true },
        });
      }
      return {
        text: `Updated ${previousDescription} on Job J-${job.id} to £${nextAmount.toFixed(2)}.`,
        href: `/jobs/${job.id}?tab=costs`, recordType: "job", recordId: job.id,
        data: { jobId: job.id, costId: Number(args.costId), kind, description: nextDescription, amount: nextAmount },
      };
    }
    case "read_unpaid_invoices": {
      const rows = await tx.select({ id: quotesTable.id, invoiceNumber: quotesTable.invoiceNumber, customerDetails: quotesTable.customerDetails,
        total: quotesTable.totalWithVat, dueDate: quotesTable.dueDate, status: quotesTable.status }).from(quotesTable)
        .leftJoin(enquiriesTable, eq(enquiriesTable.id, quotesTable.enquiryId))
        .where(and(quoteScope(userId), eq(quotesTable.documentType, "invoice"), isNull(quotesTable.paidAt), sql`${quotesTable.status} not in ('draft', 'cancelled', 'paid', 'void')`))
        .orderBy(desc(quotesTable.updatedAt)).limit(50);
      return { text: `Found ${rows.length} unpaid invoices (up to 50 most recently updated).`, data: rows, href: "/invoices" };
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
      return { text: "Schedule information for up to 50 recently updated jobs. No dates have been changed.", href: "/schedule", data: rows };
    }
    case "read_calendar_events": {
      const from = new Date(String(args.from));
      const to = new Date(String(args.to));
      const events = await listCalendarEvents(tx, userId, from, to, {
        eventType: args.eventType as string | undefined,
        status: args.status as string | undefined,
        customerName: args.customerName as string | undefined,
      });
      return {
        text: events.length
          ? `Found ${events.length} calendar ${events.length === 1 ? "event" : "events"} in that date range.`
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
        text: `${result.kind === "existing" ? "Calendar event already exists" : "Created calendar event"} for ${event.customerName}: ${event.title} at ${new Date(event.startsAt).toLocaleString("en-GB", { timeZone: "Europe/London" })}.`,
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
          ? `Cancelled ${result.event.title} for ${result.event.customerName}.`
          : result.event.status === "completed"
            ? `Marked ${result.event.title} for ${result.event.customerName} complete.`
            : `Updated ${result.event.title} for ${result.event.customerName}.`,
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
      return { text: "Basic all-time invoice totals and job count. Invoice totals are not profit or tax calculations; partial receipts and unconfirmed costs are not included.", href: "/finance", data: { invoices, jobs } };
    }
  }
}
