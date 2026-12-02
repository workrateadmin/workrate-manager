/**
 * QuoteDocumentPreview — authenticated, saved-quote preview.
 * Reuses the existing invoice document shell and DocumentBrandHeader.
 */
import { DocumentBrandHeader, resolveDocumentBranding } from "@/components/invoice-document";
import type { BrandingData } from "@/components/invoice-document";
import { formatDate } from "@/lib/utils";

export interface SavedQuoteLine {
  description: string;
  quantity: number | string;
  unit?: string | null;
  unitPrice: number | string;
  lineTotal: number | string;
}

export interface SavedQuoteForPreview {
  id: number;
  enquiryId: number | null;
  customerDetails?: string | null;
  projectDescription?: string | null;
  lineItems?: SavedQuoteLine[] | null;
  estimatedTotal: number | string;
  materialsAllowance?: number | string | null;
  labourAllowance?: number | string | null;
  vatRate?: number | string | null;
  vatAmount: number | string;
  totalWithVat: number | string;
  brandingSnapshot?: string | null;
  depositType?: string | null;
  depositPercent?: number | string | null;
  depositAmount?: number | string | null;
  depositPaidAmount?: number | string | null;
  remainingBalance?: number | string | null;
  notes?: string | null;
  assumptions?: string | null;
  termsAndConditions?: string | null;
  status: string;
  proposalStatus?: string | null;
  createdAt: string;
  updatedAt: string;
}

function fmt(n: number | string | null | undefined): string {
  return `£${Number(n ?? 0).toFixed(2)}`;
}

