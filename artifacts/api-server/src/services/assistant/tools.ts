import { and, desc, eq, ilike, isNull, or, sql } from "drizzle-orm";
import {
  db, companiesTable, enquiriesTable, jobsTable, quotesTable,
  jobLabourEntriesTable, jobMaterialUsagesTable, jobOtherDirectCostsTable, financeAuditEventsTable,
} from "@workspace/db";
import { CreateEnquiryBody } from "@workspace/api-zod";
import { createManualQuoteDraft, mergeManualQuoteBrandingSnapshot } from "../../lib/manual-quote-draft";
import { hasBrandingSnapshot, hydrateManualQuote } from "../../lib/manual-quote-storage";
import { companyBrandingSnapshot } from "../../lib/document-branding";
import { calculateManualQuoteTotals, calculateManualQuoteDeposit, normalizeManualQuoteLineItems } from "../../lib/manual-quote-financials";
import { AssistantError, parseTool, type Measurement, type ToolName } from "./contracts";
import { evidenceState, finiteNonNegative } from "../jobCostEvidence";
import { capturedContacts, correctCapturedDimensions, quoteCaptureDescription, quoteMeasurements } from "./quote-capture";

export type AssistantTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type ToolResult = { text: string; href?: string; data?: unknown; recordType?: string; recordId?: number; candidates?: Array<{ type: string; id: number }> };
const owner = (userId: string) => eq(enquiriesTable.ownerUserId, userId);
const quoteScope = (userId: string) => or(eq(quotesTable.ownerUserId, userId),
  and(isNull(quotesTable.ownerUserId), eq(enquiriesTable.ownerUserId, userId)));
const jobScope = (userId: string) => or(eq(jobsTable.ownerUserId, userId),
  and(isNull(jobsTable.ownerUserId), eq(enquiriesTable.ownerUserId, userId)));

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
  const row = tool.includes("quote") ? await ownedQuote(tx, userId, id)
    : tool.includes("enquiry") ? await ownedEnquiry(tx, userId, id)
    : tool.includes("job") ? await ownedJob(tx, userId, id) : undefined;
  return row?.updatedAt.toISOString();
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

/** Only this allow-listed layer can be called by the model; never accepts SQL or arbitrary record fields. */
export async function executeTool(tx: AssistantTx, userId: string, name: string, raw: unknown, transcript = "", expectedVersion?: string): Promise<ToolResult> {
  const { tool, input: args } = parseTool(name, raw);
  if (["update_draft_quote", "update_enquiry", "add_job_note", "add_job_cost"].includes(tool)) {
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
      return { text: `${row.documentType === "invoice" ? "Invoice" : "Quote"} ${row.id}.`, href: quoteHref(row), data: safeQuote(row) };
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
      return { text: `Job ${row.id}: ${row.customerName}.`, href: `/jobs/${row.id}`, data: {
        id: row.id, customerName: row.customerName, location: row.location, projectDescription: row.projectDescription,
        status: row.status, notes: row.notes, siteSurveyDate: row.siteSurveyDate,
        installationStartDate: row.installationStartDate, installationEndDate: row.installationEndDate,
      } };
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
      const invalidCost = finiteNonNegative(args.amount, "actualCost", true);
      if (invalidCost) throw new AssistantError(invalidCost);
      const common = {
        jobId: job.id, companyId: company.id, ownerUserId: userId, actualCost: String(args.amount),
        sourceType: "manual", confirmationState: evidenceState("manual", "confirmed"), confirmedByUserId: userId, confirmedAt: new Date(),
        createdByUserId: userId, updatedByUserId: userId,
      };
      let evidence: { id: number };
      if (args.kind === "labour") [evidence] = await tx.insert(jobLabourEntriesTable).values({ ...common, notes: String(args.description), workDate: args.workDate as string | undefined }).returning({ id: jobLabourEntriesTable.id });
      else if (args.kind === "materials") [evidence] = await tx.insert(jobMaterialUsagesTable).values({ ...common, name: String(args.description) }).returning({ id: jobMaterialUsagesTable.id });
      else [evidence] = await tx.insert(jobOtherDirectCostsTable).values({ ...common, description: String(args.description) }).returning({ id: jobOtherDirectCostsTable.id });
      await tx.insert(financeAuditEventsTable).values({
        companyId: company.id, ownerUserId: userId, actorUserId: userId,
        entityType: args.kind === "direct" ? "other-costs" : String(args.kind), entityId: evidence.id,
        action: "created_confirmed", afterData: { ...common, description: args.description, assistantApproved: true },
      });
      return { text: `Recorded £${Number(args.amount).toFixed(2)} ${args.kind} cost after your approval.`, href: `/jobs/${job.id}`, recordType: "job", recordId: job.id };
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
