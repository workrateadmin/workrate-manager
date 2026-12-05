import {
  useGetEnquiry, useUpdateEnquiry, useGenerateEnquirySummary,
  useListEnquiryMessages, useGenerateQuote, useGetQuote,
  useListEnquiryAttachments, useUploadEnquiryAttachment, useDeleteEnquiryAttachment,
  useConvertEnquiryToJob, useDeleteEnquiry, useMarkDepositPaid,
  useListEnquiryAiCalls, getGetQuoteQueryKey, getListEnquiryAttachmentsQueryKey,
  useListJobs, getListJobsQueryKey, getGetEnquiryQueryKey, useCreateJob, getListQuotesQueryKey,
} from "@workspace/api-client-react";
import { EnquiryTimeline } from "@/components/activity-timeline";
import { LinkedRecordHeader } from "@/components/linked-record-header";
import { displayText } from "@/lib/display-text";
import { useQuotePaymentAuthority, invoiceFromDepositConflict } from "@/hooks/use-quote-payment-authority";
import { Link, useLocation, useSearch } from "wouter";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { StatusBadge } from "@/pages/dashboard";
import { QuoteFlowActions } from "@/components/quote-flow-actions";
import { jobForEnquiry } from "@/lib/quote-flow";
import { nextStep, quoteStateFrom, requirementLines, statusLabel } from "@/lib/enquiry-inbox";
import { useToast } from "@/hooks/use-toast";
import {
  ArrowLeft, MapPin, Phone, Mail, Sparkles, Plus, Clock,
  PoundSterling, ImageIcon, X, FileText, AlertCircle, RotateCw,
  Upload, Trash2, ExternalLink, Paperclip, Briefcase, CheckCircle2, Copy, PhoneCall, MessageSquare,
} from "lucide-react";
import { SummaryCard, SummaryCardSkeleton } from "@/components/summary-card";
import { useQueryClient, useQuery } from "@tanstack/react-query";
import { formatDate, formatCurrency } from "@/lib/utils";
import { useState, useRef, useCallback, useEffect } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel,
  AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