export function QuoteDocumentPreview({ quote, company }: {
  quote: SavedQuoteForPreview;
  company: BrandingData | null | undefined;
}) {
  const b = resolveDocumentBranding(company, quote.brandingSnapshot);
  const isCustom = (b.documentMode ?? "workrate") === "custom";
  const accentColour = isCustom && b.brandColourSecondary ? b.brandColourSecondary : "#0d9488";
  const isProposal = Boolean(quote.proposalStatus && quote.proposalStatus !== "draft");
  const title = isProposal ? "PROPOSAL" : "QUOTE";
  const reference = quote.enquiryId != null ? `ENQ-${quote.enquiryId}` : `QUOTE-${quote.id}`;

  const lines = Array.isArray(quote.lineItems) ? quote.lineItems.filter((l) => l && l.description) : [];
  const subtotal = Number(quote.estimatedTotal ?? 0);
  const vatAmount = Number(quote.vatAmount ?? 0);
  const total = Number(quote.totalWithVat ?? 0);
  const vatRate = quote.vatRate != null
    ? Number(quote.vatRate)
    : subtotal > 0 ? Math.round((vatAmount / subtotal) * 100) : 0;
  const depositAmount = Number(quote.depositAmount ?? 0);
  const hasDeposit = depositAmount > 0;
  const depositReceived = Number(quote.depositPaidAmount ?? 0) > 0;
  const remaining = quote.remainingBalance != null ? Number(quote.remainingBalance) : total - depositAmount;
  const paymentInstructions = hasDeposit
    ? (depositReceived ? b.bankPaymentDetails : b.depositPaymentInstructions || b.bankPaymentDetails)
    : null;
  const terms = quote.termsAndConditions || (isCustom ? b.termsAndConditions : null);
  const footerText = isCustom && b.quoteFooter
    ? b.quoteFooter
    : "This quote is based on the information provided. Thank you for the opportunity to quote.";

  return (
    <div className="print-doc" data-testid="quote-document-preview">
      <div
        className="bg-white text-gray-900 rounded-2xl shadow-xl border border-gray-200 overflow-hidden font-sans"
        style={{ fontFamily: "'Inter', system-ui, sans-serif" }}
      >
        <DocumentBrandHeader branding={b} title={title} reference={reference} />

        <div className="px-10 py-5 grid grid-cols-2 gap-6 border-b border-gray-100 bg-gray-50">
          <div>
            <p className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1">Prepared For</p>
            <p className="text-sm font-semibold text-gray-800 whitespace-pre-line">{quote.customerDetails || "—"}</p>
          </div>
          <div className="text-right">
            <p className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1">Quote Date</p>
            <p className="text-sm font-semibold">{formatDate(quote.updatedAt || quote.createdAt)}</p>
          </div>
        </div>

        {quote.projectDescription && (
          <div className="px-10 py-4 border-b border-gray-100">
            <p className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1">Description</p>
            <p className="text-sm text-gray-700 whitespace-pre-wrap">{quote.projectDescription}</p>
          </div>
        )}

        <div className="px-10 py-6">
          {lines.length > 0 ? (
            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="border-b-2 border-gray-200">
                  <th className="text-left pb-2 text-[10px] font-bold uppercase tracking-wider text-gray-500 pr-4">Description</th>
                  <th className="text-center pb-2 text-[10px] font-bold uppercase tracking-wider text-gray-500 w-12">Qty</th>
                  <th className="text-left pb-2 text-[10px] font-bold uppercase tracking-wider text-gray-500 w-16">Unit</th>
                  <th className="text-right pb-2 text-[10px] font-bold uppercase tracking-wider text-gray-500 w-20">Unit Price</th>
                  <th className="text-right pb-2 text-[10px] font-bold uppercase tracking-wider text-gray-500 w-20">Total</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line, i) => (
                  <tr key={i} className="border-b border-gray-100">
                    <td className="py-2.5 pr-4 text-gray-800 font-medium whitespace-pre-wrap">{line.description}</td>
                    <td className="py-2.5 text-center text-gray-600">{line.quantity ?? "—"}</td>
                    <td className="py-2.5 text-gray-400 text-xs">{line.unit || "—"}</td>
                    <td className="py-2.5 text-right text-gray-600">{fmt(line.unitPrice)}</td>
                    <td className="py-2.5 text-right font-semibold">{fmt(line.lineTotal)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="text-sm text-gray-600">
              <div className="flex justify-between py-2 border-b border-gray-100">
                <span className="font-medium">Works as described</span>
                <span className="font-semibold">{fmt(subtotal)}</span>
              </div>
            </div>
          )}

          <div className="mt-4 ml-auto max-w-xs space-y-1.5 text-sm">
            <div className="flex justify-between text-gray-600"><span>Subtotal</span><span>{fmt(subtotal)}</span></div>
            <div className="flex justify-between text-gray-500"><span>VAT ({vatRate}%)</span><span>{fmt(vatAmount)}</span></div>
            <div className="flex justify-between font-black text-base pt-2 border-t-2 border-gray-900">
              <span>Total</span><span>{fmt(total)}</span>
            </div>
            {hasDeposit && (
              <div className="mt-3 rounded-lg border border-teal-200 bg-teal-50 p-3 space-y-1.5">
                <div className="flex justify-between font-bold text-teal-900">
                  <span>
                    {depositReceived ? "Deposit received" : "Deposit on acceptance"}
                    {quote.depositType === "percentage" && quote.depositPercent ? ` (${Number(quote.depositPercent)}%)` : ""}
                  </span>
                  <span>{fmt(depositReceived ? quote.depositPaidAmount : depositAmount)}</span>
                </div>
                <div className="flex justify-between text-xs font-semibold text-gray-600">
                  <span>Remaining balance</span><span>{fmt(remaining)}</span>
                </div>
              </div>
            )}
          </div>
        </div>

        {quote.notes && (
          <div className="px-10 py-4 border-t border-gray-100 bg-gray-50">
            <p className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1.5">Notes</p>
            <p className="text-xs text-gray-600 leading-relaxed whitespace-pre-line">{quote.notes}</p>
          </div>
        )}

        {quote.assumptions && (
          <div className="px-10 py-4 border-t border-gray-100">
            <p className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1.5">Assumptions & Exclusions</p>
            <p className="text-xs text-gray-600 leading-relaxed whitespace-pre-line">{quote.assumptions}</p>
          </div>
        )}

        {paymentInstructions && (
          <div className="px-10 py-4 border-t border-gray-100">
            <p className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1.5">Payment Details</p>
            <p className="text-xs text-gray-700 whitespace-pre-line leading-relaxed">{paymentInstructions}</p>
          </div>
        )}

        {isCustom && b.paymentTerms && (
          <div className="px-10 py-3 border-t border-gray-100">
            <p className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1">Payment Terms</p>
            <p className="text-xs text-gray-600">{b.paymentTerms}</p>
          </div>
        )}

        {terms && (
          <div className="px-10 py-3 border-t border-gray-100">
            <p className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mb-1">Terms & Conditions</p>
            <p className="text-xs text-gray-600 whitespace-pre-line">{terms}</p>
          </div>
        )}

        <div className="px-10 py-4 border-t" style={{ borderColor: accentColour + "33", backgroundColor: accentColour + "0d" }}>
          <p className="text-xs text-gray-500 text-center">{footerText}</p>
        </div>
      </div>
    </div>
  );
}

/** Label + save-to-refresh message shown above the preview. */
export function SavedQuotePreviewLabel() {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2" data-testid="text-saved-quote-preview">
      <p className="field-label">Saved quote preview</p>
      <p className="text-xs text-muted-foreground">Save your changes to refresh this preview.</p>
    </div>
  );
}
