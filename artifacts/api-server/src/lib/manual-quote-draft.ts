import { CreateManualQuoteBody } from "@workspace/api-zod";
import { and, eq } from "drizzle-orm";
import { db, companiesTable, quotesTable, jobsTable } from "@workspace/db";
import { normalizeManualQuoteLineItems, calculateManualQuoteTotals } from "./manual-quote-financials";
import { companyBrandingSnapshot } from "./document-branding";
import { hasBrandingSnapshot, readManualQuoteDetails, storeManualQuoteDetails, type ManualQuoteDetails } from "./manual-quote-storage";

export type QuoteDraftTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export class JobQuoteLinkError extends Error {}

export function mergeManualQuoteBrandingSnapshot(
  existingSnapshot: string | null | undefined,
  companySnapshot: string | null | undefined,
  details: ManualQuoteDetails,
) {
  const existing = existingSnapshot ?? null;
  const base = hasBrandingSnapshot(existing) ? existing : companySnapshot ?? existing;
  return storeManualQuoteDetails(base, details);
}

/** One validated insert mapping for the editor and assistant. No production-only columns. */
export function manualQuoteDraftValues(input: unknown, ownerUserId: string): typeof quotesTable.$inferInsert {
  const body = CreateManualQuoteBody.parse(input);
  const customerName = body.customerName.trim();
  if (!customerName) throw new Error("Customer name is required.");
  if (body.depositType === "percentage" && body.depositPercent == null) throw new Error("Enter a deposit percentage.");
  if (body.depositType === "fixed" && body.depositFixed == null) throw new Error("Enter a fixed deposit amount.");
  const lines = normalizeManualQuoteLineItems(body.lineItems);
  const totals = calculateManualQuoteTotals(lines, body.vatRate);
  const email = body.customerEmail?.trim() || null;
  const phone = body.customerPhone?.trim() || null;
  return {
    ownerUserId, documentType: "quote", enquiryId: null, jobId: body.jobId ?? null,
    brandingSnapshot: storeManualQuoteDetails(null, {
      customerName, customerPhone: phone, projectType: body.projectType?.trim() || null,
      location: body.location?.trim() || null, termsAndConditions: body.termsAndConditions?.trim() || null,
    }),
    customerDetails: [customerName, email, phone].filter(Boolean).join("\n"), emailRecipient: email,
    projectDescription: body.projectDescription?.trim() || null, lineItems: JSON.stringify(lines),
    materialsAllowance: "0", labourAllowance: "0", estimatedTotal: String(totals.subtotal),
    vatRate: String(body.vatRate), vatAmount: String(totals.vatAmount), totalWithVat: String(totals.totalWithVat),
    notes: body.notes?.trim() || null, assumptions: body.assumptions?.trim() || null,
    status: "draft", proposalStatus: "draft", depositType: body.depositType,
    depositPercent: body.depositType === "percentage" && body.depositPercent != null ? String(body.depositPercent) : null,
    depositFixed: body.depositType === "fixed" && body.depositFixed != null ? String(body.depositFixed) : null,
  };
}

/** Shared low-level insert used by enquiry and standalone quote draft creation. */
export async function insertQuoteDraft(
  tx: QuoteDraftTransaction,
  values: typeof quotesTable.$inferInsert,
) {
  const [inserted] = await tx.insert(quotesTable).values(values).returning();
  if (!inserted) throw new Error("Quote was not returned after saving.");
  const [saved] = await tx.select().from(quotesTable)
    .where(eq(quotesTable.id, inserted.id)).limit(1);
  if (!saved) throw new Error("Quote could not be read after saving.");
  return saved;
}

/**
 * Canonical save path for standalone drafts. The regular editor and Assistant
 * both use the same validation, company snapshot, metadata and database insert.
 */
export async function createManualQuoteDraft(
  tx: QuoteDraftTransaction,
  ownerUserId: string,
  input: unknown,
) {
  const values = manualQuoteDraftValues(input, ownerUserId);
  if (values.jobId != null) {
    const [job] = await tx.select().from(jobsTable).where(and(
      eq(jobsTable.id, values.jobId), eq(jobsTable.ownerUserId, ownerUserId),
    )).for("update").limit(1);
    if (!job || job.enquiryId != null) throw new JobQuoteLinkError("Open the job's enquiry to create its quote.");
    if (job.quoteId != null) throw new JobQuoteLinkError("This job already has a quote. Open its linked quote instead.");
  }
  const [company] = await tx.select().from(companiesTable)
    .where(eq(companiesTable.ownerUserId, ownerUserId)).limit(1);
  const details = readManualQuoteDetails(values as Pick<typeof quotesTable.$inferSelect, "brandingSnapshot" | "customerDetails">);
  values.brandingSnapshot = mergeManualQuoteBrandingSnapshot(
    values.brandingSnapshot,
    companyBrandingSnapshot(company as Record<string, unknown> | undefined, details.termsAndConditions),
    details,
  );
  const quote = await insertQuoteDraft(tx, values);
  if (values.jobId != null) await tx.update(jobsTable).set({ quoteId: quote.id }).where(eq(jobsTable.id, values.jobId));
  return quote;
}
