import { describe, expect, it, vi } from "vitest";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import {
  getGetDashboardQueryKey, getListQuotesQueryKey, getListJobsQueryKey,
  getListInvoicesQueryKey, getListEnquiriesQueryKey, getListAiCallsQueryKey,
} from "@workspace/api-client-react";
vi.mock("@clerk/react", () => ({ useUser: () => ({ user: { firstName: "Fixture" } }) }));
(globalThis as { React?: typeof React }).React = React;
const { default: Dashboard } = await import("@/pages/dashboard");

function render(enquiriesUnavailable = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  for (const [key, data] of [
    [getGetDashboardQueryKey(), { recentEnquiries: [] }],
    [getListQuotesQueryKey(), [{ id: 1, status: "sent", proposalStatus: "sent", totalWithVat: 100 }]],
    [getListJobsQueryKey(), []],
    [getListInvoicesQueryKey(), [{ status: "sent", totalWithVat: 1200, depositPaidAmount: 200, dueDate: "2020-01-01" }]],
    [getListEnquiriesQueryKey(), [{ id: 1, status: "new_enquiry" }, { id: 2, status: "won" }]],
    [getListAiCallsQueryKey(), []],
  ] as const) client.setQueryData(key, data);
  if (enquiriesUnavailable) {
    client.getQueryCache().find({ queryKey: getListEnquiriesQueryKey() })!.setState({
      status: "error", error: new Error("Unavailable"), data: undefined,
    });
  }
  return renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(Router, { ssrPath: "/" }, createElement(Dashboard))));
}

describe("compact real-data dashboard", () => {
  it("replaces AI panels with attention links whose destination filters are explicit", () => {
    const html = render();
    expect(html).not.toContain("Latest AI Job Summaries");
    expect(html).toContain("Needs your attention");
    expect(html).toContain("1 Quotes awaiting response");
    expect(html).toContain("1 Invoices overdue");
    expect(html).toContain("1 New enquiries");
    expect(html).toContain("£1,000.00 awaiting payment");
    for (const href of ["/quotes?filter=awaiting", "/invoices?filter=overdue", "/enquiries?filter=new_enquiry", "/invoices?filter=outstanding"]) {
      expect(html).toContain(`href="${href}"`);
    }
    expect(html).toContain("Ask WorkRate");
    expect(html).toContain("Upcoming schedule");
    expect(html).toContain("Quick actions");
  });
  it("reports unavailable data rather than rendering fallback zero counts", () => {
    const html = render(true);
    expect(html).toContain("Couldn&#x27;t load your dashboard");
    expect(html).not.toContain("0 New enquiries");
    expect(html).not.toContain("Needs your attention");
  });
});
