import { describe, expect, it } from "vitest";
import { awaitingResponse, matchesInvoiceAttention } from "./attention-filters";
import { paymentsDue } from "./dashboard-metrics";

describe("attention destinations use the same persisted criteria as dashboard counts", () => {
  it("recognizes both quote types without counting accepted, declined or lost work", () => {
    expect(awaitingResponse({ status: "draft", proposalStatus: "sent" })).toBe(true);
    expect(awaitingResponse({ status: "sent", proposalStatus: "viewed" })).toBe(true);
    expect(awaitingResponse({ status: "draft", pipelineStatus: "quote_sent" })).toBe(true);
    for (const proposalStatus of ["accepted", "deposit_paid", "deposit_awaiting_payment", "declined"]) {
      expect(awaitingResponse({ status: "sent", proposalStatus })).toBe(false);
    }
    expect(awaitingResponse({ status: "sent", pipelineStatus: "lost" })).toBe(false);
    expect(awaitingResponse({ status: "draft" })).toBe(false);
  });
  it("overdue and outstanding exclude drafts, full payments and unpaid scheduled-deposit deductions", () => {
    const now = new Date(2026, 11, 5, 10);
    const invoices = [
      { status: "sent", totalWithVat: 100, dueDate: "2026-12-04", remainingBalance: 50 },
      { status: "sent", totalWithVat: 200, dueDate: "2026-12-05", depositPaidAmount: 50 },
      { status: "draft", totalWithVat: 1000, dueDate: "2026-12-01" },
      { status: "paid", totalWithVat: 900, dueDate: "2026-12-01" },
      { status: "sent", totalWithVat: 300, dueDate: "invalid" },
    ];
    expect(invoices.filter(i => matchesInvoiceAttention(i, "overdue", now))).toEqual([invoices[0]]);
    expect(invoices.filter(i => matchesInvoiceAttention(i, "outstanding", now))).toHaveLength(3);
    expect(paymentsDue(invoices, now)).toEqual({ total: 550, count: 3, overdue: 1 });
  });
});
