import { CreateManualQuoteBody } from "@workspace/api-zod";
import type { quotesTable } from "@workspace/db";
import { normalizeManualQuoteLineItems, calculateManualQuoteTotals } from "./manual-quote-financials";
import { storeManualQuoteDetails } from "./manual-quote-storage";

/** One validated insert mapping for the editor and assistant. No production-only columns. */
export function manualQuoteDraftValues(input: unknown, ownerUserId: string): typeof quotesTable.$inferInsert {
  const body = CreateManualQuoteBody.parse(input);
  const customerName = body.customerName.trim();
  if (!customerName) throw new Error("Customer name is required.");
  if (body.depositType === "percentage" && body.depositPercent == null) throw new Error("Enter a deposit percentage.");
  if (body.depositType === "fixed" && body.depositFixed == null) throw new Error("Enter a fixed deposit amount.");
  const lines = normalizeManualQuoteLineItems(body.lineItems);
  const totals = calculateManualQuoteTotals(lines, body.vatRate);
  const email = body.customerEmail?.trim() || null;
  const phone = body.customerPhone?.trim() || null;
  return {
    ownerUserId, documentType: "quote", enquiryId: null,
    brandingSnapshot: storeManualQuoteDetails(null, {
      customerName, customerPhone: phone, projectType: body.projectType?.trim() || null,
      location: body.location?.trim() || null, termsAndConditions: body.termsAndConditions?.trim() || null,
    }),
    customerDetails: [customerName, email, phone].filter(Boolean).join("\n"), emailRecipient: email,
    projectDescription: body.projectDescription?.trim() || null, lineItems: JSON.stringify(lines),
    materialsAllowance: "0", labourAllowance: "0", estimatedTotal: String(totals.subtotal),
    vatRate: String(body.vatRate), vatAmount: String(totals.vatAmount), totalWithVat: String(totals.totalWithVat),
    notes: body.notes?.trim() || null, assumptions: body.assumptions?.trim() || null,
    status: "draft", proposalStatus: "draft", depositType: body.depositType,
    depositPercent: body.depositType === "percentage" && body.depositPercent != null ? String(body.depositPercent) : null,
    depositFixed: body.depositType === "fixed" && body.depositFixed != null ? String(body.depositFixed) : null,
  };
}
