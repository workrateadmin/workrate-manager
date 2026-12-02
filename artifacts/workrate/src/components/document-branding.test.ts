import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DocumentBrandHeader, InvoiceDocument, resolveDocumentBranding } from "./invoice-document";
import { QuoteDocument } from "../pages/quote-editor";

const company = {
  documentMode: "custom", name: "Branded Business", logoUrl: "/objects/uploads/business.png",
  address: "42 Workshop Road", phone: "01234 555555", email: "office@example.test",
  website: "https://example.test", companyRegNumber: "12345678", vatNumber: "GB123456789",
  brandColourPrimary: "#123456", brandColourSecondary: "#abcdef",
};
const base = {
  company, customerDetails: "Synthetic Customer", projectDescription: "Synthetic work",
  total: 120, notes: "", status: "draft",
};

// Vitest's JSX transform uses the classic runtime for imported TSX components.
Object.assign(globalThis, { React });

describe("invoice branding shared by quotes and proposals", () => {
  it("keeps the same logo, contacts, brand colour and header layout on invoice and quote views", () => {
    const invoice = renderToStaticMarkup(createElement(InvoiceDocument, {
      ...base, invoiceNumber: "INV-1", invoiceDate: "02/12/2026",
      subtotal: 100, vatRate: 20, vatAmount: 20,
    }));
    const quote = renderToStaticMarkup(createElement(QuoteDocument, {
      ...base, quoteRef: "QUOTE-1", date: "02/12/2026",
      materials: 100, labour: 0, vat: 20, assumptions: "",
    } as any));
    for (const html of [invoice, quote]) {
      expect(html).toContain('src="/objects/uploads/business.png"');
      expect(html).toContain('alt="Branded Business"');
      expect(html).toContain('class="h-12 max-w-[180px] object-contain"');
      expect(html).toContain("background-color:#123456");
      for (const value of [company.address, company.phone, company.email, company.website, company.companyRegNumber, company.vatNumber]) {
        expect(html).toContain(value);
      }
      expect(html).not.toContain("invert");
      expect(html).not.toContain("brightness");
    }
    expect(invoice).toContain(">INVOICE<");
    expect(quote).toContain(">QUOTATION<");
  });

  it("uses configured invoice branding for metadata-only manual quote snapshots", () => {
    const snapshot = JSON.stringify({ manualQuoteDetails: { customerName: "Customer" } });
    expect(resolveDocumentBranding(company, snapshot)).toEqual(company);
    const html = renderToStaticMarkup(createElement(DocumentBrandHeader, {
      branding: resolveDocumentBranding(company, snapshot), title: "PROPOSAL",
    }));
    expect(html).toContain(company.logoUrl);
    expect(html).toContain(">PROPOSAL<");
  });

  it("preserves issued identity instead of replacing it with later settings", () => {
    const snapshot = JSON.stringify(company);
    const branding = resolveDocumentBranding({ name: "Renamed business", logoUrl: "/new.png" }, snapshot);
    expect(branding).toEqual(company);
    expect(resolveDocumentBranding(company, "invalid")).toEqual(company);
  });
});
