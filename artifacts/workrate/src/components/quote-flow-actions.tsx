import { Link, useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  useConvertQuoteToInvoice, useListJobs, getListJobsQueryKey, useListInvoices, getListInvoicesQueryKey,
  getGetQuoteQueryKey, getGetManualQuoteQueryKey, getListQuotesQueryKey, getGetJobQueryKey,
} from "@workspace/api-client-react";
import { Briefcase, FileText, Inbox, Receipt } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { isQuoteAccepted, jobForQuote, primaryInvoiceForJob, type QuoteRef } from "@/lib/quote-flow";

/** Invalidate everything that a quote → invoice conversion can change. */
export function useInvalidateQuoteFlow() {
  const queryClient = useQueryClient();
  return (quote: QuoteRef, jobId?: number | null) => {
    if (quote.enquiryId) queryClient.invalidateQueries({ queryKey: getGetQuoteQueryKey(quote.enquiryId) });
    else queryClient.invalidateQueries({ queryKey: getGetManualQuoteQueryKey(quote.id) });
    queryClient.invalidateQueries({ queryKey: getListQuotesQueryKey() });
    queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
    queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() });
    if (jobId) {
      queryClient.invalidateQueries({ queryKey: getGetJobQueryKey(jobId) });
      // Job timeline keys are `/api/jobs/:id/timeline` (+ params).
      queryClient.invalidateQueries({
        predicate: (q) => typeof q.queryKey[0] === "string" && (q.queryKey[0] as string).startsWith(`/api/jobs/${jobId}/`),
      });
    }
  };
}

/**
 * Contextual round-trip actions for a quote: linked enquiry / job, and
 * Convert to Invoice (accepted quotes only) or View Invoice once linked.
 */
export function QuoteFlowActions({
  quote, layout = "row", showEnquiry = true, showJob = true,
}: {
  quote: QuoteRef;
  layout?: "row" | "stack";
  showEnquiry?: boolean;
  showJob?: boolean;
}) {
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const invalidate = useInvalidateQuoteFlow();
  const { data: jobs = [] } = useListJobs({ query: { queryKey: getListJobsQueryKey() } });
  const { data: invoices = [] } = useListInvoices({ query: { queryKey: getListInvoicesQueryKey() } });

  const job = jobForQuote(quote, jobs);
  const invoice = primaryInvoiceForJob(job?.id, invoices);
  const accepted = isQuoteAccepted(quote);

  const convert = useConvertQuoteToInvoice({
    mutation: {
      onSuccess: (inv) => {
        invalidate(quote, inv.jobId ?? job?.id);
        toast({ title: "Invoice ready", description: "Review it before sending." });
        navigate(`/invoices/${inv.id}`);
      },
      onError: (err) => {
        const msg = (err as { data?: { error?: string } } | null)?.data?.error;
        toast({ title: "Couldn't convert to invoice", description: msg || "Please try again.", variant: "destructive" });
      },
    },
  });

  const wrap = layout === "stack" ? "flex flex-col gap-2" : "flex flex-wrap items-center gap-2";
  const btn = layout === "stack" ? "w-full justify-center gap-1.5" : "gap-1.5";

  return (
    <div className="space-y-2">
      <div className={wrap}>
        {showEnquiry && quote.enquiryId && (
          <Button asChild variant="outline" size="sm" className={btn}>
            <Link href={`/enquiries/${quote.enquiryId}`} data-testid="link-quote-enquiry"><Inbox className="w-4 h-4" /> Enquiry</Link>
          </Button>
        )}
        {showJob && job && (
          <Button asChild variant="outline" size="sm" className={btn}>
            <Link href={`/jobs/${job.id}`} data-testid="link-quote-job"><Briefcase className="w-4 h-4" /> View job</Link>
          </Button>
        )}
        {invoice ? (
          <Button asChild size="sm" variant="outline" className={btn}>
            <Link href={`/invoices/${invoice.id}`} data-testid="link-quote-invoice"><Receipt className="w-4 h-4" /> View invoice</Link>
          </Button>
        ) : (
          <Button
            size="sm"
            className={btn}
            disabled={!accepted || convert.isPending}
            onClick={() => convert.mutate({ id: quote.id })}
            data-testid="button-convert-to-invoice"
          >
            <FileText className="w-4 h-4" /> {convert.isPending ? "Converting…" : "Convert to invoice"}
          </Button>
        )}
      </div>
      {!invoice && !accepted && (
        <p className="text-xs text-muted-foreground">Convert to invoice unlocks once the customer accepts this quote.</p>
      )}
    </div>
  );
}
