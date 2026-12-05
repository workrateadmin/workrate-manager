import type { ReactNode } from "react";
import { Link } from "wouter";
import {
  ArrowLeft, Check, MapPin, User, Mail, Phone, FileText, Ruler, Layers, ChevronRight,
  CheckCircle2, ExternalLink, Plus, Sparkles, CalendarDays, type LucideIcon,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { JobStatusBadge } from "@/components/job-status";
import { QuoteFlowActions } from "@/components/quote-flow-actions";
import { openAssistant } from "@/lib/assistant-events";
import { createQuoteHrefForJob, createInvoiceHrefForJob, quoteEditorHref } from "@/lib/quote-flow";
import {
  jobRef, workflowSteps, nextAction, paymentSummary, projectDetails, outstandingFor,
  type LinkedInvoice, type WorkspaceJob,
} from "@/lib/job-workspace";

export const JOB_TABS = [
  { value: "overview", label: "Overview" },
  { value: "quote", label: "Quote" },
  { value: "invoice", label: "Invoice" },
  { value: "files", label: "Files" },
  { value: "notes", label: "Notes" },
  { value: "activity", label: "Activity" },
  { value: "costs", label: "Costs" },
  { value: "schedule", label: "Schedule" },
] as const;

export function EmptyTab({ icon: Icon, title, body, action }: { icon: LucideIcon; title: string; body: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center text-center py-12 px-6 rounded-2xl border border-dashed bg-card">
      <div className="w-11 h-11 rounded-full bg-secondary flex items-center justify-center mb-3">
        <Icon className="w-5 h-5 text-muted-foreground" />
      </div>
      <p className="text-sm font-bold text-foreground">{title}</p>
      <p className="text-sm text-muted-foreground mt-1 max-w-sm">{body}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/* ── Header with workflow stepper and next action ───────────────────────── */
export function JobWorkspaceHeader({
  job, status, embedded, hasQuote, quoteLink, invoices, onTab, onComplete, canComplete,
}: {
  job: WorkspaceJob & { totalWithVat?: number };
  status: string;
  embedded: boolean;
  hasQuote: boolean;
  quoteLink: string | null;
  invoices: LinkedInvoice[];
  onTab: (tab: string) => void;
  onComplete: () => void;
  canComplete: boolean;
}) {
  const steps = workflowSteps(job, hasQuote, invoices);
  const action = nextAction(job, hasQuote, invoices);
  const title = job.projectType || job.customerName;
  const targetDate = job.installationEndDate || job.installationStartDate || job.installDate;

  const stepTarget = (key: string): { href?: string; tab?: string } => {
    if (key === "enquiry" && job.enquiryId) return { href: `/enquiries/${job.enquiryId}` };
    if (key === "quote" && quoteLink) return { href: quoteLink };
    if (key === "quote") return { tab: "quote" };
    if (key === "invoice" || key === "payment") return { tab: "invoice" };
    return {};
  };

  return (
    <section className="min-w-0 rounded-2xl border bg-card p-4 sm:p-5 md:p-6 space-y-5" data-testid="job-header">
      <Link href="/jobs" className={cn("inline-flex items-center gap-1.5 text-sm font-semibold text-muted-foreground hover:text-foreground", embedded && "md:hidden")} data-testid="link-back-jobs">
        <ArrowLeft className="w-4 h-4" /> Jobs
      </Link>

      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div className="min-w-0">
          <span className="inline-block text-xs font-bold text-muted-foreground border rounded-md px-2 py-0.5 mb-2">{jobRef(job.id)}</span>
          <h1 className="text-2xl md:text-3xl font-extrabold tracking-tight text-foreground break-words" data-testid="text-job-title">{title}</h1>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-1.5 text-sm text-muted-foreground">
            {job.projectType && <span className="flex min-w-0 items-center gap-1.5"><User className="w-4 h-4 shrink-0" aria-hidden="true" /> <span className="break-words">{job.customerName}</span></span>}
            {job.location && <span className="flex min-w-0 items-center gap-1.5"><MapPin className="w-4 h-4 shrink-0" aria-hidden="true" /> <span className="break-words">{job.location}</span></span>}
            {targetDate && <span className="flex items-center gap-1.5"><CalendarDays className="w-4 h-4" aria-hidden="true" /> Target: {formatDate(targetDate)}</span>}
            {job.totalWithVat != null && job.totalWithVat > 0 && <span className="font-semibold text-foreground">{formatCurrency(job.totalWithVat)}</span>}
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <JobStatusBadge status={status} />
          {/* Assistant derives job context from the current /jobs/:id route. */}
          <Button variant="outline" size="sm" className="gap-1.5" onClick={() => openAssistant()} aria-label="Ask WorkRate about this job" data-testid="button-job-ask">
            <Sparkles className="w-4 h-4" /> Ask
          </Button>
        </div>
      </div>

      {/* Enquiry → Quote → Invoice → Payment */}
      <ol className="grid grid-cols-4 gap-1" aria-label="Job progress">
        {steps.map((s, i) => {
          const target = stepTarget(s.key);
          const inner = (
            <>
              <div className="flex items-center w-full">
                <div className={cn("h-0.5 flex-1", i === 0 ? "bg-transparent" : steps[i - 1].state === "done" ? "bg-primary" : "bg-border")} />
                <span className={cn(
                  "w-7 h-7 rounded-full flex items-center justify-center shrink-0 border-2",
                  s.state === "done" && "bg-primary border-primary text-primary-foreground",
                  s.state === "current" && "border-primary bg-card",
                  s.state === "todo" && "border-border bg-card",
                )}>
                  {s.state === "done" ? <Check className="w-4 h-4" /> : s.state === "current" ? <span className="w-2.5 h-2.5 rounded-full bg-primary" /> : null}
                </span>
                <div className={cn("h-0.5 flex-1", i === steps.length - 1 ? "bg-transparent" : s.state === "done" ? "bg-primary" : "bg-border")} />
              </div>
              <span className="text-xs sm:text-sm font-bold text-foreground mt-1.5">{s.label}<span className="sr-only">{s.state === "done" ? " (complete)" : s.state === "current" ? " (current step)" : " (to do)"}</span></span>
              <span className="text-[11px] sm:text-xs text-muted-foreground truncate max-w-full">{s.detail}</span>
            </>
          );
          const cls = "flex min-h-11 min-w-0 flex-col items-center text-center rounded-lg py-1 hover:bg-secondary/60 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
          return (
            <li key={s.key} className="min-w-0" aria-current={s.state === "current" ? "step" : undefined}>
              {target.href ? (
                <Link href={target.href} className={cls} data-testid={`step-${s.key}`}>{inner}</Link>
              ) : (
                <button type="button" onClick={() => target.tab && onTab(target.tab)} className={cn(cls, "w-full")} data-testid={`step-${s.key}`}>{inner}</button>
              )}
            </li>
          );
        })}
      </ol>

      {/* Next useful action */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl bg-secondary/60 px-4 py-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-muted-foreground">Next step</p>
          <p className="text-sm font-semibold text-foreground">{action.hint}</p>
        </div>
        {action.kind === "link" && (
          <Button asChild className="shrink-0 gap-1.5"><Link href={action.href} data-testid="button-next-action">{action.label} <ChevronRight className="w-4 h-4" /></Link></Button>
        )}
        {action.kind === "tab" && (
          <Button className="shrink-0 gap-1.5" onClick={() => onTab(action.tab)} data-testid="button-next-action">{action.label} <ChevronRight className="w-4 h-4" /></Button>
        )}
        {action.kind === "complete" && canComplete && (
          <Button className="shrink-0 gap-1.5" onClick={onComplete} data-testid="button-next-action"><CheckCircle2 className="w-4 h-4" /> {action.label}</Button>
        )}
        {action.kind === "none" && (
          <span className="flex items-center gap-1.5 text-sm font-bold text-green-700 shrink-0"><CheckCircle2 className="w-4 h-4" /> {action.label}</span>
        )}
      </div>
    </section>
  );
}

function Row({ icon: Icon, label, value }: { icon: LucideIcon; label: string; value?: ReactNode }) {
  if (!value) return null;
  return (
    <div className="flex items-start gap-3">
      <Icon className="w-4 h-4 text-muted-foreground mt-0.5 shrink-0" />
      <div className="min-w-0">
        <p className="text-xs text-muted-foreground">{label}</p>
        <div className="text-sm font-semibold text-foreground break-words whitespace-pre-line">{value}</div>
      </div>
    </div>
  );
}

/* ── Customer + project details (persisted data only) ───────────────────── */
export function ProjectDetailsCard({ job, quote, enquiry }: {
  job: WorkspaceJob & { customerEmail?: string | null; customerPhone?: string | null };
  quote?: { projectDescription?: string | null; assumptions?: string | null } | null;
  enquiry?: { aiSummary?: string | null; description?: string | null } | null;
}) {
  const details = projectDetails(job.aiSummary, enquiry?.aiSummary);
  const description = quote?.projectDescription || job.projectDescription || enquiry?.description || "";
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
      <Card className="rounded-2xl">
        <CardContent className="p-5 space-y-4">
          <h2 className="text-base font-bold text-foreground">Customer</h2>
          <Row icon={User} label="Name" value={job.customerName} />
          <Row icon={Phone} label="Phone" value={job.customerPhone && <a className="hover:underline" href={`tel:${job.customerPhone}`}>{job.customerPhone}</a>} />
          <Row icon={Mail} label="Email" value={job.customerEmail && <a className="hover:underline" href={`mailto:${job.customerEmail}`}>{job.customerEmail}</a>} />
          <Row icon={MapPin} label="Site" value={job.location} />
          {!job.customerPhone && !job.customerEmail && !job.location && (
            <p className="text-sm text-muted-foreground">No contact details recorded.</p>
          )}
        </CardContent>
      </Card>
      <Card className="rounded-2xl">
        <CardContent className="p-5 space-y-4">
          <h2 className="text-base font-bold text-foreground">Job details</h2>
          <Row icon={FileText} label="Project" value={job.projectType} />
          <Row icon={FileText} label="Description" value={description || details.summary} />
          <Row icon={Ruler} label="Measurements" value={details.measurements} />
          <Row icon={Layers} label="Specification" value={details.materials} />
          {!job.projectType && !description && !details.summary && !details.measurements && !details.materials && (
            <p className="text-sm text-muted-foreground">No project details recorded yet.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/* ── Linked quote ───────────────────────────────────────────────────────── */
type QuoteView = {
  id: number; enquiryId: number | null; status: string; proposalStatus?: string;
  totalWithVat: number; estimatedTotal?: number; vatAmount?: number;
  lineItems?: { description: string; quantity: number; unit?: string | null; lineTotal: number }[] | null;
  depositAmount?: number | null; depositPaidAmount?: number | null; depositPaidAt?: string | null;
  acceptedAt?: string | null; acceptedByName?: string | null; createdAt?: string;
};

export function LinkedQuoteCard({ quote, jobId, enquiryId }: { quote?: QuoteView | null; jobId: number; enquiryId: number | null }) {
  if (!quote) {
    return (
      <EmptyTab
        icon={FileText}
        title="No quote linked"
        body={enquiryId ? "Build the quote from the original enquiry." : "Create a quote for this customer."}
        action={
          <Button asChild variant="outline" className="gap-1.5">
            <Link href={createQuoteHrefForJob({ id: jobId, enquiryId })} data-testid="link-create-quote"><Plus className="w-4 h-4" /> {enquiryId ? "Open enquiry" : "Create quote"}</Link>
          </Button>
        }
      />
    );
  }
  const href = quoteEditorHref(quote);
  const items = Array.isArray(quote.lineItems) ? quote.lineItems : [];
  return (
    <Card className="rounded-2xl">
      <CardContent className="p-5 space-y-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold text-muted-foreground">Quote #{quote.id}</p>
            <p className="text-2xl font-extrabold tracking-tight text-foreground">{formatCurrency(quote.totalWithVat)}</p>
            <p className="text-xs text-muted-foreground mt-0.5 capitalize">
              {quote.status.replace(/_/g, " ")}{quote.proposalStatus ? ` · proposal ${quote.proposalStatus.replace(/_/g, " ")}` : ""}
            </p>
          </div>
          <Button asChild variant="outline" size="sm" className="gap-1.5 shrink-0">
            <Link href={href} data-testid="link-open-quote">Open quote <ExternalLink className="w-3.5 h-3.5" /></Link>
          </Button>
        </div>

        {items.length > 0 && (
          <ul className="divide-y border rounded-xl">
            {items.map((li, i) => (
              <li key={i} className="flex items-start justify-between gap-3 px-4 py-2.5 text-sm">
                <span className="min-w-0 break-words text-foreground">{li.description} <span className="text-muted-foreground">× {li.quantity}{li.unit ? ` ${li.unit}` : ""}</span></span>
                <span className="font-semibold shrink-0">{formatCurrency(li.lineTotal)}</span>
              </li>
            ))}
          </ul>
        )}

        <dl className="grid grid-cols-2 gap-3 text-sm">
          {quote.depositAmount != null && quote.depositAmount > 0 && (
            <div><dt className="text-xs text-muted-foreground">Deposit requested</dt><dd className="font-semibold">{formatCurrency(quote.depositAmount)}</dd></div>
          )}
          {quote.depositPaidAt && (
            <div><dt className="text-xs text-muted-foreground">Deposit recorded</dt><dd className="font-semibold">{formatCurrency(quote.depositPaidAmount ?? 0)} on {formatDate(quote.depositPaidAt)}</dd></div>
          )}
          {quote.acceptedAt && (
            <div><dt className="text-xs text-muted-foreground">Accepted</dt><dd className="font-semibold">{formatDate(quote.acceptedAt)}{quote.acceptedByName ? ` by ${quote.acceptedByName}` : ""}</dd></div>
          )}
        </dl>
        <div className="pt-4 border-t">
          <QuoteFlowActions quote={quote} showJob={false} />
        </div>
      </CardContent>
    </Card>
  );
}

/* ── Linked invoices + honest payment summary ───────────────────────────── */
export function LinkedInvoicesCard({ invoices, loading, jobId }: {
  jobId: number;
  invoices: (LinkedInvoice & { invoiceNumber?: string | null; createdAt?: string })[];
  loading: boolean;
}) {
  if (loading) return <Skeleton className="h-48 rounded-2xl" />;
  if (invoices.length === 0) {
    return (
      <EmptyTab
        icon={FileText}
        title="No invoices yet"
        body="Invoices linked to this job will appear here with their payment status."
        action={<Button asChild variant="outline" className="gap-1.5"><Link href={createInvoiceHrefForJob(jobId)} data-testid="link-new-invoice"><Plus className="w-4 h-4" /> New invoice</Link></Button>}
      />
    );
  }
  const s = paymentSummary(invoices);
  const pct = s.invoiced > 0 ? Math.round((s.paid / s.invoiced) * 100) : 0;
  return (
    <Card className="rounded-2xl">
      <CardContent className="p-5 space-y-5">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div><p className="text-xs text-muted-foreground">Invoiced</p><p className="text-lg font-extrabold">{formatCurrency(s.invoiced)}</p></div>
          <div><p className="text-xs text-muted-foreground">Paid</p><p className="text-lg font-extrabold text-green-700">{formatCurrency(s.paid)}</p></div>
          <div><p className="text-xs text-muted-foreground">Outstanding</p><p className={cn("text-lg font-extrabold", s.overdueCount > 0 ? "text-destructive" : "text-foreground")}>{formatCurrency(s.outstanding)}</p></div>
        </div>
        {s.invoiced > 0 && (
          <div className="h-2 rounded-full bg-secondary overflow-hidden" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Paid">
            <div className="h-full bg-primary origin-left transition-transform duration-500 motion-reduce:transition-none" style={{ transform: `scaleX(${pct / 100})` }} />
          </div>
        )}
        <ul className="divide-y border rounded-xl">
          {invoices.map((inv) => {
            const owed = outstandingFor(inv);
            return (
              <li key={inv.id}>
                <Link href={`/invoices/${inv.id}`} className="flex min-h-11 items-center justify-between gap-3 px-4 py-3 hover:bg-secondary/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" data-testid={`row-invoice-${inv.id}`}>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-foreground truncate">{inv.invoiceNumber || `Invoice #${inv.id}`}</p>
                    <p className="text-xs text-muted-foreground">
                      {inv.invoiceDate ? formatDate(inv.invoiceDate) : "Undated"}{inv.dueDate ? ` · due ${formatDate(inv.dueDate)}` : ""}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-sm font-bold">{formatCurrency(inv.totalWithVat)}</p>
                    <p className={cn("text-xs font-semibold capitalize", inv.status === "paid" ? "text-green-700" : inv.status === "draft" ? "text-muted-foreground" : "text-amber-700")}>
                      {inv.status === "sent" && owed > 0 ? `${formatCurrency(owed)} due` : inv.status}
                    </p>
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
        {s.draftCount > 0 && <p className="text-xs text-muted-foreground">Draft invoices aren't counted until they're sent.</p>}
      </CardContent>
    </Card>
  );
}
