import { Link } from "wouter";
import {
  useListQuotes, getListQuotesQueryKey, useListJobs, getListJobsQueryKey,
  useListInvoices, getListInvoicesQueryKey,
} from "@workspace/api-client-react";
import { linkedRecords, paymentState, type RecordRef, type LinkedQuote } from "@/lib/linked-records";
import { quoteEditorHref } from "@/lib/quote-flow";
import { cn } from "@/lib/utils";
import { displayText, shortRecordTitle } from "@/lib/display-text";

/** Compact local navigation; unavailable collections are never shown as absent facts. */
export function LinkedRecordHeader({ current, customer, project, location, enquiryId, sourceQuote }: {
  current: RecordRef; customer?: string; project?: string; location?: string | null; enquiryId?: number; sourceQuote?: LinkedQuote;
}) {
  const quotes = useListQuotes({ query: { queryKey: getListQuotesQueryKey() } });
  const jobs = useListJobs({ query: { queryKey: getListJobsQueryKey() } });
  const invoices = useListInvoices({ query: { queryKey: getListInvoicesQueryKey() } });
  const knownQuotes = sourceQuote
    ? [...(quotes.data ?? []).filter(q => q.id !== sourceQuote.id), sourceQuote]
    : quotes.data ?? [];
  const graph = linkedRecords(current, enquiryId, knownQuotes, jobs.data ?? [], invoices.data ?? []);
  const job = graph.jobs.length === 1 ? graph.jobs[0] : undefined;
  const quote = graph.quotes.length === 1 ? graph.quotes[0] : undefined;
  const title = [displayText(customer), shortRecordTitle(displayText(project) || displayText(job?.projectType) || quote?.projectType)].filter(Boolean).join(" · ");
  const place = displayText(location) || displayText(job?.location) || displayText(quote?.location);
  const payment = paymentState(graph.invoices, graph.quotes);
  const queries = [quotes, jobs, invoices];
  const unavailable = queries.some(q => q.isError);
  const pending = queries.some(q => q.isLoading);
  const refs = [
    ...(graph.enquiryId ? [{ kind: "enquiry", id: graph.enquiryId, label: `Enquiry E-${graph.enquiryId}`, href: `/enquiries/${graph.enquiryId}` }] : []),
    ...graph.quotes.map(q => ({ kind: "quote", id: q.id, label: `Quote Q-${q.id}`, href: quoteEditorHref(q) })),
    ...graph.jobs.map(j => ({ kind: "job", id: j.id, label: `Job J-${j.id}`, href: `/jobs/${j.id}` })),
    ...graph.invoices.map(i => ({ kind: "invoice", id: i.id, label: `Invoice ${displayText(i.invoiceNumber, `INV-${i.id}`)}`, href: `/invoices/${i.id}` })),
  ];
  if (!refs.some(r => r.kind === current.kind && r.id === current.id)) {
    refs.push({ ...current, label: `${current.kind} #${current.id}`, href: "#" });
  }
  const stages = [
    { label: "Enquiry", exists: !!graph.enquiryId, done: !!graph.enquiryId },
    { label: "Quote", exists: !!graph.quotes.length, done: graph.quotes.length > 0 && graph.quotes.every(q => q.status === "accepted" || ["accepted", "deposit_paid", "deposit_awaiting_payment"].includes(q.proposalStatus ?? "")) },
    { label: "Job", exists: !!graph.jobs.length, done: graph.jobs.length > 0 && graph.jobs.every(j => j.status === "Completed") },
    { label: "Invoice", exists: !!graph.invoices.length, done: graph.invoices.length > 0 && graph.invoices.every(i => i.status === "sent" || i.status === "paid") },
    { label: "Payment", exists: payment === "Part paid", done: payment === "Paid" },
  ];
  return (
    <section className="w-full min-w-0 rounded-xl border bg-card p-3 sm:p-4 space-y-2 no-print" aria-label="Linked work records">
      {title && <p className="text-sm font-semibold break-words line-clamp-2 sm:line-clamp-1" title={title}>{title}</p>}
      {place && <p className="text-xs text-muted-foreground truncate">{place}</p>}
      <nav className="flex flex-wrap gap-2" aria-label="Related records">
        {refs.map(r => r.kind === current.kind && r.id === current.id
          ? <span key={`${r.kind}-${r.id}`} aria-current="page" className="min-h-11 inline-flex items-center rounded-md bg-primary/15 border border-primary/30 px-3 py-2 text-xs font-semibold capitalize">{r.label}</span>
          : <Link key={`${r.kind}-${r.id}`} href={r.href} className="min-h-11 inline-flex items-center rounded-md border px-3 py-2 text-xs font-semibold hover:bg-secondary">{r.label}</Link>)}
      </nav>
      {pending || unavailable ? <div className="text-xs text-muted-foreground" role="status">
        {unavailable ? <>Some linked records are unavailable. <button className="underline min-h-11" onClick={() => queries.forEach(q => { if (q.isError) void q.refetch(); })}>Retry links</button></> : "Loading linked records…"}
      </div> : <ol className="flex flex-wrap items-center gap-x-2 gap-y-2 text-xs" aria-label="Work lifecycle">
        {stages.map((s, index) => <li key={s.label} aria-current={s.label.toLowerCase() === current.kind ? "step" : undefined} className={cn("flex items-center gap-2", !s.exists && !s.done && "text-muted-foreground")}>
          {index > 0 && <span aria-hidden="true">→</span>}
          <span>{s.label}{s.label === "Payment" && payment === "Part paid" ? " (part paid)" : ""} <span aria-hidden="true">{s.done ? "✓" : s.exists ? "●" : "○"}</span>
            <span className="sr-only">: {s.done ? "complete" : s.exists ? "in progress" : "not recorded"}</span>
          </span>
        </li>)}
      </ol>}
    </section>
  );
}
