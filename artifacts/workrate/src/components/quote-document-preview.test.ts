import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuoteDocumentPreview, SavedQuotePreviewLabel } from "./quote-document-preview";
import type { SavedQuoteForPreview } from "./quote-document-preview";
import { DocumentBrandHeader } from "./invoice-document";

const company = {
  documentMode: "custom", name: "Synthetic Trade Business",
  logoUrl: "/objects/uploads/synthetic-logo.png", address: "42 Workshop Road",
  email: "office@example.test", phone: "01234 555555", website: "https://example.test",
  brandColourPrimary: "#123456", brandColourSecondary: "#abcdef",
  paymentTerms: "Payment due within 14 days.",
};
const quote: SavedQuoteForPreview = {
  id: 19, enquiryId: null, customerDetails: "Synthetic Customer\n10 Example Road",
  projectDescription: "Install new gate",
  lineItems: [{ description: "Gate fitting", quantity: 2, unit: "hours", unitPrice: 100, lineTotal: 200 }],
  estimatedTotal: 200, vatRate: 20, vatAmount: 40, totalWithVat: 240,
  depositType: "percentage", depositPercent: 25, depositAmount: 60, remainingBalance: 180,
  notes: "Include the fixings", assumptions: "Access available", termsAndConditions: "Valid for 30 days.",
  status: "draft", proposalStatus: "draft",
  createdAt: "2026-12-02T10:00:00Z", updatedAt: "2026-12-02T11:00:00Z",
};

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => vi.unstubAllGlobals());

function render(overrides: Partial<SavedQuoteForPreview> = {}) {
  return renderToStaticMarkup(createElement(QuoteDocumentPreview, {
    quote: { ...quote, ...overrides }, company,
  }));
}

describe("authenticated saved quote document preview", () => {
  it("shows the invoice-branded header, customer, scope, itemised charges, VAT and deposit", () => {
    const html = render();
    const header = renderToStaticMarkup(createElement(DocumentBrandHeader, {
      branding: company, title: "QUOTE", reference: "QUOTE-19",
    }));
    // React hoists image preloads to the document start, outside this header.
    expect(html).toContain(header.slice(header.indexOf("<div")));
    for (const value of [
      "Synthetic Customer", "10 Example Road", "Install new gate", "Gate fitting",
      "hours", "£100.00", "Subtotal", "£200.00", "VAT (20%)", "£40.00", "£240.00",
      "Deposit on acceptance", "25%", "£60.00", "Remaining balance", "£180.00",
      quote.notes!, quote.assumptions!, quote.termsAndConditions!,
    ]) expect(html).toContain(value);
    expect(html).not.toContain(">INVOICE<");
    expect(html).not.toContain("invert");
    expect(html).toContain('data-testid="quote-document-preview"');
  });

  it("uses the saved proposal state and enquiry reference without changing the quote flow", () => {
    const html = render({ enquiryId: 42, proposalStatus: "sent", status: "sent" });
    expect(html).toContain(">PROPOSAL<");
    expect(html).toContain(">ENQ-42<");
    expect(html).not.toContain("QUOTE-19");
  });

  it("uses invoice company settings when a manual snapshot contains details only", () => {
    const html = render({ brandingSnapshot: JSON.stringify({ manualQuoteDetails: { customerName: "Synthetic Customer" } }) });
    expect(html).toContain(`src="${company.logoUrl}"`);
    expect(html).toContain(`alt="${company.name}"`);
    expect(html).toContain("background-color:#123456");
  });

  it("preserves the historical logo and business details of an issued quote", () => {
    const html = render({
      brandingSnapshot: JSON.stringify({
        ...company, name: "Historical Business", logoUrl: "/objects/uploads/historical.png",
        email: "historical@example.test",
      }),
    });
    expect(html).toContain("/objects/uploads/historical.png");
    expect(html).toContain("historical@example.test");
    expect(html).not.toContain(company.logoUrl);
    expect(html).not.toContain(company.email);
  });

  it("supports legacy enquiry quotes without fabricating a line-item breakdown", () => {
    const html = render({ enquiryId: 42, lineItems: null, vatRate: 0, vatAmount: 0, totalWithVat: 200, depositAmount: 0 });
    expect(html).toContain("Works as described");
    expect(html).toContain("£200.00");
    expect(html).toContain("VAT (0%)");
    expect(html).not.toContain("Materials allowance");
    expect(html).not.toContain("Labour allowance");
    expect(html).not.toContain("Deposit on acceptance");
  });

  it("shows a received deposit without changing saved financial values", () => {
    const html = render({ depositPaidAmount: 60, proposalStatus: "deposit_paid" });
    expect(html).toContain("Deposit received");
    expect(html).toContain("£60.00");
    expect(html).toContain("£180.00");
    expect(html).toContain("£240.00");
  });

  it("identifies the preview as saved data rather than unsaved edits", () => {
    const html = renderToStaticMarkup(createElement(SavedQuotePreviewLabel));
    expect(html).toContain("Saved quote preview");
    expect(html).toContain("Save your changes to refresh this preview.");
  });
});
