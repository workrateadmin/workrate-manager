import { describe, expect, it } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { matchesInvoiceAttention } from "./attention-filters";
(globalThis as { React?: typeof React }).React = React;
const { InvoiceStatusBadge } = await import("@/pages/invoices");

describe("overdue invoice presentation", () => {
  const now = new Date(2026, 11, 5, 12);
  const invoice = { status: "sent", dueDate: "2026-12-04", totalWithVat: 100, depositPaidAmount: 0 };
  it("labels an outstanding past-due sent invoice Overdue rather than Sent", () => {
    const html = renderToStaticMarkup(React.createElement(InvoiceStatusBadge, {
      status: invoice.status, overdue: matchesInvoiceAttention(invoice, "overdue", now),
    }));
    expect(html).toContain("Overdue");
    expect(html).not.toContain("> Sent");
  });
  it("does not call draft, paid, fully settled, future, today or undated invoices overdue", () => {
    for (const candidate of [
      { ...invoice, status: "draft" }, { ...invoice, status: "paid" },
      { ...invoice, depositPaidAmount: 100 }, { ...invoice, dueDate: "2026-12-06" },
      { ...invoice, dueDate: "2026-12-05" }, { ...invoice, dueDate: null },
    ]) expect(matchesInvoiceAttention(candidate, "overdue", now)).toBe(false);
  });
});
