import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Quote } from "@workspace/api-client-react";
import { QuoteViewDetails } from "./quote-view-details";
import { QuoteSecondaryActions } from "./quote-secondary-actions";

const authority = vi.hoisted(() => ({ blocked: false, invoice: null as null | { id: number }, status: undefined as undefined | string }));
vi.mock("@/hooks/use-quote-payment-authority", () => ({ useQuotePaymentAuthority: () => authority }));
const quote = {
  id: 7, enquiryId: null, customerDetails: "Test Customer\ncustomer@example.test",
  projectType: "Gates", location: "Watford", projectDescription: "2.6m wide × 1.8m high",
  notes: "Frameless, painted white", assumptions: "Clear access",
  lineItems: [{ description: "Pair of gates", quantity: 2, unit: "each", unitPrice: 100, lineTotal: 200 }],
  estimatedTotal: 200, vatAmount: 40, totalWithVat: 240, depositAmount: 60,
} as Quote;

describe("Saved Quote view", () => {
  it("shows saved customer, measurements, specification, items and totals without editable fields", () => {
    const html = renderToStaticMarkup(createElement(QuoteViewDetails, { quote }));
    for (const text of ["Test Customer", "Watford", "2.6m wide", "painted white", "Pair of gates", "Subtotal", "VAT", "Total", "Deposit not yet received"]) expect(html).toContain(text);
    expect(html).not.toMatch(/<(input|textarea|select|form)\b/);
  });
  it("keeps historical Quotes without line items readable and removes absent values", () => {
    const html = renderToStaticMarkup(createElement(QuoteViewDetails, { quote: { ...quote, lineItems: null, location: "null", notes: null } }));
    expect(html).toContain("Test Customer");
    expect(html).not.toContain(">null<");
    expect(html).not.toContain("Location");
  });
  it("uses the Invoice payment authority instead of counting the Quote receipt again", () => {
    authority.invoice = { id: 9 }; authority.status = "Part paid";
    const html = renderToStaticMarkup(createElement(QuoteViewDetails, { quote: { ...quote, depositPaidAt: "2026-12-01", depositPaidAmount: 60 } }));
    expect(html).toContain("Invoice payment: Part paid");
    expect(html).not.toContain("Deposit received:");
    authority.invoice = null; authority.status = undefined;
  });
  it("groups mobile secondary actions without duplicating controls", () => {
    const html = renderToStaticMarkup(createElement(QuoteSecondaryActions, null, createElement("button", null, "Add Cost")));
    expect(html).toContain("More actions");
    expect(html).toContain("group-open:flex");
    expect(html.match(/Add Cost/g)).toHaveLength(1);
  });
});
