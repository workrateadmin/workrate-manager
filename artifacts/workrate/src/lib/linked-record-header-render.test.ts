import { describe, expect, it } from "vitest";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { getListQuotesQueryKey, getListJobsQueryKey, getListInvoicesQueryKey } from "@workspace/api-client-react";
import type { RecordRef } from "./linked-records";
(globalThis as { React?: typeof React }).React = React;
const { LinkedRecordHeader } = await import("@/components/linked-record-header");

function render(current: RecordRef, paid = false, identity: { customer?: string; project?: string; location?: string } = {}) {
  const client = new QueryClient();
  client.setQueryData(getListQuotesQueryKey(), [{ id: 11, enquiryId: 1, jobId: 21, status: "accepted" }]);
  client.setQueryData(getListJobsQueryKey(), [{ id: 21, enquiryId: 1, quoteId: 11, status: "In Progress" }]);
  client.setQueryData(getListInvoicesQueryKey(), [{ id: 31, jobId: 21, invoiceNumber: "INV-31", status: paid ? "paid" : "sent" }]);
  return renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(Router, { ssrPath: "/" }, createElement(LinkedRecordHeader, { current, customer: "Fixture customer", project: "Gates", ...identity }))));
}

describe("linked header rendered in every detail experience", () => {
  for (const current of [{ kind: "enquiry", id: 1 }, { kind: "quote", id: 11 }, { kind: "job", id: 21 }, { kind: "invoice", id: 31 }] as const) {
    it(`provides real cross-record links and distinguishes the current ${current.kind}`, () => {
      const html = render(current);
      expect(html).toContain("Fixture customer · Gates");
      expect(html).toContain('aria-current="page"');
      expect(html).toContain('aria-current="step"');
      expect(html).toContain('aria-label="Work lifecycle"');
      for (const [kind, href] of [["enquiry", "/enquiries/1"], ["quote", "/quotes/1"], ["job", "/jobs/21"], ["invoice", "/invoices/31"]]) {
        if (kind !== current.kind) expect(html).toContain(`href="${href}"`);
      }
      expect(html).toContain("Payment");
      expect(html).toContain(": not recorded");
    });
  }
  it("marks payment complete only when persisted invoices are paid", () => {
    expect(render({ kind: "invoice", id: 31 }, true)).not.toContain(": not recorded");
  });
  it("does not print missing-value strings in the identity header", () => {
    const html = render({ kind: "invoice", id: 31 }, false, { customer: "Customer", project: "null", location: "undefined" });
    expect(html).not.toContain("null");
    expect(html).not.toContain("undefined");
    expect(html).toContain("Customer");
  });
  it("shortens long titles and shows a real location without including description lines", () => {
    const html = render({ kind: "invoice", id: 31 }, false, { project: "Gates\nLong detailed specification belongs below", location: "Watford" });
    expect(html).toContain("Fixture customer · Gates");
    expect(html).toContain("Watford");
    expect(html).not.toContain("Long detailed specification");
  });
});
