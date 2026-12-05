import { Link } from "wouter";
import { useGetJob, getGetJobQueryKey, useListQuotes, getListQuotesQueryKey } from "@workspace/api-client-react";
import { Briefcase, FileText, Inbox } from "lucide-react";
import { Button } from "@/components/ui/button";
import { quoteEditorHref } from "@/lib/quote-flow";

/** Round-trip links from an invoice to its explicitly linked job, quote and enquiry. */
export function InvoiceSourceLinks({ jobId }: { jobId?: number | null }) {
  const enabled = !!jobId && jobId > 0;
  const { data: job } = useGetJob(jobId ?? 0, { query: { enabled, queryKey: getGetJobQueryKey(jobId ?? 0) } });
  const { data: quotes } = useListQuotes({ query: { enabled: enabled && !!job?.quoteId, queryKey: getListQuotesQueryKey() } });
  if (!enabled || !job) return null;
  const quote = job.quoteId ? quotes?.find((q) => q.id === job.quoteId) : undefined;
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="invoice-source-links">
      <Button asChild variant="outline" size="sm" className="gap-1.5">
        <Link href={`/jobs/${job.id}`} data-testid="link-invoice-job"><Briefcase className="w-4 h-4" /> Job</Link>
      </Button>
      {quote && (
        <Button asChild variant="outline" size="sm" className="gap-1.5">
          <Link href={quoteEditorHref(quote)} data-testid="link-invoice-quote"><FileText className="w-4 h-4" /> Quote</Link>
        </Button>
      )}
      {job.enquiryId && (
        <Button asChild variant="outline" size="sm" className="gap-1.5">
          <Link href={`/enquiries/${job.enquiryId}`} data-testid="link-invoice-enquiry"><Inbox className="w-4 h-4" /> Enquiry</Link>
        </Button>
      )}
    </div>
  );
}
