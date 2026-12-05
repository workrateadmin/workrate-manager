import { db, enquiriesTable, jobsTable, quotesTable } from "@workspace/db";
import { and, eq, or } from "drizzle-orm";
import { hydrateManualQuote } from "./manual-quote-storage";

export class QuoteJobLinkError extends Error {
  constructor(message: string, public status = 409) { super(message); }
}

/** A single explicit, authorized relationship; never infer a customer match. */
export async function attachQuoteToJob(quoteId: number, userId: string, jobId?: number) {
  return db.transaction(async tx => {
    const [quote] = await tx.select().from(quotesTable)
      .where(and(eq(quotesTable.id, quoteId), eq(quotesTable.documentType, "quote")))
      .for("update");
    if (!quote) throw new QuoteJobLinkError("Quote not found.", 404);
    let enquiry: typeof enquiriesTable.$inferSelect | undefined;
    if (quote.enquiryId != null) {
      [enquiry] = await tx.select().from(enquiriesTable)
        .where(and(eq(enquiriesTable.id, quote.enquiryId), eq(enquiriesTable.ownerUserId, userId)))
        .for("update");
      if (!enquiry) throw new QuoteJobLinkError("Quote not found.", 404);
    } else if (quote.ownerUserId !== userId) throw new QuoteJobLinkError("Quote not found.", 404);

    async function authorized(job: typeof jobsTable.$inferSelect) {
      if (job.ownerUserId != null && job.ownerUserId !== userId) return false;
      if (job.enquiryId == null) return job.ownerUserId === userId;
      const [owner] = await tx.select({ id: enquiriesTable.id }).from(enquiriesTable)
        .where(and(eq(enquiriesTable.id, job.enquiryId), eq(enquiriesTable.ownerUserId, userId)));
      return !!owner;
    }
    const related = await tx.select().from(jobsTable).where(or(
      eq(jobsTable.quoteId, quote.id),
      ...(quote.jobId != null ? [eq(jobsTable.id, quote.jobId)] : []),
      ...(quote.enquiryId != null ? [eq(jobsTable.enquiryId, quote.enquiryId)] : []),
    ));
    if (related.length > 1 || (quote.jobId != null && !related.some(j => j.id === quote.jobId)))
      throw new QuoteJobLinkError("This quote has conflicting Job links. Review them before continuing.");
    let job = related[0];
    if (job && (!await authorized(job) || (job.quoteId != null && job.quoteId !== quote.id) ||
      (job.enquiryId != null && job.enquiryId !== quote.enquiryId)))
      throw new QuoteJobLinkError("This quote has conflicting Job links. Review them before continuing.");
    if (job && jobId != null && job.id !== jobId)
      throw new QuoteJobLinkError("This quote already belongs to another Job.");

    if (!job && jobId != null) {
      [job] = await tx.select().from(jobsTable).where(eq(jobsTable.id, jobId)).for("update");
      if (!job || !await authorized(job)) throw new QuoteJobLinkError("Job not found.", 404);
      // Never reassign another work lifecycle, including documents linked in reverse.
      const documents = await tx.select({ id: quotesTable.id }).from(quotesTable)
        .where(eq(quotesTable.jobId, job.id));
      if (job.quoteId != null || job.enquiryId != null || documents.length)
        throw new QuoteJobLinkError("Choose a Job without an existing enquiry, quote or invoice.");
    }
    if (!job) {
      const details = hydrateManualQuote(quote);
      const lines = (() => {
        try {
          const parsed = JSON.parse(quote.lineItems ?? "[]");
          return Array.isArray(parsed) ? parsed as { description?: string }[] : [];
        }
        catch { return []; }
      })();
      const notes = [
        `Quote reference: Q-${quote.id}`,
        quote.createdAt ? `Quote created: ${quote.createdAt.toISOString()}` : null,
        quote.acceptedAt ? `Quote accepted: ${quote.acceptedAt.toISOString()}` : null,
        quote.notes, quote.assumptions,
        ...lines.map(line => line?.description),
      ].filter(Boolean).join("\n\n");
      [job] = await tx.insert(jobsTable).values({
        ownerUserId: userId, enquiryId: quote.enquiryId, quoteId: quote.id,
        customerName: enquiry?.customerName ?? details.customerName ?? "Customer",
        customerEmail: enquiry?.customerEmail ?? quote.emailRecipient,
        customerPhone: enquiry?.customerPhone ?? details.customerPhone,
        location: enquiry?.location ?? details.location,
        projectType: enquiry?.projectType ?? details.projectType,
        projectDescription: quote.projectDescription ?? enquiry?.description,
        notes, aiSummary: enquiry?.aiSummary, attachmentUrls: enquiry?.attachmentUrls,
        materialsAllowance: quote.materialsAllowance, labourAllowance: quote.labourAllowance,
        totalWithVat: quote.totalWithVat, status: "Survey Required",
      }).returning();
    } else {
      [job] = await tx.update(jobsTable).set({ quoteId: quote.id, enquiryId: quote.enquiryId })
        .where(eq(jobsTable.id, job.id)).returning();
    }
    await tx.update(quotesTable).set({ jobId: job.id }).where(eq(quotesTable.id, quote.id));
    return {
      ...job, materialsAllowance: Number(job.materialsAllowance),
      labourAllowance: Number(job.labourAllowance), totalWithVat: Number(job.totalWithVat),
      finalAmountCharged: job.finalAmountCharged == null ? null : Number(job.finalAmountCharged),
      actualLabourHours: job.actualLabourHours == null ? null : Number(job.actualLabourHours),
      actualLabourCost: job.actualLabourCost == null ? null : Number(job.actualLabourCost),
      actualMaterialsCost: job.actualMaterialsCost == null ? null : Number(job.actualMaterialsCost),
      variationAmount: job.variationAmount == null ? null : Number(job.variationAmount),
    };
  });
}
