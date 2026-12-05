import { db, quotesTable, jobsTable, enquiriesTable, companiesTable } from "@workspace/db";
import { and, eq, isNull } from "drizzle-orm";
import { hydrateManualQuote, hasBrandingSnapshot } from "./manual-quote-storage";
import { companyBrandingSnapshot } from "./document-branding";

export class ConversionError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** A Job's source quote is the explicit provenance for its invoices. */
export async function convertQuoteToInvoice(quoteId: number, userId: string) {
  return db.transaction(async tx => {
    const [stored] = await tx.select().from(quotesTable)
      .where(and(eq(quotesTable.id, quoteId), eq(quotesTable.documentType, "quote")))
      .for("update").limit(1);
    if (!stored) throw new ConversionError(404, "Quote not found");
    let enquiry: typeof enquiriesTable.$inferSelect | undefined;
    if (stored.enquiryId != null) {
      [enquiry] = await tx.select().from(enquiriesTable)
        .where(and(eq(enquiriesTable.id, stored.enquiryId), eq(enquiriesTable.ownerUserId, userId)))
        .for("update").limit(1);
      if (!enquiry) throw new ConversionError(404, "Quote not found");
    } else if (stored.ownerUserId !== userId) throw new ConversionError(404, "Quote not found");
    if (!["accepted", "deposit_paid", "deposit_awaiting_payment"].includes(stored.proposalStatus)
      && stored.status !== "accepted") {
      throw new ConversionError(409, "Accept the quote before converting it to an invoice.");
    }
    const quote = hydrateManualQuote(stored);
    const linkedJobs = await tx.select().from(jobsTable).where(enquiry
      ? eq(jobsTable.enquiryId, enquiry.id)
      : and(eq(jobsTable.quoteId, quote.id), eq(jobsTable.ownerUserId, userId), isNull(jobsTable.enquiryId)))
      .for("update");
    if (linkedJobs.length > 1 || linkedJobs.some(job => job.ownerUserId !== userId)) {
      throw new ConversionError(409, "Linked payment records are ambiguous. Open the job to review its invoices.");
    }
    const [linkedJob] = linkedJobs;
    if (linkedJob?.quoteId != null && linkedJob.quoteId !== quote.id) {
      throw new ConversionError(409, "This job is linked to a different quote. Open the job to review its records.");
    }
    const job = linkedJob ?? (await tx.insert(jobsTable).values({
      enquiryId: enquiry?.id ?? null, ownerUserId: userId, quoteId: quote.id,
      customerName: enquiry?.customerName ?? quote.customerName ?? "Customer",
      customerEmail: enquiry?.customerEmail ?? quote.emailRecipient,
      customerPhone: enquiry?.customerPhone ?? quote.customerPhone,
      location: enquiry?.location ?? quote.location,
      projectType: enquiry?.projectType ?? quote.projectType,
      projectDescription: quote.projectDescription, notes: quote.notes,
      materialsAllowance: quote.materialsAllowance, labourAllowance: quote.labourAllowance,
      totalWithVat: quote.totalWithVat, status: "Survey Required",
    }).returning())[0];
    if (job.quoteId == null) await tx.update(jobsTable).set({ quoteId: quote.id }).where(eq(jobsTable.id, job.id));
    await tx.update(quotesTable).set({ jobId: job.id }).where(eq(quotesTable.id, quote.id));
    const existingInvoices = await tx.select().from(quotesTable).where(and(
      eq(quotesTable.jobId, job.id), eq(quotesTable.documentType, "invoice"),
    ));
    if (existingInvoices.length > 1 || existingInvoices.some(invoice => invoice.ownerUserId !== userId)) {
      throw new ConversionError(409, "Linked payment records are ambiguous. Open the job to review its invoices.");
    }
    const [existing] = existingInvoices;
    if (existing) return existing;
    const [company] = await tx.select().from(companiesTable).where(eq(companiesTable.ownerUserId, userId)).limit(1);
    // Preserve the exact historical snapshot if it has business identity.
    const snapshot = hasBrandingSnapshot(quote.brandingSnapshot)
      ? quote.brandingSnapshot
      : companyBrandingSnapshot(company as Record<string, unknown> | undefined, quote.termsAndConditions);
    const total = Number(quote.totalWithVat);
    const paidDeposit = Number(quote.depositPaidAmount ?? 0);
    if (!Number.isFinite(total) || !Number.isFinite(paidDeposit) || paidDeposit < 0 || paidDeposit > total) {
      throw new ConversionError(409, "Review the quote total and received deposit before conversion.");
    }
    const [invoice] = await tx.insert(quotesTable).values({
      documentType: "invoice", ownerUserId: userId, enquiryId: null, jobId: job.id,
      customerDetails: quote.customerDetails ?? [enquiry?.customerName, enquiry?.customerEmail, enquiry?.customerPhone].filter(Boolean).join("\n"),
      emailRecipient: quote.emailRecipient ?? enquiry?.customerEmail,
      projectDescription: quote.projectDescription, lineItems: quote.lineItems,
      materialsAllowance: quote.materialsAllowance, labourAllowance: quote.labourAllowance,
      estimatedTotal: quote.estimatedTotal, vatRate: quote.vatRate, vatAmount: quote.vatAmount,
      totalWithVat: quote.totalWithVat, notes: quote.notes, assumptions: quote.assumptions,
      brandingSnapshot: snapshot, invoiceDate: new Date().toISOString().slice(0, 10),
      depositType: quote.depositType, depositPercent: quote.depositPercent, depositFixed: quote.depositFixed,
      depositAmount: quote.depositAmount, depositPaidAmount: quote.depositPaidAmount,
      depositPaidAt: quote.depositPaidAt,
      remainingBalance: quote.remainingBalance ?? (Math.round((total - Number(quote.depositAmount ?? 0)) * 100) / 100).toFixed(2),
      status: "draft", proposalStatus: "draft",
    }).returning();
    return (await tx.update(quotesTable).set({
      invoiceNumber: `INV-${new Date().getFullYear()}-${String(invoice.id).padStart(4, "0")}`,
    }).where(eq(quotesTable.id, invoice.id)).returning())[0];
  });
}
