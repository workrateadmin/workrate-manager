/** Pure helpers for the Jobs workspace. Everything derives from recorded data only. */
import { outstandingAmount, type InvoiceLike } from "./dashboard-metrics";
import { createQuoteHrefForJob, quoteEditorHref } from "./quote-flow";

export interface WorkspaceJob {
  id: number;
  status: string;
  enquiryId?: number | null;
  quoteId?: number | null;
  customerName: string;
  location?: string | null;
  projectType?: string | null;
  projectDescription?: string | null;
  aiSummary?: string | null;
  siteSurveyDate?: string | null;
  installationStartDate?: string | null;
  installationEndDate?: string | null;
  installDate?: string | null;
  completedAt?: string | null;
}

export interface LinkedInvoice extends InvoiceLike {
  id: number;
  jobId?: number | null;
}

/* ── List filtering ─────────────────────────────────────────────────────── */
export type JobFilter = "all" | "active" | "completed";

export function filterJobs<T extends WorkspaceJob>(jobs: T[], filter: JobFilter, search: string): T[] {
  const q = search.trim().toLowerCase();
  return jobs.filter((j) => {
    if (filter === "active" && j.status === "Completed") return false;
    if (filter === "completed" && j.status !== "Completed") return false;
    if (!q) return true;
    return [j.customerName, j.location, j.projectType, j.projectDescription, `j-${j.id}`, String(j.id)]
      .some((v) => v && String(v).toLowerCase().includes(q));
  });
}

export function jobRef(id: number) {
  return `J-${String(id).padStart(4, "0")}`;
}

/* ── Linked invoices & payment ──────────────────────────────────────────── */
export function invoicesForJob<T extends LinkedInvoice>(invoices: T[], jobId: number): T[] {
  return invoices.filter((i) => Number(i.jobId) === jobId);
}

export interface PaymentSummary {
  invoiced: number;
  paid: number;
  outstanding: number;
  sentCount: number;
  draftCount: number;
  overdueCount: number;
}

/**
 * Totals across every linked invoice. Each invoice's own recorded deposit is
 * counted once; quote deposits are never added on top (they are copied onto invoices).
 */
export function paymentSummary(invoices: LinkedInvoice[], now = new Date()): PaymentSummary {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const s: PaymentSummary = { invoiced: 0, paid: 0, outstanding: 0, sentCount: 0, draftCount: 0, overdueCount: 0 };
  for (const i of invoices) {
    if (i.status === "draft") { s.draftCount += 1; continue; }
    const total = Number(i.totalWithVat) || 0;
    const owed = outstandingAmount(i);
    s.invoiced += total;
    s.outstanding += owed;
    s.paid += Math.max(0, total - owed);
    s.sentCount += 1;
    if (owed > 0 && i.dueDate) {
      const d = new Date(i.dueDate).getTime();
      if (!isNaN(d) && d < today) s.overdueCount += 1;
    }
  }
  return s;
}

/* ── Workflow stepper ───────────────────────────────────────────────────── */
export type StepState = "done" | "current" | "todo";
export interface WorkflowStep { key: "enquiry" | "quote" | "invoice" | "payment"; label: string; state: StepState; detail: string }

export function workflowSteps(
  job: WorkspaceJob,
  hasQuote: boolean,
  invoices: LinkedInvoice[],
): WorkflowStep[] {
  const pay = paymentSummary(invoices);
  const hasEnquiry = !!job.enquiryId;
  const invoiceDone = pay.sentCount > 0;
  const paidAll = invoiceDone && pay.outstanding <= 0;

  const steps: WorkflowStep[] = [
    { key: "enquiry", label: "Enquiry", state: hasEnquiry ? "done" : "todo", detail: hasEnquiry ? "Linked" : "Standalone job" },
    { key: "quote", label: "Quote", state: hasQuote ? "done" : "todo", detail: hasQuote ? "Linked" : "No quote" },
    {
      key: "invoice", label: "Invoice",
      state: invoiceDone ? "done" : pay.draftCount > 0 ? "current" : "todo",
      detail: invoiceDone ? `${pay.sentCount} sent` : pay.draftCount > 0 ? "Draft" : "Not created",
    },
    {
      key: "payment", label: "Payment",
      state: paidAll ? "done" : pay.paid > 0 ? "current" : "todo",
      detail: paidAll ? "Paid" : pay.paid > 0 ? "Part paid" : invoiceDone ? "Awaiting" : "—",
    },
  ];
  // Mark the first not-done step as current so the user sees where they are.
  // (Enquiry is optional, so standalone jobs start at Quote.)
  const firstOpen = steps.find((s) => s.key !== "enquiry" && s.state !== "done");
  if (firstOpen && firstOpen.state === "todo") firstOpen.state = "current";
  return steps;
}

/* ── Next useful action ─────────────────────────────────────────────────── */
export type NextAction =
  | { kind: "tab"; tab: string; label: string; hint: string }
  | { kind: "link"; href: string; label: string; hint: string }
  | { kind: "complete"; label: string; hint: string }
  | { kind: "none"; label: string; hint: string };

export function nextAction(job: WorkspaceJob, hasQuote: boolean, invoices: LinkedInvoice[]): NextAction {
  const pay = paymentSummary(invoices);
  const completed = job.status === "Completed" || !!job.completedAt;
  if (!hasQuote && !completed) {
    return job.enquiryId
      ? { kind: "link", href: createQuoteHrefForJob(job), label: "Build quote", hint: "Price the work from the enquiry." }
      : { kind: "link", href: createQuoteHrefForJob(job), label: "Create quote", hint: "No quote is linked to this job yet." };
  }
  if (!completed && !job.siteSurveyDate && !job.installationStartDate) {
    return { kind: "tab", tab: "schedule", label: "Schedule work", hint: "No survey or install dates yet." };
  }
  if (!completed) return { kind: "complete", label: "Complete job", hint: "Record actuals when the work is done." };
  if (pay.sentCount === 0) return { kind: "tab", tab: "invoice", label: "Send final invoice", hint: "Work is complete but not invoiced." };
  if (pay.outstanding > 0) {
    return { kind: "tab", tab: "invoice", label: pay.overdueCount > 0 ? "Chase overdue payment" : "Track payment", hint: "Payment is still outstanding." };
  }
  return { kind: "none", label: "All paid", hint: "Nothing left to do on this job." };
}

/* ── Project details (from persisted summaries only) ────────────────────── */
export interface ProjectDetails { summary: string; measurements: string; materials: string }

export function parseAiSummary(raw: string | null | undefined): ProjectDetails {
  const empty = { summary: "", measurements: "", materials: "" };
  if (!raw) return empty;
  try {
    const s = JSON.parse(raw);
    if (s && typeof s === "object") {
      return {
        summary: typeof s.summary === "string" ? s.summary : "",
        measurements: typeof s.measurements === "string" ? s.measurements : "",
        materials: typeof s.materials === "string" ? s.materials : "",
      };
    }
  } catch { /* plain text */ }
  return { ...empty, summary: raw };
}

/** Job summary wins; enquiry summary fills any missing fields. */
export function projectDetails(jobSummary?: string | null, enquirySummary?: string | null): ProjectDetails {
  const a = parseAiSummary(jobSummary);
  const b = parseAiSummary(enquirySummary);
  return {
    summary: a.summary || b.summary,
    measurements: a.measurements || b.measurements,
    materials: a.materials || b.materials,
  };
}

export function quoteHref(quote: { id: number; enquiryId: number | null } | null | undefined): string | null {
  if (!quote) return null;
  return quoteEditorHref(quote);
}

export { outstandingAmount as outstandingFor };
