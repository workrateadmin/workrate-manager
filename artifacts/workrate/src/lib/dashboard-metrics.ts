/** Pure, testable aggregations for the dashboard. All values come from real records. */

export interface QuoteLike {
  status: string;
  pipelineStatus?: string | null;
  totalWithVat: number;
}
export interface InvoiceLike {
  status: string;
  totalWithVat: number;
  invoiceDate?: string | null;
  dueDate?: string | null;
  paidAt?: string | null;
  remainingBalance?: number | null;
  depositPaidAmount?: number | null;
}
export interface JobLike {
  status: string;
}

const CLOSED = new Set(["won", "lost"]);

export function isOpenQuote(q: QuoteLike): boolean {
  if (CLOSED.has(q.status)) return false;
  if (q.pipelineStatus && CLOSED.has(q.pipelineStatus)) return false;
  return true;
}

export type PipelineStage = "reviewing" | "survey_required" | "quote_sent";
export const PIPELINE_STAGE_LABELS: Record<PipelineStage, string> = {
  reviewing: "Reviewing",
  survey_required: "Survey needed",
  quote_sent: "Quote sent",
};

export interface PipelineSummary {
  total: number;
  count: number;
  stages: { stage: PipelineStage; value: number; count: number }[];
}

export function pipelineSummary(quotes: QuoteLike[]): PipelineSummary {
  const stages: Record<PipelineStage, { value: number; count: number }> = {
    reviewing: { value: 0, count: 0 },
    survey_required: { value: 0, count: 0 },
    quote_sent: { value: 0, count: 0 },
  };
  let total = 0;
  let count = 0;
  for (const q of quotes) {
    if (!isOpenQuote(q)) continue;
    const v = Number(q.totalWithVat) || 0;
    total += v;
    count += 1;
    const s = (q.pipelineStatus ?? "reviewing") as PipelineStage;
    const bucket = stages[s] ?? stages.reviewing;
    bucket.value += v;
    bucket.count += 1;
  }
  return {
    total,
    count,
    stages: (Object.keys(stages) as PipelineStage[]).map((stage) => ({ stage, ...stages[stage] })),
  };
}

export function activeJobs(jobs: JobLike[]) {
  const active = jobs.filter((j) => j.status !== "Completed");
  return { active: active.length, inProgress: active.filter((j) => j.status === "In Progress").length };
}

function sameMonth(iso: string | null | undefined, now: Date): boolean {
  if (!iso) return false;
  const d = new Date(iso);
  return !isNaN(d.getTime()) && d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
}

/** Sum of non-draft invoices dated in the current calendar month. */
export function invoicedThisMonth(invoices: InvoiceLike[], now = new Date()) {
  const list = invoices.filter((i) => i.status !== "draft" && sameMonth(i.invoiceDate, now));
  return { total: list.reduce((s, i) => s + (Number(i.totalWithVat) || 0), 0), count: list.length };
}

export function outstandingAmount(i: InvoiceLike): number {
  if (i.status === "paid" || i.paidAt) return 0;
  // remainingBalance is the agreed post-deposit schedule, not cash received.
  return Math.max(0, (Number(i.totalWithVat) || 0) - (i.depositPaidAmount ?? 0));
}

/** Money owed on sent, unpaid invoices; overdue = due date before today. */
export function paymentsDue(invoices: InvoiceLike[], now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  let total = 0;
  let count = 0;
  let overdue = 0;
  for (const i of invoices) {
    if (i.status === "draft") continue;
    const owed = outstandingAmount(i);
    if (owed <= 0) continue;
    total += owed;
    count += 1;
    if (i.dueDate) {
      const d = new Date(i.dueDate).getTime();
      if (!isNaN(d) && d < today) overdue += 1;
    }
  }
  return { total, count, overdue };
}

export function greetingFor(date: Date): string {
  const h = date.getHours();
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}
