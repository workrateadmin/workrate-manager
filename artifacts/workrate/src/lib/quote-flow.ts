/** Pure helpers linking quotes, jobs and invoices by explicit ids only (never by contact details). */

export const ACCEPTED_PROPOSAL_STATUSES = ["accepted", "deposit_paid", "deposit_awaiting_payment"] as const;

export interface QuoteRef {
  id: number;
  enquiryId: number | null;
  status?: string | null;
  proposalStatus?: string | null;
}
export interface JobRef { id: number; enquiryId?: number | null; quoteId?: number | null }
export interface InvoiceRef { id: number; jobId?: number | null; status?: string; createdAt?: string }

/** A known Job (including a conflicting source on the same enquiry) blocks creation. */
export function canCreateJobFromQuote(
  quote: QuoteRef & { jobId?: number | null; depositAmount?: number | null; depositPaidAt?: string | null },
  jobs: JobRef[],
): boolean {
  if (quote.jobId != null || jobs.some(j => j.quoteId === quote.id ||
    (quote.enquiryId != null && j.enquiryId === quote.enquiryId))) return false;
  return isQuoteAccepted(quote) && (Number(quote.depositAmount ?? 0) <= 0 ||
    !!quote.depositPaidAt || quote.proposalStatus === "deposit_paid");
}

export function isQuoteAccepted(q: Pick<QuoteRef, "status" | "proposalStatus">): boolean {
  return q.status === "accepted" || (ACCEPTED_PROPOSAL_STATUSES as readonly string[]).includes(q.proposalStatus ?? "");
}

/** Editor route for a quote: enquiry quotes are keyed by enquiry id, manual quotes by quote id. */
export function quoteEditorHref(q: Pick<QuoteRef, "id" | "enquiryId">): string {
  return q.enquiryId ? `/quotes/${q.enquiryId}` : `/quotes/manual/${q.id}`;
}

/** Job explicitly linked to the quote: by quoteId, or by the quote's enquiry. */
export function jobForQuote<T extends JobRef>(q: QuoteRef, jobs: T[]): T | undefined {
  return jobs.find((j) => j.quoteId === q.id) ?? (q.enquiryId ? jobs.find((j) => j.enquiryId === q.enquiryId && j.quoteId == null) : undefined);
}

export function jobForEnquiry<T extends JobRef>(enquiryId: number, jobs: T[]): T | undefined {
  return jobs.find((j) => j.enquiryId === enquiryId);
}

/** Most recent non-draft-preferring invoice on a job (used for "View invoice"). */
export function primaryInvoiceForJob<T extends InvoiceRef>(jobId: number | undefined, invoices: T[]): T | undefined {
  if (!jobId) return undefined;
  const linked = invoices.filter((i) => Number(i.jobId) === jobId);
  return linked.find((i) => i.status !== "draft") ?? linked[0];
}

/** Where a job's "Create quote" goes. Enquiry jobs use the existing enquiry quote flow (no auto-generation). */
export function createQuoteHrefForJob(job: { id: number; enquiryId?: number | null }): string {
  return job.enquiryId ? `/enquiries/${job.enquiryId}` : `/quotes/new?jobId=${job.id}`;
}

export function createInvoiceHrefForJob(jobId: number): string {
  return `/invoices?new=1&jobId=${jobId}`;
}

/** Positive integer from a query-string value, else null. */
export function parseIdParam(value: string | null | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  return n > 0 ? n : null;
}

export interface JobPrefillSource {
  customerName: string;
  customerEmail?: string | null;
  customerPhone?: string | null;
  location?: string | null;
  projectType?: string | null;
  projectDescription?: string | null;
  notes?: string | null;
}

/** Fields copied from a job into a new manual quote draft. */
export function quoteDraftFromJob(job: JobPrefillSource) {
  return {
    customerName: job.customerName ?? "",
    customerEmail: job.customerEmail ?? "",
    customerPhone: job.customerPhone ?? "",
    location: job.location ?? "",
    projectType: job.projectType ?? "",
    projectDescription: job.projectDescription ?? "",
    notes: job.notes ?? "",
  };
}

/** Fields copied from a job into the invoice create dialog. */
export function invoiceFormFromJob(job: JobPrefillSource & { id: number }) {
  const details = [job.customerName, job.customerPhone, job.location].filter(Boolean).join("\n");
  return {
    customerDetails: details,
    customerEmail: job.customerEmail ?? "",
    projectDescription: job.projectDescription || job.projectType || "",
    jobId: String(job.id),
  };
}

/** Adds jobId to the initial manual-quote create payload only when present. */
export function withJobId<T extends object>(payload: T, jobId: number | null): T & { jobId?: number } {
  return jobId ? { ...payload, jobId } : payload;
}
