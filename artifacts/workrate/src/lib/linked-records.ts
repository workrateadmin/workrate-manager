export type RecordKind = "enquiry" | "quote" | "job" | "invoice";
export interface RecordRef { kind: RecordKind; id: number }
export interface LinkedQuote {
  id: number; enquiryId: number | null; jobId?: number | null;
  projectType?: string | null; location?: string | null;
  status?: string | null; proposalStatus?: string | null;
  depositPaidAmount?: number | null; depositPaidAt?: string | null;
}
export interface LinkedJob { id: number; enquiryId?: number | null; quoteId?: number | null; status?: string; projectType?: string | null; location?: string | null }
export interface LinkedInvoice {
  id: number; jobId?: number | null; invoiceNumber?: string | null;
  status?: string; paidAt?: string | null; depositPaidAmount?: number | null;
}

/** Traverse only persisted IDs within an already tenant-authorized set.
 * A quote never acquires a sibling quote simply because they share a job.
 * A job/invoice can have several source documents; show every explicit match.
 */
export function linkedRecords(current: RecordRef, enquiryId: number | undefined, quotes: LinkedQuote[], jobs: LinkedJob[], invoices: LinkedInvoice[]) {
  let linkedQuotes: LinkedQuote[] = [];
  let linkedJobs: LinkedJob[] = [];
  let linkedInvoices: LinkedInvoice[] = [];
  let sourceEnquiry = enquiryId;
  if (current.kind === "enquiry") sourceEnquiry = current.id;
  if (current.kind === "quote") {
    linkedQuotes = quotes.filter(q => q.id === current.id);
    const q = linkedQuotes[0];
    sourceEnquiry = q?.enquiryId ?? undefined;
    linkedJobs = q ? jobs.filter(j => j.quoteId === q.id || j.id === q.jobId ||
      (q.enquiryId != null && j.enquiryId === q.enquiryId && j.quoteId == null)) : [];
  } else if (current.kind === "enquiry") {
    linkedQuotes = quotes.filter(q => q.enquiryId === sourceEnquiry);
    linkedJobs = jobs.filter(j => j.enquiryId === sourceEnquiry);
  } else {
    const invoice = current.kind === "invoice" ? invoices.find(i => i.id === current.id) : undefined;
    linkedJobs = jobs.filter(j => j.id === (current.kind === "job" ? current.id : invoice?.jobId));
    sourceEnquiry = linkedJobs[0]?.enquiryId ?? undefined;
    linkedQuotes = quotes.filter(q => linkedJobs.some(j =>
      j.quoteId === q.id || q.jobId === j.id ||
      (j.quoteId == null && j.enquiryId != null && q.enquiryId === j.enquiryId)));
  }
  linkedInvoices = invoices.filter(i => linkedJobs.some(j => j.id === i.jobId) ||
    (current.kind === "invoice" && i.id === current.id));
  return { enquiryId: sourceEnquiry, quotes: linkedQuotes, jobs: linkedJobs, invoices: linkedInvoices };
}

export function paymentState(invoices: LinkedInvoice[], quotes: LinkedQuote[] = []) {
  const quoteDeposit = quotes.some(q => Number(q.depositPaidAmount) > 0 || !!q.depositPaidAt);
  if (!invoices.length) return quoteDeposit ? "Part paid" : "Not recorded";
  if (invoices.every(i => i.status === "paid" || !!i.paidAt)) return "Paid";
  if (invoices.some(i => i.status === "paid" || !!i.paidAt || Number(i.depositPaidAmount) > 0)) return "Part paid";
  return "Not recorded";
}

/** No financial inference from customer details or payment amounts. */
export function quotePaymentAuthority(quote: LinkedQuote, jobs: LinkedJob[], invoices: LinkedInvoice[]) {
  const linked = linkedRecords({ kind: "quote", id: quote.id }, undefined, [quote], jobs, invoices);
  // Include conflicting explicit links so they fail closed rather than disappearing.
  const candidates = jobs.filter(j => j.id === quote.jobId || j.quoteId === quote.id ||
    (quote.enquiryId != null && j.enquiryId === quote.enquiryId));
  const ambiguous = candidates.length > 1 ||
    candidates.some(j => j.quoteId != null && j.quoteId !== quote.id) ||
    (quote.jobId != null && !candidates.some(j => j.id === quote.jobId)) ||
    linked.invoices.length > 1;
  return { ambiguous, invoice: !ambiguous && linked.invoices.length === 1 ? linked.invoices[0] : undefined };
}