function useMediaQuery(query: string) {
  const [matches, setMatches] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const mql = window.matchMedia(query);
    const onChange = () => setMatches(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

function SectionTitle({ icon: Icon, children, right }: { icon: any; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between mb-3">
      <h3 className="text-xs font-bold text-muted-foreground uppercase tracking-widest flex items-center gap-2">
        <Icon className="w-4 h-4" /> {children}
      </h3>
      {right}
    </div>
  );
}

function ErrorRetry({ message, onRetry, testId }: { message: string; onRetry: () => void; testId?: string }) {
  return (
    <div data-testid={testId} className="flex items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3">
      <span className="flex items-center gap-2 text-sm font-semibold text-destructive">
        <AlertCircle className="w-4 h-4 shrink-0" /> {message}
      </span>
      <Button size="sm" variant="outline" onClick={onRetry} className="font-bold rounded-lg shrink-0">
        <RotateCw className="w-3.5 h-3.5 mr-1.5" /> Retry
      </Button>
    </div>
  );
}

export function EnquiryDetailSkeleton() {
  return (
    <div className="space-y-4 p-1">
      <Skeleton className="h-8 w-56 rounded-lg" />
      <Skeleton className="h-4 w-40 rounded" />
      <Skeleton className="h-28 w-full rounded-2xl" />
      <Skeleton className="h-48 w-full rounded-2xl" />
    </div>
  );
}

export function EnquiryDetailPanel({ id, showBack = false }: { id: number; showBack?: boolean }) {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  const [tab, setTab] = useState("details");
  const [statusVal, setStatusVal] = useState<string | undefined>();

  useEffect(() => { setStatusVal(undefined); setTab("details"); }, [id]);

  const enquiryQ = useGetEnquiry(id, { query: { queryKey: getGetEnquiryQueryKey(id), enabled: id > 0 } });
  const enquiry = enquiryQ.data;
  const quoteQ = useGetQuote(id, { query: { retry: false, queryKey: getGetQuoteQueryKey(id) } });
  const quote = quoteQ.data;
  const payment = useQuotePaymentAuthority(quote);
  const jobsQ = useListJobs({ query: { queryKey: getListJobsQueryKey() } });
  const existingJob = jobForEnquiry(id, jobsQ.data ?? []);

  const updateStatus = useUpdateEnquiry({
    mutation: {
      onSuccess: () => {
        toast({ title: "Status updated" });
        setStatusVal(undefined);
        queryClient.invalidateQueries({ queryKey: ["/api/enquiries"] });
        queryClient.invalidateQueries({ queryKey: [`/api/enquiries/${id}`] });
      },
      onError: () => toast({ title: "Failed to update status", variant: "destructive" }),
    },
  });

  const generateSummary = useGenerateEnquirySummary({
    mutation: {
      onSuccess: () => {
        toast({ title: "AI Summary generated" });
        queryClient.invalidateQueries({ queryKey: [`/api/enquiries/${id}`] });
      },
      onError: () => toast({ title: "Failed to generate summary", variant: "destructive" }),
    },
  });

  const generateDraftQuote = useGenerateQuote({
    mutation: {
      onSuccess: () => {
        toast({ title: "Draft Quote generated" });
        queryClient.invalidateQueries({ queryKey: getGetQuoteQueryKey(id) });
        queryClient.invalidateQueries({ queryKey: getListQuotesQueryKey() });
        setLocation(`/quotes/${id}`);
      },
      onError: () => toast({ title: "Failed to generate quote", variant: "destructive" }),
    },
  });

  const [depositDialogOpen, setDepositDialogOpen] = useState(false);
  const [depositAmount, setDepositAmount] = useState("");
  const basePath = (import.meta.env.BASE_URL ?? "").replace(/\/$/, "");

  const markDepositPaid = useMarkDepositPaid({
    mutation: {
      onSuccess: (data) => {
        toast({ title: "Deposit marked as paid. Job is ready to schedule." });
        queryClient.setQueryData(getGetQuoteQueryKey(id), data);
        queryClient.invalidateQueries({ queryKey: ["/api/jobs"] });
        setDepositDialogOpen(false);
        setDepositAmount("");
      },
      onError: (error) => {
        const invoiceId = invoiceFromDepositConflict(error);
        if (invoiceId) { setDepositDialogOpen(false); setLocation(`/invoices/${invoiceId}`); return; }
        toast({ title: "Could not record deposit", description: "Review the linked job invoices and the agreed deposit before retrying.", variant: "destructive" });
      },
    },
  });

  const convertToJob = useConvertEnquiryToJob({
    mutation: {
      onSuccess: (job) => {
        toast({ title: "Job created successfully" });
        queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
        setLocation(`/jobs/${job.id}`);
      },
      onError: (err: any) => {
        const msg = err?.data?.error ?? err?.response?.data?.error ?? "Failed to create job";
        if (err?.status === 409 || err?.response?.status === 409) {
          toast({ title: "Job already exists for this enquiry" });
          queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
        } else {
          toast({ title: msg, variant: "destructive" });
        }
      },
    },
  });

  // Unpriced work uses the existing explicit-enquiry Job endpoint.
  // Priced work retains its deposit-aware conversion above.
  const createUnpricedJob = useCreateJob({
    mutation: {
      onSuccess: job => {
        queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
        setLocation(`/jobs/${job.id}`);
      },
      onError: () => toast({ title: "Could not create job", variant: "destructive" }),
    },
  });

  const deleteEnquiry = useDeleteEnquiry({
    mutation: {
      onSuccess: () => {
        toast({ title: "Enquiry deleted" });
        queryClient.invalidateQueries({ queryKey: ["/api/enquiries"] });
        queryClient.invalidateQueries({ queryKey: ["/api/dashboard"] });
        setLocation("/enquiries");
      },
      onError: () => toast({ title: "Failed to delete enquiry", variant: "destructive" }),
    },
  });

  if (enquiryQ.isLoading) return <EnquiryDetailSkeleton />;
  if (enquiryQ.isError || !enquiry) {
    const notFound = (enquiryQ.error as any)?.status === 404;
    return (
      <div className="space-y-4">
        {showBack && <BackLink />}
        {notFound ? (
          <div className="text-center py-16 rounded-2xl border border-dashed border-border/60 bg-secondary/30" data-testid="text-enquiry-not-found">
            <p className="text-lg font-bold">Enquiry not found</p>
            <p className="text-sm text-muted-foreground mt-1">It may have been deleted.</p>
          </div>
        ) : (
          <ErrorRetry testId="error-enquiry" message="Couldn't load this enquiry." onRetry={() => enquiryQ.refetch()} />
        )}
      </div>
    );
  }

  const q = quote as any;
  const canConvert = !!q && (
    (q.status === "accepted" && (Number(q.depositAmount ?? 0) <= 0 || Boolean(q.depositPaidAt))) ||
    q.proposalStatus === "deposit_paid"
  );
  const step = nextStep({
    quote: quoteStateFrom({ isLoading: quoteQ.isLoading, data: quote, error: quoteQ.error }),
    jobs: jobsQ.isLoading ? "loading" : jobsQ.isError ? "error" : "ok",
    existingJobId: existingJob?.id,
    canConvert,
  });
  const currentStatusVal = statusVal || enquiry.status;
  const reqLines = requirementLines(displayText(enquiry.description));

  // ── Sections ──────────────────────────────────────────────────────────────
  const contactSection = (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
      {displayText(enquiry.customerPhone) && (
        <a href={`tel:${enquiry.customerPhone}`} data-testid="link-call" className="flex items-center gap-3 rounded-xl border border-border/60 bg-background px-4 py-3 min-h-12 hover:border-primary/50 hover:bg-primary/5 transition-colors">
          <Phone className="w-4 h-4 text-muted-foreground shrink-0" />
          <span className="text-sm font-bold truncate">{displayText(enquiry.customerPhone)}</span>
        </a>
      )}
      {displayText(enquiry.customerEmail) && (
        <a href={`mailto:${enquiry.customerEmail}`} data-testid="link-email" className="flex items-center gap-3 rounded-xl border border-border/60 bg-background px-4 py-3 min-h-12 hover:border-primary/50 hover:bg-primary/5 transition-colors">
          <Mail className="w-4 h-4 text-muted-foreground shrink-0" />
          <span className="text-sm font-bold truncate">{displayText(enquiry.customerEmail)}</span>
        </a>
      )}
      {!displayText(enquiry.customerPhone) && !displayText(enquiry.customerEmail) && (
        <p className="text-sm text-muted-foreground font-medium">No contact details captured.</p>
      )}
    </div>
  );

  const needSection = (
    <div className="space-y-3">
      {reqLines.length > 0 ? (
        <div className="rounded-xl border border-border/60 bg-secondary/30 px-4 py-4 space-y-1.5" data-testid="text-requirements">
          {reqLines.map((l, i) => (
            <p key={i} className={cn("leading-relaxed break-words", l.isMeasurement ? "text-base font-black text-foreground" : "text-sm font-medium text-foreground/90")}>
              {l.text}
            </p>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground font-medium">No description captured yet.</p>
      )}
      {(displayText(enquiry.budget) || displayText(enquiry.timescale)) && (
        <div className="flex flex-wrap gap-2">
          {displayText(enquiry.budget) && (
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-background px-3 py-1.5 text-sm font-bold">
              <PoundSterling className="w-3.5 h-3.5 text-muted-foreground" /> {displayText(enquiry.budget)}
            </span>
          )}
          {displayText(enquiry.timescale) && (
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-background px-3 py-1.5 text-sm font-bold">
              <Clock className="w-3.5 h-3.5 text-muted-foreground" /> {displayText(enquiry.timescale)}
            </span>
          )}
        </div>
      )}
    </div>
  );

  const summarySection = (
    <div>
      <SectionTitle
        icon={Sparkles}
        right={enquiry.aiSummary ? (
          <Button variant="ghost" size="sm" onClick={() => generateSummary.mutate({ id })} disabled={generateSummary.isPending} className="text-xs font-bold text-primary hover:bg-primary/10 h-8" data-testid="button-regenerate-summary">
            Regenerate
          </Button>
        ) : undefined}
      >
        AI job summary
      </SectionTitle>
      {generateSummary.isPending ? (
        <SummaryCardSkeleton />
      ) : enquiry.aiSummary ? (
        <SummaryCard aiSummary={enquiry.aiSummary} />
      ) : (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-dashed border-border/60 bg-secondary/20 px-4 py-3">
          <p className="text-sm text-muted-foreground font-medium">Extract key details, materials and constraints from the description and chat.</p>
          <Button size="sm" variant="outline" onClick={() => generateSummary.mutate({ id })} disabled={generateSummary.isPending} className="font-bold rounded-lg shrink-0" data-testid="button-generate-summary">
            <Sparkles className="w-3.5 h-3.5 mr-1.5" /> Generate summary
          </Button>
        </div>
      )}
    </div>
  );

  const statusSection = (
    <div className="flex flex-col sm:flex-row gap-2">
      <Select value={currentStatusVal} onValueChange={setStatusVal} disabled={updateStatus.isPending}>
        <SelectTrigger className="bg-background border-border/60 font-bold h-11 rounded-xl sm:max-w-xs" data-testid="select-status">
          <SelectValue placeholder="Update status" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="new_enquiry">New</SelectItem>
          <SelectItem value="reviewing">Qualified (reviewing)</SelectItem>
          <SelectItem value="survey_required">Survey required</SelectItem>
          <SelectItem value="quote_sent">Quote sent</SelectItem>
          <SelectItem value="won">Won</SelectItem>
          <SelectItem value="lost">Lost</SelectItem>
        </SelectContent>
      </Select>
      {statusVal && statusVal !== enquiry.status && (
        <Button onClick={() => updateStatus.mutate({ id, data: { status: statusVal } })} disabled={updateStatus.isPending} className="font-bold h-11 rounded-xl" data-testid="button-save-status">
          {updateStatus.isPending ? "Saving..." : "Save status"}
        </Button>
      )}
    </div>
  );

  const quoteSection = quoteQ.isLoading ? (
    <Skeleton className="h-24 w-full rounded-xl" />
  ) : quoteQ.isError && quoteStateFrom({ isLoading: false, error: quoteQ.error }) === "error" ? (
    <ErrorRetry testId="error-quote" message="Couldn't load the quote for this enquiry." onRetry={() => quoteQ.refetch()} />
  ) : quote ? (
    <div className="space-y-3">
      <div className="rounded-xl border border-border/60 bg-secondary/30 p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-bold text-muted-foreground uppercase tracking-widest">Customer proposal total</p>
            <p className="text-3xl font-black tracking-tight mt-1" data-testid="text-quote-total">{formatCurrency(quote.totalWithVat || 0)}</p>
          </div>
          {quote.status && (
            <span className={cn(
              "px-2.5 py-1 rounded-md text-[11px] font-bold uppercase tracking-widest border",
              quote.status === "accepted" ? "bg-green-50 text-green-700 border-green-200"
                : quote.status === "sent" ? "bg-violet-50 text-violet-700 border-violet-200"
                : "bg-gray-50 text-gray-600 border-gray-200",
            )}>
              {quote.status === "accepted" && <CheckCircle2 className="w-3 h-3 inline mr-1" />}
              {quote.status}
            </span>
          )}
        </div>
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs font-semibold text-muted-foreground">
          <span>Materials allowance: {formatCurrency(quote.materialsAllowance || 0)}</span>
          <span>Labour allowance: {formatCurrency(quote.labourAllowance || 0)}</span>
        </div>
        <p className="mt-1 text-[11px] font-medium text-muted-foreground">Internal breakdown, visible to your team only.</p>
      </div>

      {q.proposalStatus && q.proposalStatus !== "draft" && (
        <div className={cn(
          "py-2 px-3 rounded-xl text-xs font-bold uppercase tracking-wider border",
          q.proposalStatus === "accepted" || q.proposalStatus === "deposit_paid" ? "bg-green-50 text-green-700 border-green-200"
            : q.proposalStatus === "deposit_awaiting_payment" ? "bg-amber-50 text-amber-700 border-amber-200"
            : q.proposalStatus === "declined" ? "bg-red-50 text-red-700 border-red-200"
            : "bg-violet-50 text-violet-700 border-violet-200",
        )}>
          Proposal: {q.proposalStatus.replace(/_/g, " ")}
        </div>
      )}
      {payment.invoice && <p className="text-sm text-muted-foreground">Invoice payment: {payment.status}. Payments are managed on the linked Invoice.</p>}
      {payment.ambiguous && <p className="text-sm text-muted-foreground">Review the linked job invoices before recording payment.</p>}
      {!payment.invoice && q.proposalStatus === "accepted" && Number(q.depositAmount ?? 0) > 0 && (
        <div className={cn("py-2 px-3 rounded-xl text-xs font-bold uppercase tracking-wider border", q.depositPaidAt ? "bg-green-50 text-green-700 border-green-200" : "bg-amber-50 text-amber-700 border-amber-200")}>
          Deposit: {q.depositPaidAt ? "Paid" : "Awaiting payment"}
        </div>
      )}

      {q.proposalToken && (
        <div className="flex gap-1.5">
          <a href={`${basePath}/proposal/${q.proposalToken}`} target="_blank" rel="noopener noreferrer" data-testid="link-view-proposal"
            className="flex-1 flex items-center justify-center gap-1.5 text-xs font-bold text-violet-700 border border-violet-200 rounded-xl py-2.5 bg-violet-50 hover:bg-violet-100 transition-colors">
            <ExternalLink className="w-3.5 h-3.5" /> View proposal
          </a>
          <button
            onClick={() => {
              navigator.clipboard.writeText(`${window.location.origin}${basePath}/proposal/${q.proposalToken}`);
              toast({ title: "Proposal link copied" });
            }}
            data-testid="button-copy-proposal"
            className="flex items-center justify-center px-3 border border-violet-200 rounded-xl bg-violet-50 hover:bg-violet-100 transition-colors"
            title="Copy link"
          >
            <Copy className="w-3.5 h-3.5 text-violet-700" />
          </button>
        </div>
      )}

      {(payment.invoice || (q.proposalStatus === "accepted" && Number(q.depositAmount ?? 0) > 0 && !q.depositPaidAt)) && (
        <Button
          disabled={payment.blocked}
          onClick={() => {
            if (payment.invoice) { setLocation(`/invoices/${payment.invoice.id}`); return; }
            setDepositAmount(Number(q.depositAmount).toFixed(2)); setDepositDialogOpen(true);
          }}
          className="w-full font-bold h-11 rounded-xl bg-amber-600 hover:bg-amber-700 text-white"
          data-testid="button-mark-deposit"
        >
          <CheckCircle2 className="w-4 h-4 mr-2" /> {payment.invoice ? "Manage Invoice payment" : "Mark deposit as paid"}
        </Button>
      )}

      <QuoteFlowActions quote={quote as any} layout="stack" showEnquiry={false} showJob={false} />
    </div>
  ) : (
    <p className="text-sm text-muted-foreground font-medium">No quote drafted yet. Use Create Quote above.</p>
  );

  const messagesSection = <MessagesList enquiryId={id} />;

  const callsSection = <PhoneCalls enquiryId={id} />;

  const filesSection = (
    <div className="space-y-6">
      <AttachmentsPanel enquiryId={id} />
      <ConceptVisualsPanel enquiryId={id} />
    </div>
  );

  const activitySection = (
    <div className="space-y-6">
      {callsSection}
      <EnquiryTimeline enquiryId={id} />
    </div>
  );

  // ── Next step ─────────────────────────────────────────────────────────────
  const nextStepCard = (
    <div className="rounded-2xl border-2 border-primary/40 bg-primary/5 p-4 space-y-3" data-testid="card-next-step">
      <p className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Next step</p>
      {step.kind === "loading" && <Skeleton className="h-12 w-full rounded-xl" />}
      {step.kind === "error" && (
        <ErrorRetry
          testId="error-next-step"
          message={`${step.message} Actions are paused to avoid duplicates.`}
          onRetry={() => { quoteQ.refetch(); jobsQ.refetch(); }}
        />
      )}
      {step.kind === "view-job" && (
        <div className="flex flex-col sm:flex-row gap-2">
          {quoteStateFrom(quoteQ) === "none" && (
            <Button onClick={() => generateDraftQuote.mutate({ id })} disabled={generateDraftQuote.isPending}
              className="h-12 rounded-xl font-bold flex-1" data-testid="button-create-quote">
              <Plus className="w-4 h-4 mr-2" />{generateDraftQuote.isPending ? "Drafting quote…" : "Create Quote"}
            </Button>
          )}
          <Button asChild variant={quote ? "default" : "outline"} className="h-12 rounded-xl font-bold flex-1">
            <Link href={`/jobs/${step.jobId}`} data-testid="link-enquiry-job"><Briefcase className="w-4 h-4 mr-2" /> View Job</Link>
          </Button>
          {quote && (
            <Button asChild variant="outline" className="h-12 rounded-xl font-bold flex-1">
              <Link href={`/quotes/${id}`} data-testid="link-view-quote"><FileText className="w-4 h-4 mr-2" /> View Quote</Link>
            </Button>
          )}
        </div>
      )}
      {step.kind === "create-quote" && (
        <>
          <Button onClick={() => generateDraftQuote.mutate({ id })} disabled={generateDraftQuote.isPending || createUnpricedJob.isPending} className="w-full h-12 rounded-xl font-bold text-base" data-testid="button-create-quote">
            <Plus className="w-5 h-5 mr-2" /> {generateDraftQuote.isPending ? "Drafting quote..." : "Create Quote"}
          </Button>
          <div className="grid grid-cols-2 gap-2">
            {enquiry.customerPhone ? (
              <Button asChild variant="outline" className="h-11 rounded-xl font-bold">
                <a href={`tel:${enquiry.customerPhone}`} data-testid="button-call"><Phone className="w-4 h-4 mr-2" /> Call</a>
              </Button>
            ) : (
              <Button variant="outline" disabled className="h-11 rounded-xl font-bold"><Phone className="w-4 h-4 mr-2" /> Call</Button>
            )}
            {enquiry.customerEmail ? (
              <Button asChild variant="outline" className="h-11 rounded-xl font-bold">
                <a href={`mailto:${enquiry.customerEmail}`} data-testid="button-message"><Mail className="w-4 h-4 mr-2" /> Message</a>
              </Button>
            ) : (
              <Button variant="outline" onClick={() => setTab("messages")} className="h-11 rounded-xl font-bold" data-testid="button-message">
                <MessageSquare className="w-4 h-4 mr-2" /> Messages
              </Button>
            )}
          </div>
          <Button variant="outline" className="w-full h-11 rounded-xl font-bold" disabled={createUnpricedJob.isPending || generateDraftQuote.isPending}
            onClick={() => createUnpricedJob.mutate({ data: {
              enquiryId: id, customerName: enquiry.customerName,
              customerEmail: enquiry.customerEmail ?? undefined, customerPhone: enquiry.customerPhone ?? undefined,
              projectType: enquiry.projectType ?? undefined, projectDescription: enquiry.description ?? undefined,
              location: enquiry.location ?? undefined, aiSummary: enquiry.aiSummary ?? undefined,
            } })} data-testid="button-create-unpriced-job">
            <Briefcase className="w-4 h-4 mr-2" />{createUnpricedJob.isPending ? "Creating job…" : "Create Job"}
          </Button>
        </>
      )}
      {step.kind === "view-quote" && (
        <div className="space-y-2">
          <div className="flex flex-col sm:flex-row gap-2">
            {step.canConvert && (
              <Button onClick={() => convertToJob.mutate({ id })} disabled={convertToJob.isPending} className="h-12 rounded-xl font-bold flex-1" data-testid="button-convert-job">
                <Briefcase className="w-4 h-4 mr-2" /> {convertToJob.isPending ? "Creating job..." : "Create Job"}
              </Button>
            )}
            <Button asChild variant={step.canConvert ? "outline" : "default"} className="h-12 rounded-xl font-bold flex-1">
              <Link href={`/quotes/${id}`} data-testid="link-view-quote"><FileText className="w-4 h-4 mr-2" /> View Quote</Link>
            </Button>
          </div>
          {step.jobsUnknown && (
            jobsQ.isError
              ? <ErrorRetry testId="error-jobs" message="Couldn't check for a linked job." onRetry={() => jobsQ.refetch()} />
              : <Skeleton className="h-10 w-full rounded-xl" />
          )}
        </div>
      )}
    </div>
  );

  const deleteButton = (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="ghost" size="icon" className="text-muted-foreground hover:text-destructive hover:bg-destructive/10 rounded-xl min-h-11 min-w-11" data-testid="button-delete-enquiry" aria-label="Delete enquiry">
          <Trash2 className="w-4 h-4" />
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete enquiry?</AlertDialogTitle>
          <AlertDialogDescription>
            This will permanently delete the enquiry for <strong>{enquiry.customerName}</strong> along with all messages and attachments. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" onClick={() => deleteEnquiry.mutate({ id })}>
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  const detailsSection = (
    <div className="space-y-6">
      <div><SectionTitle icon={Phone}>Contact</SectionTitle>{contactSection}</div>
      <div><SectionTitle icon={FileText}>What they need</SectionTitle>{needSection}</div>
      {summarySection}
      <div><SectionTitle icon={CheckCircle2}>Status</SectionTitle>{statusSection}</div>
      <div><SectionTitle icon={PoundSterling}>Quote</SectionTitle>{quoteSection}</div>
    </div>
  );

  return (
    <div className="space-y-5 animate-in fade-in-0 duration-300" data-testid={`panel-enquiry-${id}`}>
      {showBack && <BackLink />}

      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {(enquiry as any).isTest && (
            <span className="inline-flex items-center px-2 py-0.5 text-[10px] font-black tracking-widest uppercase rounded bg-orange-100 text-orange-700 border border-orange-200 mb-2">
              Test data
            </span>
          )}
          <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-foreground truncate" data-testid="text-customer-name">{displayText(enquiry.customerName, "Unnamed customer")}</h1>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-semibold text-muted-foreground">
            <span className="text-foreground/80">{displayText(enquiry.projectType, "General enquiry")}</span>
            {displayText(enquiry.location) && <span className="flex items-center gap-1"><MapPin className="w-3.5 h-3.5" /> {displayText(enquiry.location)}</span>}
            {enquiry.channel === "phone" && <span className="flex items-center gap-1"><PhoneCall className="w-3.5 h-3.5" /> Phone</span>}
            <span>{formatDate(enquiry.createdAt)}</span>
          </p>
          <div className="mt-2 flex items-center gap-2">
            <StatusBadge status={enquiry.status} />
            <span className="sr-only">{statusLabel(enquiry.status)}</span>
          </div>
        </div>
        <div className="shrink-0">{deleteButton}</div>
      </div>

      <LinkedRecordHeader
        current={{ kind: "enquiry", id }}
        customer={enquiry.customerName}
        project={enquiry.projectType ?? undefined}
        location={enquiry.location}
        enquiryId={id}
        sourceQuote={quote}
      />

      {nextStepCard}

      {isDesktop ? (
        <Card className="rounded-2xl border-border/60 shadow-sm">
          <CardContent className="p-6 space-y-8">
            {detailsSection}
            <div className="pt-6 border-t border-border/60"><SectionTitle icon={Paperclip}>Photos and files</SectionTitle>{filesSection}</div>
            <div className="pt-6 border-t border-border/60"><SectionTitle icon={MessageSquare}>Messages</SectionTitle>{messagesSection}</div>
            <div className="pt-6 border-t border-border/60"><SectionTitle icon={Clock}>Activity</SectionTitle>{activitySection}</div>
          </CardContent>
        </Card>
      ) : (
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="grid grid-cols-4 w-full h-12 rounded-xl">
            <TabsTrigger value="details" className="h-10 rounded-lg font-bold" data-testid="tab-details">Details</TabsTrigger>
            <TabsTrigger value="messages" className="h-10 rounded-lg font-bold" data-testid="tab-messages">Messages</TabsTrigger>
            <TabsTrigger value="files" className="h-10 rounded-lg font-bold" data-testid="tab-files">Files</TabsTrigger>
            <TabsTrigger value="activity" className="h-10 rounded-lg font-bold" data-testid="tab-activity">Activity</TabsTrigger>
          </TabsList>
          <TabsContent value="details" className="mt-4">{detailsSection}</TabsContent>
          <TabsContent value="messages" className="mt-4">{messagesSection}</TabsContent>
          <TabsContent value="files" className="mt-4">{filesSection}</TabsContent>
          <TabsContent value="activity" className="mt-4">{activitySection}</TabsContent>
        </Tabs>
      )}

      {/* Mark Deposit as Paid dialog */}
      <Dialog open={depositDialogOpen} onOpenChange={setDepositDialogOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-xl font-black">Mark deposit as paid</DialogTitle>
            <DialogDescription>
              Record that you have received the deposit payment from the customer.
              {q?.depositAmount && (
                <span className="block mt-1 font-semibold text-foreground">Expected: {formatCurrency(Number(q.depositAmount))}</span>
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="py-2 space-y-3">
            <div>
              <label className="block text-sm font-bold text-muted-foreground mb-1.5">Amount received (£)</label>
              <Input type="number" min={0} step={0.01} placeholder={String(Number(q?.depositAmount ?? 0).toFixed(2))}
                value={depositAmount} onChange={(e) => setDepositAmount(e.target.value)} className="h-11 font-mono" data-testid="input-deposit-amount" />
            </div>
            {depositAmount && q?.totalWithVat && (
              <div className="bg-secondary/50 rounded-xl p-3 text-sm font-semibold">
                <div className="flex justify-between text-green-700"><span>Deposit paid</span><span>{formatCurrency(Number(depositAmount))}</span></div>
                <div className="flex justify-between text-muted-foreground mt-1">
                  <span>Remaining balance</span>
                  <span>{formatCurrency(Math.max(0, Number(q.totalWithVat) - Number(depositAmount)))}</span>
                </div>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDepositDialogOpen(false)} className="font-bold rounded-xl">Cancel</Button>
            <Button
              disabled={!depositAmount || Number(depositAmount) <= 0 || markDepositPaid.isPending}
              onClick={() => markDepositPaid.mutate({ id, data: { amount: Number(depositAmount) } })}
              className="font-bold rounded-xl bg-amber-600 hover:bg-amber-700 text-white"
              data-testid="button-confirm-deposit"
            >
              {markDepositPaid.isPending ? "Saving..." : "Confirm deposit paid"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function BackLink() {
  const search = useSearch();
  return (
    <Link href={`/enquiries${search ? `?${search}` : ""}`} className="lg:hidden inline-flex items-center gap-1.5 min-h-11 text-sm font-bold text-muted-foreground hover:text-foreground transition-colors" data-testid="link-back-enquiries">
      <ArrowLeft className="w-4 h-4" /> Enquiries
    </Link>
  );
}

// ── Messages ──────────────────────────────────────────────────────────────────
function MessagesList({ enquiryId }: { enquiryId: number }) {
  const { data: messages, isLoading, isError, refetch } = useListEnquiryMessages(enquiryId);
  if (isLoading) return <div className="space-y-3"><Skeleton className="h-14 w-3/4 rounded-xl" /><Skeleton className="h-14 w-3/4 ml-auto rounded-xl" /></div>;
  if (isError) return <ErrorRetry testId="error-messages" message="Couldn't load messages." onRetry={() => refetch()} />;
  if (!messages?.length) {
    return (
      <div className="text-center rounded-xl border border-dashed border-border/60 bg-secondary/20 py-8">
        <MessageSquare className="w-6 h-6 mx-auto text-muted-foreground/50 mb-2" />
        <p className="text-sm font-semibold text-muted-foreground">No chat messages yet.</p>
      </div>
    );
  }
  return (
    <div className="max-h-[560px] overflow-y-auto space-y-3 rounded-xl bg-secondary/20 p-3 sm:p-4">
      {messages.map((msg) => (
        <div key={msg.id} className={`flex ${msg.role === "customer" ? "justify-end" : "justify-start"}`} data-testid={`message-${msg.id}`}>
          <div className={cn(
            "max-w-[85%] rounded-2xl px-4 py-3",
            msg.role === "customer" ? "bg-card border border-border/60 text-foreground rounded-tr-sm" : "bg-primary text-primary-foreground rounded-tl-sm",
          )}>
            <p className="text-sm font-semibold whitespace-pre-wrap leading-relaxed break-words">{msg.content}</p>
            <p className={cn("text-[11px] mt-1.5 font-bold tracking-wider uppercase", msg.role === "customer" ? "text-muted-foreground" : "text-primary-foreground/70")}>
              {new Date(msg.createdAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
            </p>
          </div>
        </div>
      ))}
    </div>
  );
}

// ── Phone calls ───────────────────────────────────────────────────────────────
function PhoneCalls({ enquiryId }: { enquiryId: number }) {
  const { data: phoneCalls, isError, refetch } = useListEnquiryAiCalls(enquiryId);
  if (isError) return <ErrorRetry testId="error-calls" message="Couldn't load phone calls." onRetry={() => refetch()} />;
  if (!phoneCalls?.length) return null;
  return (
    <div className="space-y-3">
      <h4 className="text-xs font-bold text-muted-foreground uppercase tracking-widest flex items-center gap-2"><PhoneCall className="w-4 h-4" /> Phone calls</h4>
      {phoneCalls.map((call) => (
        <div key={call.id} className="rounded-xl border border-border/60 bg-secondary/20 p-4 space-y-2" data-testid={`call-${call.id}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-bold">{call.callerName || call.callerPhone || "Phone caller"}</div>
            <div className="text-xs font-semibold text-muted-foreground">
              {call.callStartedAt ? formatDate(call.callStartedAt) : formatDate(call.createdAt)} · {call.durationSeconds ? `${Math.round(call.durationSeconds / 60)} min` : "Duration unavailable"}
            </div>
          </div>
          <div className="text-xs font-bold uppercase tracking-wide text-muted-foreground">
            Status: {call.callStatus}{call.endedReason ? ` · ${call.endedReason}` : ""}
          </div>
          {call.aiSummary && <p className="text-sm leading-relaxed">{call.aiSummary}</p>}
          {call.transcript && (
            <details className="text-sm">
              <summary className="cursor-pointer font-bold text-primary">View call transcript</summary>
              <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded-lg bg-background p-3 text-xs font-sans">{call.transcript}</pre>
            </details>
          )}
          {call.recordingUrl && (
            <a href={call.recordingUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-sm font-bold text-primary hover:underline">
              <ExternalLink className="w-3.5 h-3.5" /> Open recording
            </a>
          )}
        </div>
      ))}
    </div>
  );
}

// ── Attachments Panel ─────────────────────────────────────────────────────────
function AttachmentsPanel({ enquiryId }: { enquiryId: number }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const { data: attachments = [], isLoading, isError, refetch } = useListEnquiryAttachments(enquiryId, {
    query: { queryKey: getListEnquiryAttachmentsQueryKey(enquiryId) },
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: getListEnquiryAttachmentsQueryKey(enquiryId) });
    queryClient.invalidateQueries({ queryKey: [`/api/enquiries/${enquiryId}`] });
    queryClient.invalidateQueries({ queryKey: ["/api/enquiries"] });
  };

  const upload = useUploadEnquiryAttachment({
    mutation: {
      onSuccess: () => { toast({ title: "File uploaded" }); invalidate(); },
      onError: () => toast({ title: "Upload failed", variant: "destructive" }),
    },
  });

  const del = useDeleteEnquiryAttachment({
    mutation: {
      onSuccess: () => { toast({ title: "Attachment removed" }); invalidate(); },
      onError: () => toast({ title: "Failed to remove", variant: "destructive" }),
    },
  });

  const handleFiles = useCallback((files: FileList | null) => {
    if (!files) return;
    Array.from(files).forEach((file) => {
      upload.mutate({ id: enquiryId, data: { file } });
    });
  }, [upload, enquiryId]);

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    handleFiles(e.dataTransfer.files);
  };

  const images = attachments.filter((a) => a.mimetype.startsWith("image/"));
  const docs   = attachments.filter((a) => !a.mimetype.startsWith("image/"));

  if (isError) return <ErrorRetry message="Couldn't load attachments." onRetry={() => refetch()} testId="error-attachments" />;

  return (
    <div className="pt-6 border-t border-border/60">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-sm font-bold text-muted-foreground uppercase tracking-widest flex items-center gap-2">
          <Paperclip className="w-4 h-4" />
          Attachments
          {attachments.length > 0 && (
            <span className="text-xs font-bold bg-secondary px-2 py-0.5 rounded-full text-muted-foreground border border-border/40">
              {attachments.length}
            </span>
          )}
        </h3>
        <button
          onClick={() => fileInputRef.current?.click()}
          disabled={upload.isPending}
          className="min-h-11 flex items-center gap-1.5 text-xs font-bold text-primary hover:text-primary/80 transition-colors disabled:opacity-50"
        >
          <Upload className="w-3.5 h-3.5" />
          {upload.isPending ? "Uploading…" : "Add files"}
        </button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/*,application/pdf"
          className="hidden"
          onChange={(e) => handleFiles(e.target.files)}
        />
      </div>

      {/* Drop zone */}
      <div
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        onClick={() => !attachments.length && fileInputRef.current?.click()}
        className={cn(
          "rounded-xl border-2 border-dashed transition-all duration-200",
          dragging
            ? "border-primary bg-primary/5 scale-[1.01]"
            : attachments.length === 0
              ? "border-border/50 bg-secondary/20 hover:border-primary/40 hover:bg-primary/5 cursor-pointer"
              : "border-transparent"
        )}
      >
        {isLoading ? (
          <div className="grid grid-cols-4 gap-2 p-4">
            {[1,2,3].map(i => <Skeleton key={i} className="aspect-square rounded-xl" />)}
          </div>
        ) : attachments.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-10 text-center gap-3">
            <div className="w-12 h-12 bg-secondary rounded-full flex items-center justify-center">
              <Upload className="w-5 h-5 text-muted-foreground" />
            </div>
            <div>
              <p className="text-sm font-bold text-muted-foreground">Drop files here or click to browse</p>
              <p className="text-xs text-muted-foreground/70 mt-1">Photos, screenshots, inspiration images, drawings, PDFs</p>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Image grid */}
            {images.length > 0 && (
              <div className="grid grid-cols-4 sm:grid-cols-6 gap-2">
                {images.map((att) => (
                  <div key={att.id} className="relative group aspect-square rounded-xl overflow-hidden border border-border/60 bg-secondary/30 shadow-sm">
                    <button
                      onClick={() => setLightbox(att.url)}
                      aria-label={`Open ${att.filename}`}
                      className="absolute inset-0 w-full h-full"
                    >
                      <img
                        src={att.url}
                        alt={att.filename}
                        className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                        onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }}
                      />
                    </button>
                    <div className="absolute inset-0 bg-black/0 group-hover:bg-black/20 transition-colors pointer-events-none rounded-xl" />
                    {/* Delete overlay */}
                    <button
                      onClick={(e) => { e.stopPropagation(); del.mutate({ id: enquiryId, attachmentId: att.id }); }}
                      className="absolute top-0 right-0 w-11 h-11 bg-black/60 hover:bg-red-500 text-white rounded-full flex items-center justify-center md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100 transition-all z-10"
                      aria-label={`Remove ${att.filename}`}
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                    {/* Filename tooltip */}
                    <div className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/60 to-transparent p-2 translate-y-full group-hover:translate-y-0 transition-transform rounded-b-xl">
                      <p className="text-[10px] text-white font-semibold truncate">{att.filename}</p>
                    </div>
                  </div>
                ))}
                {/* Add more button in grid */}
                <button
                  onClick={() => fileInputRef.current?.click()}
                  className="aspect-square rounded-xl border-2 border-dashed border-border/50 hover:border-primary/40 hover:bg-primary/5 flex flex-col items-center justify-center gap-2 text-muted-foreground hover:text-primary transition-all"
                >
                  <Upload className="w-5 h-5" />
                  <span className="text-[10px] font-bold uppercase tracking-wider">Add more</span>
                </button>
              </div>
            )}

            {/* PDF / document list */}
            {docs.length > 0 && (
              <div className="space-y-2">
                {docs.map((att) => (
                  <div
                    key={att.id}
                    className="flex items-center gap-3 bg-secondary/40 border border-border/50 rounded-xl px-4 py-3 group hover:border-primary/30 transition-colors"
                  >
                    <div className="w-9 h-9 bg-red-50 border border-red-100 rounded-lg flex items-center justify-center shrink-0">
                      <FileText className="w-4 h-4 text-red-500" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-bold truncate">{att.filename}</p>
                      <p className="text-[11px] text-muted-foreground font-medium">
                        {att.fileSize ? `${(att.fileSize / 1024).toFixed(0)} KB` : "PDF"} · {formatDate(att.uploadedAt)}
                      </p>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <a
                        href={att.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="w-11 h-11 flex items-center justify-center rounded-lg text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
                        aria-label={`Open ${att.filename}`}
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                      <button
                        onClick={() => del.mutate({ id: enquiryId, attachmentId: att.id })}
                        className="w-11 h-11 flex items-center justify-center rounded-lg text-muted-foreground hover:text-red-500 hover:bg-red-50 transition-colors md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100"
                        aria-label={`Remove ${att.filename}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
                {images.length === 0 && (
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    className="w-full flex items-center justify-center gap-2 py-3 border-2 border-dashed border-border/50 rounded-xl text-xs font-bold text-muted-foreground hover:border-primary/40 hover:text-primary transition-all"
                  >
                    <Upload className="w-3.5 h-3.5" /> Add more files
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Lightbox */}
      {lightbox && (
        <div
          className="fixed inset-0 z-50 bg-black/85 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-200"
          onClick={() => setLightbox(null)}
        >
          <div className="relative max-w-4xl max-h-[90vh] w-full" onClick={(e) => e.stopPropagation()}>
            <img
              src={lightbox}
              alt="Full size"
              className="w-full h-full object-contain rounded-2xl shadow-2xl max-h-[85vh]"
            />
            <button
              onClick={() => setLightbox(null)}
              aria-label="Close attachment"
              className="absolute top-3 right-3 w-11 h-11 bg-black/60 hover:bg-black/80 text-white rounded-full flex items-center justify-center transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Concept Visuals Panel ──────────────────────────────────────────────────────
function ConceptVisualsPanel({ enquiryId }: { enquiryId: number }) {
  const [lightbox, setLightbox] = useState<string | null>(null);

  const { data: visuals = [], isLoading, isError, refetch } = useQuery<any[]>({
    queryKey: [`/api/enquiries/${enquiryId}/concept-visuals`],
    queryFn: async () => {
      const res = await fetch(`/api/enquiries/${enquiryId}/concept-visuals`);
      if (!res.ok) throw new Error("Failed to load concept visuals");
      return res.json();
    },
    staleTime: 30_000,
  });

  if (isError) return <ErrorRetry message="Couldn't load concept visuals." onRetry={() => refetch()} testId="error-concept-visuals" />;
  const generated = visuals.filter((v) => ["generated", "selected", "skipped"].includes(v.status));
  if (!isLoading && generated.length === 0) return null;

  const STATUS_LABELS: Record<string, { label: string; colour: string }> = {
    offered:            { label: "Offered",            colour: "text-violet-600 bg-violet-50 border-violet-200" },
    generating:         { label: "Generating…",        colour: "text-amber-600 bg-amber-50 border-amber-200" },
    generated:          { label: "Generated",          colour: "text-blue-600 bg-blue-50 border-blue-200" },
    revision_requested: { label: "Revision requested", colour: "text-orange-600 bg-orange-50 border-orange-200" },
    selected:           { label: "Customer approved",  colour: "text-emerald-600 bg-emerald-50 border-emerald-200" },
    skipped:            { label: "Skipped",            colour: "text-slate-500 bg-slate-50 border-slate-200" },
    failed:             { label: "Failed",             colour: "text-red-600 bg-red-50 border-red-200" },
  };

  return (
    <div className="pt-6 border-t border-border/60">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-sm font-bold text-muted-foreground uppercase tracking-widest flex items-center gap-2">
          <ImageIcon className="w-4 h-4" />
          Concept Visuals
          {generated.length > 0 && (
            <span className="text-xs font-bold bg-secondary px-2 py-0.5 rounded-full text-muted-foreground border border-border/40">
              {generated.length}
            </span>
          )}
        </h3>
      </div>

      {isLoading ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {[1, 2].map((i) => <Skeleton key={i} className="aspect-square rounded-2xl" />)}
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {generated.map((v, i) => {
            const badge = STATUS_LABELS[v.status] ?? { label: v.status, colour: "text-slate-500 bg-slate-50 border-slate-200" };
            return (
              <div key={v.id} className="rounded-2xl border border-border/60 overflow-hidden bg-background shadow-sm">
                {/* Generated image */}
                {v.generatedImageUrl && (
                  <div className="relative group">
                    <button onClick={() => setLightbox(v.generatedImageUrl)} className="absolute inset-0 w-full h-full" />
                    <img
                      src={v.generatedImageUrl}
                      alt={`AI Concept Visual ${i + 1}`}
                      className="w-full object-cover max-h-32 group-hover:brightness-95 transition"
                      onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }}
                    />
                    <div className="absolute top-2 left-2 bg-violet-600 text-white text-[9px] font-extrabold px-2 py-0.5 rounded-full uppercase tracking-wider shadow">
                      AI Concept Visual
                    </div>
                    {v.isPreferred && (
                      <div className="absolute top-2 right-2 bg-emerald-500 text-white text-[9px] font-extrabold px-2 py-0.5 rounded-full uppercase tracking-wider shadow">
                        Customer's choice
                      </div>
                    )}
                  </div>
                )}

                <div className="px-4 py-3 space-y-2">
                  {/* Status + original photo row */}
                  <div className="flex items-center justify-between">
                    <span className={`text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded-full border ${badge.colour}`}>
                      {badge.label}
                    </span>
                    {v.originalPhotoUrl && (
                      <a
                        href={v.originalPhotoUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[10px] font-semibold text-muted-foreground hover:text-primary transition-colors flex items-center gap-1"
                        title="Original customer photo"
                      >
                        <ImageIcon className="w-3 h-3" /> Original photo
                      </a>
                    )}
                  </div>

                  {/* Customer feedback */}
                  {v.customerFeedback && (
                    <p className="text-xs text-muted-foreground italic">"{v.customerFeedback}"</p>
                  )}

                  {/* Generation timestamp */}
                  {v.generatedAt && (
                    <p className="text-[10px] text-muted-foreground/60 font-medium">
                      Generated {formatDate(v.generatedAt)}
                    </p>
                  )}

                  {/* Disclaimer */}
                  <p className="text-[9px] text-muted-foreground/50 leading-relaxed">
                    Concept image for visualisation only. Final design, dimensions and specification are subject to site survey and approval.
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Lightbox */}
      {lightbox && (
        <div
          className="fixed inset-0 z-50 bg-black/85 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-200"
          onClick={() => setLightbox(null)}
        >
          <div className="relative max-w-4xl max-h-[90vh] w-full" onClick={(e) => e.stopPropagation()}>
            <img
              src={lightbox}
              alt="AI Concept Visual"
              className="w-full h-full object-contain rounded-2xl shadow-2xl max-h-[85vh]"
            />
            <button
              onClick={() => setLightbox(null)}
              className="absolute top-3 right-3 w-10 h-10 bg-black/60 hover:bg-black/80 text-white rounded-full flex items-center justify-center transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
