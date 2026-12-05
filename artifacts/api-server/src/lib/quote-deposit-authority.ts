import { db, enquiriesTable, jobsTable, quotesTable } from "@workspace/db";
import { and, eq, or } from "drizzle-orm";

export class QuoteDepositError extends Error {
  constructor(public status: number, message: string, public invoiceId?: number) {
    super(message);
  }
}

/**
 * Share conversion's quote-row lock: a receipt either precedes conversion and
 * is copied by it, or observes the Invoice and cannot create a second receipt.
 */
export async function recordQuoteDeposit(quoteId: number, userId: string, amount: number) {
  return db.transaction(async tx => {
    const [quote] = await tx.select().from(quotesTable).where(and(
      eq(quotesTable.id, quoteId), eq(quotesTable.documentType, "quote"),
    )).for("update");
    if (!quote) throw new QuoteDepositError(404, "Quote not found");
    if (quote.enquiryId != null) {
      const [enquiry] = await tx.select().from(enquiriesTable).where(and(
        eq(enquiriesTable.id, quote.enquiryId), eq(enquiriesTable.ownerUserId, userId),
      ));
      if (!enquiry) throw new QuoteDepositError(404, "Quote not found");
    } else if (quote.ownerUserId !== userId) throw new QuoteDepositError(404, "Quote not found");

    const jobs = await tx.select().from(jobsTable).where(or(
      eq(jobsTable.quoteId, quote.id),
      ...(quote.jobId == null ? [] : [eq(jobsTable.id, quote.jobId)]),
      ...(quote.enquiryId == null ? [] : [eq(jobsTable.enquiryId, quote.enquiryId)]),
    )).for("update");
    if (jobs.length > 1 || jobs.some(job =>
      job.ownerUserId !== userId || (job.quoteId != null && job.quoteId !== quote.id)
    ) || (quote.jobId != null && !jobs.some(job => job.id === quote.jobId))) {
      throw new QuoteDepositError(409, "Linked payment records are ambiguous. Open the job to review its invoices.");
    }
    if (jobs.length) {
      // Do not filter away conflicting ownership and accidentally allow a receipt.
      const invoices = await tx.select().from(quotesTable).where(and(
        eq(quotesTable.jobId, jobs[0].id), eq(quotesTable.documentType, "invoice"),
      ));
      if (invoices.length > 1 || invoices.some(invoice => invoice.ownerUserId !== userId)) {
        throw new QuoteDepositError(409, "Linked payment records are ambiguous. Open the job to review its invoices.");
      }
      if (invoices.length === 1) {
        throw new QuoteDepositError(409, "Record payments on the linked Invoice.", invoices[0].id);
      }
    }
    if (!["accepted", "deposit_awaiting_payment"].includes(quote.proposalStatus)) {
      throw new QuoteDepositError(400, "The proposal must be accepted before recording a deposit.");
    }
    if (quote.depositPaidAt) throw new QuoteDepositError(400, "The deposit has already been recorded.");
    const expected = Math.round(Number(quote.depositAmount ?? 0) * 100) / 100;
    const total = Number(quote.totalWithVat);
    if (!Number.isFinite(amount) || !Number.isFinite(expected) || !Number.isFinite(total) ||
      expected <= 0 || amount <= 0 || Math.abs(amount - expected) > 0.005 || amount > total) {
      throw new QuoteDepositError(400, "Deposit amount must match the agreed payment schedule.");
    }
    const [updated] = await tx.update(quotesTable).set({
      depositPaidAt: new Date(), depositPaidAmount: expected.toFixed(2),
      remainingBalance: Math.max(0, total - expected).toFixed(2),
      proposalStatus: "accepted", status: "accepted",
    }).where(eq(quotesTable.id, quote.id)).returning();
    return updated;
  });
}
