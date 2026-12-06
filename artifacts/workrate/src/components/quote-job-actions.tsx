import React, { useState } from "react";
import { Link, useLocation } from "wouter";
import { useAttachQuoteToJob, type Job } from "@workspace/api-client-react";
import { Briefcase, Receipt } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import type { QuoteRef } from "@/lib/quote-flow";
import type { LinkedJob } from "@/lib/linked-records";
import { displayText } from "@/lib/display-text";
import { AddJobCostAction } from "@/components/job-evidence-section";

export function QuoteJobActions({ quote, jobs, linkedJobs, ready, className, onLinked }: {
  quote: QuoteRef; jobs: Job[]; linkedJobs: LinkedJob[]; ready: boolean;
  className: string; onLinked: (jobId: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [jobId, setJobId] = useState("");
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const attach = useAttachQuoteToJob({ mutation: {
    onSuccess: job => { onLinked(job.id); setOpen(false); navigate(`/jobs/${job.id}`); },
    onError: error => toast({
      title: "Could not add quote to Job",
      description: (error as { data?: { error?: string } }).data?.error ?? "Check the Job links and try again.",
      variant: "destructive",
    }),
  } });
  const candidates = jobs.filter(j => j.quoteId == null && j.enquiryId == null);
  return <>
    {linkedJobs.length ? linkedJobs.map(job => <div key={job.id} className="flex flex-wrap gap-2">
      <Button asChild variant="outline" size="sm" className={`${className} min-h-11`}>
        <Link href={`/jobs/${job.id}`} data-testid="link-quote-job"><Briefcase className="size-4" />View Job{linkedJobs.length > 1 ? ` J-${job.id}` : ""}</Link>
      </Button>
      {linkedJobs.length === 1 && ready && <AddJobCostAction jobId={job.id} className={className} />}
      <Button asChild variant="outline" size="sm" className={`${className} min-h-11`}>
        <Link href={`/jobs/${job.id}?tab=costs`} data-testid="link-quote-costs"><Receipt className="size-4" />View Costs{linkedJobs.length > 1 ? ` J-${job.id}` : ""}</Link>
      </Button>
    </div>) : <Button variant="outline" size="sm" className={`${className} min-h-11`} disabled={!ready} onClick={() => setOpen(true)} data-testid="button-add-quote-to-job">
      <Briefcase className="size-4" />Add to Job
    </Button>}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-md [&>button:last-child]:min-h-11 [&>button:last-child]:min-w-11">
        <DialogHeader className="pr-10"><DialogTitle>Add to Job</DialogTitle><DialogDescription>Create a Job from this saved Quote, or link an existing Job. Actual costs are managed on the Job.</DialogDescription></DialogHeader>
        <Button className="min-h-11" disabled={attach.isPending} onClick={() => attach.mutate({ id: quote.id, data: {} })} data-testid="button-quote-create-job">Create new Job</Button>
        <Select value={jobId} onValueChange={setJobId} disabled={attach.isPending}>
          <SelectTrigger className="min-h-11" aria-label="Existing Job"><SelectValue placeholder="Select an existing Job" /></SelectTrigger>
          <SelectContent>{candidates.map(job => <SelectItem key={job.id} value={String(job.id)}>J-{job.id} · {displayText(job.customerName)} · {displayText(job.projectType) || "Job"}</SelectItem>)}</SelectContent>
        </Select>
        {!candidates.length && <p className="text-sm text-muted-foreground">No unlinked Jobs available.</p>}
        <Button className="min-h-11" variant="outline" disabled={!jobId || attach.isPending} onClick={() => attach.mutate({ id: quote.id, data: { jobId: Number(jobId) } })} data-testid="button-quote-link-job">Link existing Job</Button>
      </DialogContent>
    </Dialog>
  </>;
}
