import React from "react";
import type { Quote } from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { displayText } from "@/lib/display-text";
import { formatCurrency } from "@/lib/utils";
import { useQuotePaymentAuthority } from "@/hooks/use-quote-payment-authority";

/** Saved record only: never read unsaved editor state or create a second Quote. */
export function QuoteViewDetails({ quote, customer, location, project }: {
  quote: Quote; customer?: string | null; location?: string | null; project?: string | null;
}) {
  const payment = useQuotePaymentAuthority(quote);
  const fields = [
    ["Customer", quote.customerDetails || customer || quote.customerName],
    ["Project", project || quote.projectType],
    ["Location", location || quote.location],
    ["Description / measurements / specification", quote.projectDescription],
    ["Notes / specification", quote.notes],
    ["Assumptions and exclusions", quote.assumptions],
    ["Terms and conditions", quote.termsAndConditions],
  ];
  return <div className="min-w-0 space-y-5" data-testid="quote-read-only">
    <Card>
      <CardHeader><CardTitle>Quote details</CardTitle></CardHeader>
      <CardContent><dl className="space-y-4">
        {fields.map(([label, value]) => displayText(value) ? <div key={label} className="min-w-0">
          <dt className="text-xs font-semibold text-muted-foreground">{label}</dt>
          <dd className="mt-1 whitespace-pre-wrap break-words text-sm">{displayText(value)}</dd>
        </div> : null)}
      </dl></CardContent>
    </Card>
    <Card>
      <CardHeader><CardTitle>Price breakdown</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        {(quote.lineItems ?? []).map((line, index) => <div key={index} className="flex min-w-0 flex-wrap justify-between gap-2 border-b border-border pb-3 text-sm">
          <div className="min-w-0 flex-1 break-words"><p className="whitespace-pre-wrap">{line.description}</p><p className="text-xs text-muted-foreground">{line.quantity} {line.unit} × {formatCurrency(Number(line.unitPrice))}</p></div>
          <span>{formatCurrency(Number(line.lineTotal ?? line.quantity * line.unitPrice))}</span>
        </div>)}
        <Value label="Subtotal" value={quote.estimatedTotal} />
        <Value label="VAT" value={quote.vatAmount} />
        <Value label="Total" value={quote.totalWithVat} />
        {Number(quote.depositAmount) > 0 && <Value label="Deposit required" value={quote.depositAmount} />}
        <p className="text-sm" data-testid="quote-payment-state">
          {payment.blocked ? "Checking payment status…" : payment.invoice
            ? `Invoice payment: ${payment.status}. Payments are managed on the linked Invoice.`
            : quote.depositPaidAt ? `Deposit received: ${formatCurrency(Number(quote.depositPaidAmount ?? quote.depositAmount))}`
              : Number(quote.depositAmount) > 0 ? "Deposit not yet received" : "No deposit required"}
        </p>
      </CardContent>
    </Card>
  </div>;
}

function Value({ label, value }: { label: string; value?: number | null }) {
  return <div className="flex justify-between gap-3 text-sm"><span>{label}</span><span className="font-semibold">{formatCurrency(Number(value ?? 0))}</span></div>;
}
