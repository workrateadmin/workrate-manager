import {
  downloadManualQuotePdf,
  getGetCompanyQueryKey,
  getGetManualQuoteQueryKey,
  getListQuotesQueryKey,
  useApproveAndSendManualProposal,
  useCreateManualQuote,
  useGetCompany,
  useGetManualQuote,
  useMarkManualQuoteDepositPaid,
  useResendManualProposalEmail,
  useUpdateManualQuote,
} from "@workspace/api-client-react";
import type { Quote, QuoteCreate, QuoteLineItemInput, QuoteUpdate } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Link, useLocation, useParams } from "wouter";
import {
  ArrowLeft,
  Check,
  CircleAlert,
  Download,
  FileText,
  Plus,
  Pencil,
  Save,
  Send,
  Trash2,
} from "lucide-react";
import { Badge } from "@workspace/memphis-bold/components/ui/badge";
import { Button } from "@workspace/memphis-bold/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@workspace/memphis-bold/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@workspace/memphis-bold/components/ui/dialog";
import { Input } from "@workspace/memphis-bold/components/ui/input";
import { Label } from "@workspace/memphis-bold/components/ui/label";
import { Skeleton } from "@workspace/memphis-bold/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@workspace/memphis-bold/components/ui/select";
import { Textarea } from "@workspace/memphis-bold/components/ui/textarea";
import { useToast } from "@workspace/memphis-bold/hooks/use-toast";
import { formatCurrency, formatDate } from "@/lib/utils";
import { manualQuoteErrorDescription } from "@/lib/manual-quote-errors";
import { useQuotePaymentAuthority, invoiceFromDepositConflict } from "@/hooks/use-quote-payment-authority";
import { QuoteDocumentPreview, SavedQuotePreviewLabel } from "@/components/quote-document-preview";
import { QuoteFlowActions } from "@/components/quote-flow-actions";
import { LinkedRecordHeader } from "@/components/linked-record-header";
import { displayText } from "@/lib/display-text";
import { JobQuotePrefill } from "@/components/job-quote-prefill";
import { parseIdParam, quoteDraftFromJob, withJobId } from "@/lib/quote-flow";
import { QuoteViewDetails } from "@/components/quote-view-details";
import { QuoteSecondaryActions } from "@/components/quote-secondary-actions";
import { DocumentLogoRestorationAction } from "@/components/document-logo-restoration-action";
import { resolveDocumentBranding } from "@/components/invoice-document";

type DraftLine = { description: string; quantity: string; unit: string; unitPrice: string };
type Draft = {
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  projectType: string;
  location: string;
  projectDescription: string;
  lineItems: DraftLine[];
  vatRate: string;
  notes: string;
  assumptions: string;
  termsAndConditions: string;
  depositType: "none" | "percentage" | "fixed";
  depositPercent: string;
  depositFixed: string;
};

const blankLine = (): DraftLine => ({ description: "", quantity: "1", unit: "", unitPrice: "" });
const blankDraft = (): Draft => ({
  customerName: "",
  customerEmail: "",
  customerPhone: "",
  projectType: "",
  location: "",
  projectDescription: "",
  lineItems: [blankLine()],
  vatRate: "20",
  notes: "",
  assumptions: "",
  termsAndConditions: "",
  depositType: "none",
  depositPercent: "",
  depositFixed: "",
});

const statusText: Record<string, string> = {
  draft: "Draft",
  sent: "Issued",
  accepted: "Accepted",
  declined: "Declined",
  deposit_awaiting_payment: "Deposit due",
  deposit_paid: "Deposit paid",
};

