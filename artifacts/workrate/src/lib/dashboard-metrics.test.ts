import { describe, expect, it } from "vitest";
import { pipelineSummary, activeJobs, invoicedThisMonth, paymentsDue, greetingFor, outstandingAmount } from "./dashboard-metrics";

const now = new Date(2025, 0, 22, 9);

describe("pipelineSummary", () => {
  it("sums only open quotes, including manual ones, by stage", () => {
    const s = pipelineSummary([
      { status: "draft", pipelineStatus: "reviewing", totalWithVat: 1000 },
      { status: "sent", pipelineStatus: "quote_sent", totalWithVat: 2500 },
      { status: "won", pipelineStatus: "won", totalWithVat: 9999 },
      { status: "sent", pipelineStatus: "lost", totalWithVat: 500 },
    ]);
    expect(s.total).toBe(3500);
    expect(s.count).toBe(2);
    expect(s.stages.find((x) => x.stage === "quote_sent")?.value).toBe(2500);
  });
});

describe("activeJobs", () => {
  it("excludes completed jobs", () => {
    expect(activeJobs([{ status: "In Progress" }, { status: "Survey Booked" }, { status: "Completed" }])).toEqual({ active: 2, inProgress: 1 });
  });
});

describe("invoice metrics", () => {
  const invoices = [
    { status: "sent", totalWithVat: 1200, invoiceDate: "2025-01-05", dueDate: "2025-01-10" },
    { status: "paid", totalWithVat: 800, invoiceDate: "2025-01-15", paidAt: "2025-01-16" },
    { status: "draft", totalWithVat: 5000, invoiceDate: "2025-01-18" },
    { status: "sent", totalWithVat: 2000, invoiceDate: "2024-12-20", dueDate: "2025-02-01", remainingBalance: 1500, depositPaidAmount: 500 },
  ];
  it("invoiced MTD ignores drafts and other months", () => {
    expect(invoicedThisMonth(invoices, now)).toEqual({ total: 2000, count: 2 });
  });
  it("payments due subtracts received cash and flags overdue", () => {
    expect(paymentsDue(invoices, now)).toEqual({ total: 2700, count: 2, overdue: 1 });
  });
  it("subtracts paid deposits when no remaining balance", () => {
    expect(outstandingAmount({ status: "sent", totalWithVat: 1000, depositPaidAmount: 300 })).toBe(700);
  });
  it("does not mistake an unpaid scheduled deposit for money received", () => {
    expect(outstandingAmount({ status: "sent", totalWithVat: 2000, remainingBalance: 1500 })).toBe(2000);
  });
});

it("greeting follows time of day", () => {
  expect(greetingFor(now)).toBe("Good morning");
  expect(greetingFor(new Date(2025, 0, 1, 20))).toBe("Good evening");
});
