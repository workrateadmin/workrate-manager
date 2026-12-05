import { describe, expect, it } from "vitest";
import {
  isQuoteAccepted, quoteEditorHref, jobForQuote, jobForEnquiry, primaryInvoiceForJob,
  createQuoteHrefForJob, createInvoiceHrefForJob, parseIdParam, quoteDraftFromJob, invoiceFormFromJob, withJobId,
} from "./quote-flow";

describe("acceptance", () => {
  it("accepts status or accepted proposal states only", () => {
    expect(isQuoteAccepted({ status: "accepted" })).toBe(true);
    expect(isQuoteAccepted({ status: "sent", proposalStatus: "deposit_awaiting_payment" })).toBe(true);
    expect(isQuoteAccepted({ status: "sent", proposalStatus: "viewed" })).toBe(false);
  });
});

describe("routes", () => {
  it("routes quotes, quote creation and invoices", () => {
    expect(quoteEditorHref({ id: 4, enquiryId: 9 })).toBe("/quotes/9");
    expect(quoteEditorHref({ id: 4, enquiryId: null })).toBe("/quotes/manual/4");
    expect(createQuoteHrefForJob({ id: 7, enquiryId: 3 })).toBe("/enquiries/3");
    expect(createQuoteHrefForJob({ id: 7, enquiryId: null })).toBe("/quotes/new?jobId=7");
    expect(createInvoiceHrefForJob(7)).toBe("/invoices?new=1&jobId=7");
  });
  it("parses ids strictly", () => {
    expect(parseIdParam("12")).toBe(12);
    expect(parseIdParam("0")).toBeNull();
    expect(parseIdParam("1e3")).toBeNull();
    expect(parseIdParam(null)).toBeNull();
  });
});

describe("explicit linking", () => {
  const jobs = [{ id: 1, quoteId: 4, enquiryId: null }, { id: 2, enquiryId: 9, quoteId: null }];
  it("finds jobs by quote id or enquiry id, never by contact", () => {
    expect(jobForQuote({ id: 4, enquiryId: null }, jobs)?.id).toBe(1);
    expect(jobForQuote({ id: 5, enquiryId: 9 }, jobs)?.id).toBe(2);
    expect(jobForQuote({ id: 6, enquiryId: null }, jobs)).toBeUndefined();
    expect(jobForEnquiry(9, jobs)?.id).toBe(2);
  });
  it("prefers a non-draft invoice", () => {
    const inv = [{ id: 1, jobId: 2, status: "draft" }, { id: 2, jobId: 2, status: "sent" }, { id: 3, jobId: 1, status: "sent" }];
    expect(primaryInvoiceForJob(2, inv)?.id).toBe(2);
    expect(primaryInvoiceForJob(undefined, inv)).toBeUndefined();
  });
});

describe("payloads", () => {
  const job = { id: 7, customerName: "James Clark", customerEmail: "j@x.co", customerPhone: "07824", location: "Watford", projectType: "Gates", projectDescription: null, notes: "Side access" };
  it("prefills a quote draft from the job", () => {
    expect(quoteDraftFromJob(job)).toEqual({ customerName: "James Clark", customerEmail: "j@x.co", customerPhone: "07824", location: "Watford", projectType: "Gates", projectDescription: "", notes: "Side access" });
  });
  it("prefills the invoice dialog from the job", () => {
    expect(invoiceFormFromJob(job)).toEqual({ customerDetails: "James Clark\n07824\nWatford", customerEmail: "j@x.co", projectDescription: "Gates", jobId: "7" });
  });
  it("adds jobId only when provided", () => {
    expect(withJobId({ customerName: "A" }, null)).toEqual({ customerName: "A" });
    expect(withJobId({ customerName: "A" }, 7)).toEqual({ customerName: "A", jobId: 7 });
  });
});