function toDraft(quote: Quote): Draft {
  return {
    customerName: displayText(quote.customerName),
    customerEmail: displayText(quote.emailRecipient),
    customerPhone: displayText(quote.customerPhone),
    projectType: displayText(quote.projectType),
    location: displayText(quote.location),
    projectDescription: displayText(quote.projectDescription),
    lineItems: quote.lineItems?.map((line) => ({
      description: line.description,
      quantity: String(line.quantity),
      unit: line.unit ?? "",
      unitPrice: String(line.unitPrice),
    })) ?? [blankLine()],
    vatRate: String(quote.vatRate ?? 20),
    notes: displayText(quote.notes),
    assumptions: displayText(quote.assumptions),
    termsAndConditions: displayText(quote.termsAndConditions),
    depositType: (quote.depositType === "percentage" || quote.depositType === "fixed" ? quote.depositType : "none"),
    depositPercent: quote.depositPercent == null ? "" : String(quote.depositPercent),
    depositFixed: quote.depositFixed == null ? "" : String(quote.depositFixed),
  };
}

export default function ManualQuoteEditor() {
  const params = useParams();
  const isNew = !params.id || params.id === "new";
  const id = Number(params.id);
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Draft>(blankDraft);
  const [editing, setEditing] = useState(false);
  const editable = isNew || editing;
  const [depositDialogOpen, setDepositDialogOpen] = useState(false);
  const [depositAmount, setDepositAmount] = useState("");
  const [downloading, setDownloading] = useState(false);
  const initializedForId = useRef<number | null>(null);
  const validId = Number.isFinite(id) && id > 0;
  // /quotes/new?jobId=ID — link the new quote to an existing standalone job (initial create only).
  const jobIdParam = useMemo(
    () => (isNew && typeof window !== "undefined" ? parseIdParam(new URLSearchParams(window.location.search).get("jobId")) : null),
    [isNew],
  );

  const { data: quote, isLoading, isError, refetch } = useGetManualQuote(id, {
    query: { enabled: !isNew && validId, queryKey: getGetManualQuoteQueryKey(id) },
  });
  const { data: company } = useGetCompany({ query: { queryKey: getGetCompanyQueryKey() } });
  const savedBranding = quote
    ? resolveDocumentBranding(company ?? {}, quote.brandingSnapshot) as { logoUrl?: string | null }
    : null;
  const shouldRestoreLogo = Boolean(
    quote && company?.logoUrl && savedBranding?.logoUrl !== company.logoUrl,
  );
  const payment = useQuotePaymentAuthority(quote);

  useEffect(() => {
    if (!isNew && quote && initializedForId.current !== id) {
      initializedForId.current = id;
      setDraft(toDraft(quote));
    }
  }, [id, isNew, quote]);

  const lineSubtotal = useMemo(
    () => Math.round(draft.lineItems.reduce((sum, line) => {
      const lineTotal = (Number(line.quantity) || 0) * (Number(line.unitPrice) || 0);
      return sum + Math.round(lineTotal * 100) / 100;
    }, 0) * 100) / 100,
    [draft.lineItems],
  );
  const vatAmount = Math.round(lineSubtotal * (Number(draft.vatRate) || 0)) / 100;
  const total = Math.round((lineSubtotal + vatAmount) * 100) / 100;
  const depositAmountDue = draft.depositType === "percentage"
    ? Math.round(total * (Number(draft.depositPercent) || 0)) / 100
    : draft.depositType === "fixed" ? Math.min(Number(draft.depositFixed) || 0, total) : 0;

  function update<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  function setLine(index: number, key: keyof DraftLine, value: string) {
    setDraft((current) => ({
      ...current,
      lineItems: current.lineItems.map((line, lineIndex) => lineIndex === index ? { ...line, [key]: value } : line),
    }));
  }

  function buildPayload(): QuoteCreate {
    const lineItems: QuoteLineItemInput[] = draft.lineItems
      .filter((line) => line.description.trim())
      .map((line) => ({
        description: line.description.trim(),
        quantity: Number(line.quantity),
        ...(line.unit.trim() ? { unit: line.unit.trim() } : {}),
        unitPrice: Number(line.unitPrice),
      }));

    return {
      customerName: draft.customerName.trim(),
      ...(draft.customerEmail.trim() ? { customerEmail: draft.customerEmail.trim() } : {}),
      ...(draft.customerPhone.trim() ? { customerPhone: draft.customerPhone.trim() } : {}),
      ...(draft.projectType.trim() ? { projectType: draft.projectType.trim() } : {}),
      ...(draft.location.trim() ? { location: draft.location.trim() } : {}),
      ...(draft.projectDescription.trim() ? { projectDescription: draft.projectDescription.trim() } : {}),
      lineItems,
      vatRate: Number(draft.vatRate),
      ...(draft.notes.trim() ? { notes: draft.notes.trim() } : {}),
      ...(draft.assumptions.trim() ? { assumptions: draft.assumptions.trim() } : {}),
      ...(draft.termsAndConditions.trim() ? { termsAndConditions: draft.termsAndConditions.trim() } : {}),
      depositType: draft.depositType,
      ...(draft.depositType === "percentage" ? { depositPercent: Number(draft.depositPercent) } : {}),
      ...(draft.depositType === "fixed" ? { depositFixed: Number(draft.depositFixed) } : {}),
    };
  }

  function buildUpdate(): QuoteUpdate {
    const payload = buildPayload();
    return {
      ...payload,
      customerDetails: [draft.customerName, draft.customerEmail, draft.customerPhone].filter(Boolean).join("\n"),
      materialsAllowance: 0,
      labourAllowance: lineSubtotal,
      estimatedTotal: lineSubtotal,
      vatAmount,
      totalWithVat: total,
    };
  }

  function updateQuoteCache(data: NonNullable<typeof quote>) {
    queryClient.setQueryData(getGetManualQuoteQueryKey(data.id), data);
    queryClient.invalidateQueries({ queryKey: getGetManualQuoteQueryKey(data.id) });
    queryClient.invalidateQueries({ queryKey: getListQuotesQueryKey() });
  }

  const createQuote = useCreateManualQuote({
    mutation: {
      onSuccess: (created) => {
        updateQuoteCache(created);
        toast({ title: "Quote saved" });
        navigate(`/quotes/manual/${created.id}`);
      },
      onError: (error) => toast({ title: "Could not create quote", description: manualQuoteErrorDescription(error), variant: "destructive" }),
    },
  });

  const saveQuote = useUpdateManualQuote({
    mutation: {
      onSuccess: (updated) => {
        updateQuoteCache(updated);
        setDraft(toDraft(updated));
        setEditing(false);
        toast({ title: "Quote saved", description: "Your changes are up to date." });
      },
      onError: (error) => toast({ title: "Could not save quote", description: manualQuoteErrorDescription(error), variant: "destructive" }),
    },
  });

  const sendProposal = useApproveAndSendManualProposal({
    mutation: {
      onSuccess: (updated) => {
        updateQuoteCache(updated);
        toast({
          title: updated.emailDeliveryStatus === "sent" ? "Quote issued" : "Quote prepared",
          description: updated.emailDeliveryStatus === "sent"
            ? "The proposal link and PDF were emailed to the customer."
            : updated.emailError ?? (updated.emailDeliveryStatus === "no_recipient"
              ? "No customer email is saved. Add an email address and issue again."
              : updated.emailDeliveryStatus === "not_configured"
                ? "Email is not configured. The customer proposal is ready to share."
                : "The customer proposal is ready. Check email delivery status."),
          variant: updated.emailDeliveryStatus === "sent" ? "default" : "destructive",
        });
      },
      onError: () => toast({ title: "Could not issue quote", variant: "destructive" }),
    },
  });

  const resendProposal = useResendManualProposalEmail({
    mutation: {
      onSuccess: (updated) => {
        updateQuoteCache(updated);
        toast({
          title: updated.emailDeliveryStatus === "sent" ? "Proposal email resent" : "Proposal not sent",
          description: updated.emailDeliveryStatus === "sent" ? "The email provider accepted the proposal for sending again." : updated.emailError ?? "Check the saved recipient and email delivery settings.",
          variant: updated.emailDeliveryStatus === "sent" ? "default" : "destructive",
        });
      },
      onError: () => toast({ title: "Could not resend proposal", variant: "destructive" }),
    },
  });

  const markDepositPaid = useMarkManualQuoteDepositPaid({
    mutation: {
      onSuccess: (updated) => {
        updateQuoteCache(updated);
        queryClient.invalidateQueries({ queryKey: ["/api/jobs"] });
        setDepositDialogOpen(false);
        toast({ title: "Deposit recorded", description: "The quote now shows the deposit as paid." });
      },
      onError: (error) => {
        const invoiceId = invoiceFromDepositConflict(error);
        if (invoiceId) { setDepositDialogOpen(false); navigate(`/invoices/${invoiceId}`); return; }
        toast({ title: "Could not record deposit", description: "Review the linked job invoices and the agreed deposit before retrying.", variant: "destructive" });
      },
    },
  });

  async function handleSave() {
    const payload = buildPayload();
    if (!payload.customerName) {
      toast({ title: "Customer name required", description: "Add a customer before saving.", variant: "destructive" });
      return;
    }
    if (!payload.lineItems.length || payload.lineItems.some((line) => line.quantity <= 0 || line.unitPrice < 0)) {
      toast({ title: "Check the quote items", description: "Add at least one item with a positive quantity and valid price.", variant: "destructive" });
      return;
    }
    if (
      (draft.depositType === "percentage" && !draft.depositPercent.trim()) ||
      (draft.depositType === "fixed" && !draft.depositFixed.trim())
    ) {
      toast({ title: "Complete the deposit amount", description: "Enter the percentage or fixed amount for this deposit.", variant: "destructive" });
      return;
    }
    if (isNew) createQuote.mutate({ data: withJobId(payload, jobIdParam) });
    else if (validId) saveQuote.mutate({ id, data: buildUpdate() });
  }

  async function handleIssue() {
    if (!validId || !quote) return;
    if (saveQuote.isPending || sendProposal.isPending) return;
    const payload = buildPayload();
    if (!payload.customerName || !payload.lineItems.length || payload.lineItems.some((line) => line.quantity <= 0 || line.unitPrice < 0)) {
      toast({ title: "Complete the quote before issuing", description: "Add a customer name and at least one valid line item.", variant: "destructive" });
      return;
    }
    try {
      if (editable) await saveQuote.mutateAsync({ id, data: buildUpdate() });
      sendProposal.mutate({ id });
    } catch {
      toast({ title: "Save the quote before issuing it", variant: "destructive" });
    }
  }

  async function handleDownload() {
    if (!validId) return;
    setDownloading(true);
    try {
      if (editable) await saveQuote.mutateAsync({ id, data: buildUpdate() });
      const blob = await downloadManualQuotePdf(id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `Quote-${id}.pdf`;
      link.rel = "noopener";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast({ title: "Quote PDF downloaded" });
    } catch {
      toast({ title: "Could not download quote PDF", variant: "destructive" });
    } finally {
      setDownloading(false);
    }
  }

  async function handleResend() {
    if (!validId || !quote) return;
    try {
      if (editable) await saveQuote.mutateAsync({ id, data: buildUpdate() });
      resendProposal.mutate({ id });
    } catch {
      toast({ title: "Save the quote before resending", variant: "destructive" });
    }
  }

  if (!isNew && isLoading) {
    return <div className="mx-auto max-w-6xl space-y-4 pb-12"><Skeleton className="h-16 w-full" /><Skeleton className="h-96 w-full" /></div>;
  }

  if (!isNew && (!validId || isError || !quote)) {
    return (
      <Card className="mx-auto max-w-2xl">
        <CardContent className="space-y-4 p-8 text-center">
          <CircleAlert className="mx-auto size-8 text-destructive" />
          <h1 className="text-xl font-bold">Quote could not be loaded</h1>
          <p className="text-muted-foreground">The quote may have been removed or the connection may have failed.</p>
          <div className="flex justify-center gap-2">
            {validId && <Button onClick={() => refetch()} variant="outline">Try again</Button>}
            <Button asChild><Link href="/quotes">Back to quotes</Link></Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  const isSaving = createQuote.isPending || saveQuote.isPending;
  const isAccepted = quote?.proposalStatus === "accepted" || quote?.proposalStatus === "deposit_paid";
  const needsDeposit = Number(quote?.depositAmount ?? 0) > 0 &&
    !quote?.depositPaidAt &&
    (quote?.proposalStatus === "accepted" || quote?.proposalStatus === "deposit_awaiting_payment");
  const proposalHref = quote?.proposalToken ? `${(import.meta.env.BASE_URL ?? "").replace(/\/$/, "")}/proposal/${quote.proposalToken}` : "";
  const emailStatus = quote?.emailDeliveryStatus;

  return (
    <main className="mx-auto w-full min-w-0 max-w-6xl space-y-6 pb-16">
      {quote && <LinkedRecordHeader current={{ kind: "quote", id: quote.id }} customer={quote.customerName ?? undefined} project={quote.projectType ?? undefined} location={quote.location} sourceQuote={quote} />}
      <div className="flex flex-col gap-4 border-b border-border pb-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <Button asChild variant="outline" size="icon" className="min-h-11 min-w-11" aria-label="Back to quotes">
            <Link href="/quotes"><ArrowLeft className="size-4" /></Link>
          </Button>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-bold">{isNew ? "New manual quote" : `${editing ? "Edit" : "View"} Quote #${id}`}</h1>
              {quote && <Badge variant={isAccepted ? "default" : quote.proposalStatus === "declined" ? "destructive" : "secondary"}>{statusText[quote.proposalStatus] ?? quote.proposalStatus}</Badge>}
            </div>
            {isNew && jobIdParam && (
              <>
                <JobQuotePrefill jobId={jobIdParam} onLoad={(job) => setDraft((d) => ({ ...d, ...quoteDraftFromJob(job) }))} />
                <Link href={`/jobs/${jobIdParam}`} className="mt-1 inline-block text-sm font-semibold text-primary hover:underline" data-testid="link-quote-source-job">
                  For job #{jobIdParam}
                </Link>
              </>
            )}
            <p className="mt-1 text-sm text-muted-foreground">
              {quote ? `Updated ${formatDate(quote.updatedAt)}` : "Build a clear, customer-ready price and issue it when you are ready."}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {!isNew && !editing && <Button variant="outline" className="min-h-11" onClick={() => { setDraft(toDraft(quote!)); setEditing(true); }}>
            <Pencil className="mr-2 size-4" />Edit Quote
          </Button>}
          {!isNew && editing && <Button variant="outline" className="min-h-11" onClick={handleSave} disabled={isSaving}>
            <Save className="mr-2 size-4" />{isSaving ? "Saving…" : "Save quote"}
          </Button>}
          {!isNew && editing && <Button variant="ghost" className="min-h-11" disabled={isSaving} onClick={() => { setDraft(toDraft(quote!)); setEditing(false); }}>Cancel</Button>}
          {quote && <QuoteSecondaryActions>
          {quote && (
            <Button variant="outline" onClick={handleDownload} disabled={downloading || saveQuote.isPending}>
              <Download className="mr-2 size-4" />{downloading ? "Preparing PDF…" : "Download PDF"}
            </Button>
          )}
          {shouldRestoreLogo && quote && (
            <DocumentLogoRestorationAction
              documentId={quote.id}
              documentType="Quotation"
              documentReference={`QUOTE-${quote.id}`}
              customerName={quote.customerName ?? ""}
              companyName={company?.name ?? "your company"}
              issued={quote.proposalStatus !== "draft" || quote.status !== "draft"}
              onRestored={() => {
                queryClient.invalidateQueries({ queryKey: getGetManualQuoteQueryKey(id) });
              }}
            />
          )}
          {quote && (quote.proposalToken ? (
            <Button variant="secondary" onClick={handleResend} disabled={resendProposal.isPending || saveQuote.isPending}>
              <Send className="mr-2 size-4" />{resendProposal.isPending || saveQuote.isPending ? "Resending…" : "Resend"}
            </Button>
          ) : (
            <Button onClick={handleIssue} disabled={saveQuote.isPending || sendProposal.isPending}>
              <Send className="mr-2 size-4" />{sendProposal.isPending ? "Issuing…" : "Issue quote"}
            </Button>
          ))}
          </QuoteSecondaryActions>}
          {isNew && <Button onClick={handleSave} disabled={isSaving}><Plus className="mr-2 size-4" />{createQuote.isPending ? "Creating…" : "Create quote"}</Button>}
        </div>
      </div>

      {quote && (
        <Card className="border-primary">
          <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="font-semibold">Proposal and delivery</p>
              <p className="text-sm text-muted-foreground">
                {emailStatus === "sent" ? `Email sent to ${quote.emailRecipient ?? "customer"}` :
                  emailStatus === "no_recipient" ? "No recipient email on file" :
                    emailStatus === "not_configured" ? "Email delivery is not configured" :
                      emailStatus === "failed" ? "Last email delivery failed" : "Not issued to the customer yet"}
                {quote.emailSentAt ? ` · ${formatDate(quote.emailSentAt)}` : ""}
              </p>
              {emailStatus !== "sent" && quote.emailError && (
                <p className="text-sm text-muted-foreground">{quote.emailError}</p>
              )}
            </div>
            {proposalHref && (
              <Button asChild variant="outline">
                <a href={proposalHref} target="_blank" rel="noreferrer"><FileText className="mr-2 size-4" />Open customer proposal</a>
              </Button>
            )}
          </CardContent>
        </Card>
      )}

      <div className="grid min-w-0 grid-cols-1 items-start gap-8 xl:grid-cols-2">
        <div className="min-w-0 space-y-6">
          {!editable && quote && <QuoteViewDetails quote={quote} />}
          {editable && <>
          <Card>
            <CardHeader><CardTitle>Customer and project</CardTitle></CardHeader>
            <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="Customer name" required><Input data-testid="input-customer-name" value={draft.customerName} onChange={(event) => update("customerName", event.target.value)} placeholder="e.g. Alex Morgan" /></Field>
              <Field label="Email address"><Input data-testid="input-customer-email" type="email" value={draft.customerEmail} onChange={(event) => update("customerEmail", event.target.value)} placeholder="alex@example.co.uk" /></Field>
              <Field label="Phone number"><Input data-testid="input-customer-phone" type="tel" value={draft.customerPhone} onChange={(event) => update("customerPhone", event.target.value)} placeholder="07..." /></Field>
              <Field label="Project type"><Input data-testid="input-project-type" value={draft.projectType} onChange={(event) => update("projectType", event.target.value)} placeholder="e.g. Bathroom fitting" /></Field>
              <Field label="Location"><Input data-testid="input-location" value={draft.location} onChange={(event) => update("location", event.target.value)} placeholder="Town or postcode" /></Field>
              <div className="sm:col-span-2">
                <Field label="Description of work"><Textarea data-testid="input-project-description" rows={3} value={draft.projectDescription} onChange={(event) => update("projectDescription", event.target.value)} placeholder="Describe the work this price covers." /></Field>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex-row items-center justify-between space-y-0">
              <CardTitle>Price breakdown</CardTitle>
              <Button variant="outline" size="sm" onClick={() => update("lineItems", [...draft.lineItems, blankLine()])}>
                <Plus className="mr-2 size-4" />Add item
              </Button>
            </CardHeader>
            <CardContent className="space-y-4">
              {draft.lineItems.map((line, index) => (
                <div key={index} className="grid grid-cols-1 items-end gap-3 border-b border-border pb-4 sm:grid-cols-12" data-testid={`row-quote-item-${index}`}>
                  <div className="sm:col-span-5"><Field label="Description" required><Input data-testid={`input-item-description-${index}`} value={line.description} onChange={(event) => setLine(index, "description", event.target.value)} placeholder="Work or material" /></Field></div>
                  <div className="sm:col-span-2"><Field label="Qty"><Input data-testid={`input-item-quantity-${index}`} type="number" min="0.01" step="0.01" value={line.quantity} onChange={(event) => setLine(index, "quantity", event.target.value)} /></Field></div>
                  <div className="sm:col-span-2"><Field label="Unit"><Input data-testid={`input-item-unit-${index}`} value={line.unit} onChange={(event) => setLine(index, "unit", event.target.value)} placeholder="hours" /></Field></div>
                  <div className="sm:col-span-2"><Field label="Price each"><Input data-testid={`input-item-unit-price-${index}`} type="number" min="0" step="0.01" value={line.unitPrice} onChange={(event) => setLine(index, "unitPrice", event.target.value)} placeholder="0.00" /></Field></div>
                  <div className="flex items-center justify-between gap-2 sm:col-span-1 sm:justify-end">
                    <span className="text-sm font-semibold">{formatCurrency((Number(line.quantity) || 0) * (Number(line.unitPrice) || 0))}</span>
                    <Button variant="ghost" size="icon" className="min-h-11 min-w-11" aria-label={`Remove item ${index + 1}`} onClick={() => update("lineItems", draft.lineItems.length > 1 ? draft.lineItems.filter((_, lineIndex) => lineIndex !== index) : [blankLine()])}>
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                </div>
              ))}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label>VAT rate</Label>
                  <Select value={draft.vatRate} onValueChange={(value) => update("vatRate", value)}>
                    <SelectTrigger data-testid="select-vat-rate"><SelectValue /></SelectTrigger>
                    <SelectContent><SelectItem value="0">0%</SelectItem><SelectItem value="5">5%</SelectItem><SelectItem value="20">20%</SelectItem></SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label>Deposit</Label>
                  <Select value={draft.depositType} onValueChange={(value) => update("depositType", value as Draft["depositType"])}>
                    <SelectTrigger data-testid="select-deposit-type"><SelectValue /></SelectTrigger>
                    <SelectContent><SelectItem value="none">No deposit</SelectItem><SelectItem value="percentage">Percentage</SelectItem><SelectItem value="fixed">Fixed amount</SelectItem></SelectContent>
                  </Select>
                </div>
                {draft.depositType === "percentage" && <Field label="Deposit percentage"><Input type="number" min="0" max="100" step="1" value={draft.depositPercent} onChange={(event) => update("depositPercent", event.target.value)} placeholder="e.g. 25" /></Field>}
                {draft.depositType === "fixed" && <Field label="Deposit amount (£)"><Input type="number" min="0" step="0.01" value={draft.depositFixed} onChange={(event) => update("depositFixed", event.target.value)} placeholder="0.00" /></Field>}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle>Customer-ready details</CardTitle></CardHeader>
            <CardContent className="grid gap-4">
              <Field label="Notes"><Textarea rows={3} value={draft.notes} onChange={(event) => update("notes", event.target.value)} placeholder="Timescale, access arrangements or other useful notes." /></Field>
              <Field label="Assumptions and exclusions"><Textarea rows={3} value={draft.assumptions} onChange={(event) => update("assumptions", event.target.value)} placeholder="Clarify what is or is not included." /></Field>
              <Field label="Terms and conditions"><Textarea rows={3} value={draft.termsAndConditions} onChange={(event) => update("termsAndConditions", event.target.value)} placeholder="Payment terms and quote validity." /></Field>
            </CardContent>
          </Card>
          </>}
        <div className="space-y-4">
          {editable && (
          <Card>
            <CardHeader><CardTitle>Quote total</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              <SummaryRow label="Subtotal" value={formatCurrency(lineSubtotal)} />
              <SummaryRow label={`VAT (${Number(draft.vatRate) || 0}%)`} value={formatCurrency(vatAmount)} />
              <div className="border-t border-border pt-3">
                <SummaryRow label="Total including VAT" value={formatCurrency(total)} strong />
              </div>
              {draft.depositType !== "none" && <SummaryRow label="Deposit due" value={formatCurrency(depositAmountDue)} />}
              <p className="border-t border-border pt-3 text-xs text-muted-foreground">Check the customer, line items and VAT before issuing. You can save changes at any time.</p>
              <Button className="w-full" onClick={handleSave} disabled={isSaving}>
                <Save className="mr-2 size-4" />{isSaving ? "Saving…" : "Save quote"}
              </Button>
            </CardContent>
          </Card>
          )}
          {quote && (
            <Card>
              <CardHeader><CardTitle>Next steps</CardTitle></CardHeader>
              <CardContent className="space-y-3">
                <QuoteSecondaryActions>
                <QuoteFlowActions quote={quote} layout="stack" />
                {(needsDeposit || payment.invoice) && (
                  <Button className="w-full" variant="secondary" disabled={payment.blocked} onClick={() => {
                    if (payment.invoice) { navigate(`/invoices/${payment.invoice.id}`); return; }
                    setDepositAmount(Number(quote.depositAmount ?? 0).toFixed(2)); setDepositDialogOpen(true);
                  }}>
                    <Check className="mr-2 size-4" />{payment.invoice ? "Manage Invoice payment" : "Record deposit paid"}
                  </Button>
                )}
                {payment.ambiguous && <p className="text-sm text-muted-foreground">Review the linked job invoices before recording payment.</p>}
                {payment.invoice && <p className="text-sm text-muted-foreground">Invoice payment: {payment.status}. Payments are managed on the linked Invoice.</p>}
                {!payment.invoice && quote.depositPaidAt && <p className="text-sm text-muted-foreground">Deposit recorded: {formatCurrency(Number(quote.depositPaidAmount ?? quote.depositAmount ?? 0))}</p>}
                </QuoteSecondaryActions>
              </CardContent>
            </Card>
          )}
        </div>
        </div>

        <aside className="min-w-0 space-y-3 overflow-x-auto xl:sticky xl:top-4">
          <SavedQuotePreviewLabel />
          {quote ? (
            <QuoteDocumentPreview quote={quote} company={company} />
          ) : (
            <Card>
              <CardContent className="space-y-2 p-8 text-center">
                <FileText className="mx-auto size-8 text-muted-foreground" />
                <p className="font-semibold">No saved quote yet</p>
                <p className="text-sm text-muted-foreground">Create the quote to see the customer-ready document here.</p>
              </CardContent>
            </Card>
          )}
        </aside>
      </div>

      <Dialog open={depositDialogOpen} onOpenChange={setDepositDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Record deposit payment</DialogTitle>
            <DialogDescription>Enter the amount received from {quote?.customerName ?? "the customer"}.</DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            <Label htmlFor="deposit-paid-amount">Amount received (£)</Label>
            <Input id="deposit-paid-amount" data-testid="input-deposit-paid-amount" type="number" min="0.01" step="0.01" value={depositAmount} onChange={(event) => setDepositAmount(event.target.value)} />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDepositDialogOpen(false)}>Cancel</Button>
            <Button onClick={() => markDepositPaid.mutate({ id, data: { amount: Number(depositAmount) } })} disabled={!Number(depositAmount) || markDepositPaid.isPending}>
              {markDepositPaid.isPending ? "Recording…" : "Confirm payment"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </main>
  );
}

function Field({ label, required, children }: { label: string; required?: boolean; children: ReactNode }) {
  return <div className="space-y-2"><Label>{label}{required ? " *" : ""}</Label>{children}</div>;
}

function SummaryRow({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return <div className={`flex items-center justify-between gap-3 ${strong ? "text-lg font-bold" : "text-sm"}`}><span className={strong ? "" : "text-muted-foreground"}>{label}</span><span data-testid={`value-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`}>{value}</span></div>;
}
