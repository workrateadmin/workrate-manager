import { isQuoteAccepted, type QuoteRef } from "./quote-flow";
import { outstandingAmount, type InvoiceLike } from "./dashboard-metrics";

export function awaitingResponse(q: Pick<QuoteRef, "status" | "proposalStatus"> & { pipelineStatus?: string | null }) {
  if (isQuoteAccepted(q) || ["won", "lost"].includes(q.pipelineStatus ?? "") || q.proposalStatus === "declined") return false;
  return ["sent", "viewed"].includes(q.proposalStatus ?? "") || q.status === "sent" || q.pipelineStatus === "quote_sent";
}

export function matchesInvoiceAttention(i: InvoiceLike, filter: string, now = new Date()) {
  if (filter !== "outstanding" && filter !== "overdue") return filter === "all" || i.status === filter;
  if (i.status === "draft" || outstandingAmount(i) <= 0) return false;
  if (filter === "outstanding") return true;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return !!i.dueDate && new Date(i.dueDate).getTime() < today;
}
