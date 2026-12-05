import { describe, expect, it } from "vitest";
import { linkedRecords, paymentState, quotePaymentAuthority } from "./linked-records";

describe("Invoice-only payment authority after conversion", () => {
  const quote = { id: 10, enquiryId: null, jobId: 20, depositPaidAmount: 200 };
  const jobs = [{ id: 20, quoteId: 10 }];
  it("routes both Quote origins through the explicit linked Invoice", () => {
    for (const source of [quote, { ...quote, enquiryId: 30 }]) {
      const authority = quotePaymentAuthority(source, jobs, [{ id: 40, jobId: 20 }]);
      expect(authority.ambiguous).toBe(false);
      expect(authority.invoice?.id).toBe(40);
    }
  });
  it("shows refreshed Invoice receipts, never the stale source Quote receipt", () => {
    expect(paymentState([{ id: 40, jobId: 20 }], [quote])).toBe("Not recorded");
    expect(paymentState([{ id: 40, jobId: 20, depositPaidAmount: 200 }], [quote])).toBe("Part paid");
    expect(paymentState([{ id: 40, jobId: 20, status: "paid" }], [quote])).toBe("Paid");
    expect(paymentState([], [quote])).toBe("Part paid");
  });
  it("fails closed on multiple invoices, conflicting jobs or missing explicit jobs", () => {
    expect(quotePaymentAuthority(quote, jobs, [{ id: 40, jobId: 20 }, { id: 41, jobId: 20 }]).ambiguous).toBe(true);
    expect(quotePaymentAuthority(quote, [{ id: 20, quoteId: 99 }], []).ambiguous).toBe(true);
    expect(quotePaymentAuthority(quote, [], []).ambiguous).toBe(true);
    expect(quotePaymentAuthority(quote, [...jobs, { id: 21, quoteId: 10 }], []).ambiguous).toBe(true);
  });
  it("does not associate unrelated invoices", () => {
    expect(quotePaymentAuthority({ id: 10, enquiryId: null }, jobs, [{ id: 40, jobId: 99 }]).invoice).toBeUndefined();
  });
});
import { quoteEditorHref } from "./quote-flow";

const quotes = [
  { id: 11, enquiryId: 1, jobId: 21 },
  { id: 12, enquiryId: null, jobId: 22 },
  { id: 13, enquiryId: null, jobId: 22 },
  { id: 14, enquiryId: 4 },
];
const jobs = [
  { id: 21, enquiryId: 1, quoteId: 11 },
  { id: 22, enquiryId: null, quoteId: 12 },
  { id: 24, enquiryId: 4, quoteId: null },
  { id: 25, enquiryId: 5, quoteId: null },
];
const invoices = [
  { id: 31, jobId: 21 }, { id: 32, jobId: 22 },
  { id: 33, jobId: 22 }, { id: 34, jobId: null },
];
describe("explicit linked-record navigation", () => {
  it("connects enquiry → quote/job/invoice and every reverse journey", () => {
    for (const current of [{ kind: "enquiry", id: 1 }, { kind: "quote", id: 11 }, { kind: "job", id: 21 }, { kind: "invoice", id: 31 }] as const) {
      const graph = linkedRecords(current, undefined, quotes, jobs, invoices);
      expect(graph.enquiryId).toBe(1);
      expect(graph.quotes.map(q => q.id)).toEqual([11]);
      expect(graph.jobs.map(j => j.id)).toEqual([21]);
      expect(graph.invoices.map(i => i.id)).toEqual([31]);
    }
  });
  it("lists multiple explicit sources and invoices instead of picking an arbitrary document", () => {
    const graph = linkedRecords({ kind: "invoice", id: 32 }, undefined, quotes, jobs, invoices);
    expect(graph.quotes.map(q => q.id)).toEqual([12, 13]);
    expect(graph.invoices.map(i => i.id)).toEqual([32, 33]);
    expect(graph.enquiryId).toBeUndefined();
  });
  it("handles legacy enquiry-only job sources and standalone invoices", () => {
    expect(linkedRecords({ kind: "job", id: 24 }, undefined, quotes, jobs, invoices).quotes.map(q => q.id)).toEqual([14]);
    const standalone = linkedRecords({ kind: "invoice", id: 34 }, undefined, quotes, jobs, invoices);
    expect(standalone.jobs).toEqual([]);
    expect(standalone.quotes).toEqual([]);
    expect(standalone.invoices.map(i => i.id)).toEqual([34]);
  });
  it("never manufactures missing links from current IDs, customer data or unavailable lists", () => {
    const graph = linkedRecords({ kind: "quote", id: 999 }, undefined, quotes, jobs, invoices);
    expect(graph.jobs).toEqual([]);
    expect(graph.invoices).toEqual([]);
    expect(linkedRecords({ kind: "enquiry", id: 1 }, undefined, [], [], []).quotes).toEqual([]);
  });
  it("preserves distinct enquiry-keyed and manual-quote-keyed editor routes", () => {
    expect(quoteEditorHref(quotes[0])).toBe("/quotes/1");
    expect(quoteEditorHref(quotes[1])).toBe("/quotes/manual/12");
  });
  it("payment completion requires actual evidence and all invoices paid", () => {
    expect(paymentState([])).toBe("Not recorded");
    expect(paymentState([], [{ id: 1, enquiryId: null, depositPaidAmount: 200 }])).toBe("Part paid");
    expect(paymentState([], [{ id: 1, enquiryId: null, proposalStatus: "deposit_paid" }])).toBe("Not recorded");
    expect(paymentState([{ id: 1, status: "sent" }])).toBe("Not recorded");
    expect(paymentState([{ id: 1, depositPaidAmount: 25 }])).toBe("Part paid");
    expect(paymentState([{ id: 1, status: "paid" }, { id: 2, status: "sent" }])).toBe("Part paid");
    expect(paymentState([{ id: 1, status: "paid" }, { id: 2, paidAt: "2026-12-01" }])).toBe("Paid");
  });
});
