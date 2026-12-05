import { describe, expect, it } from "vitest";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Router } from "wouter";
// Vitest's esbuild uses the classic JSX runtime here (no config change), so expose React globally.
(globalThis as { React?: typeof React }).React = React;
const { JobWorkspaceHeader, LinkedInvoicesCard } = await import("@/components/job-workspace");
const { JobStatusBadge } = await import("@/components/job-status");

const render = (el: Parameters<typeof createElement>[0], props: object) =>
  renderToStaticMarkup(createElement(Router, { ssrPath: "/jobs/7" }, createElement(el as never, props as never)));

const job = {
  id: 7, enquiryId: null, quoteId: null, status: "Scheduled",
  customerName: "A very long customer name that should wrap rather than overflow the panel",
  projectType: "Garage gates", location: "Watford", aiSummary: null, totalWithVat: 1200,
};

describe("JobWorkspaceHeader (rendered)", () => {
  const html = render(JobWorkspaceHeader, {
    job, status: "Scheduled", embedded: false, hasQuote: false, quoteLink: null, invoices: [],
    onTab: () => {}, onComplete: () => {}, canComplete: true,
  });
  it("labels progress for assistive tech and marks the current step", () => {
    expect(html).toContain('aria-label="Job progress"');
    expect(html).toContain('aria-current="step"');
    expect(html).toContain("(current step)");
  });
  it("links Create quote for a standalone job to the prefilled manual editor", () => {
    expect(html).toContain('href="/quotes/new?jobId=7"');
  });
  it("wraps long customer names and exposes the Ask button by name", () => {
    expect(html).toContain("break-words");
    expect(html).toContain('aria-label="Ask WorkRate about this job"');
  });
  it("shows the recorded installation target only when one exists", () => {
    expect(html).not.toContain("Target:");
    expect(render(JobWorkspaceHeader, {
      job: { ...job, installationEndDate: "2026-12-10" }, status: "Scheduled", embedded: false,
      hasQuote: false, quoteLink: null, invoices: [], onTab: () => {}, onComplete: () => {}, canComplete: true,
    })).toContain("Target:");
  });
});

describe("LinkedInvoicesCard (rendered)", () => {
  it("empty state offers New invoice prefilled from the job", () => {
    const html = render(LinkedInvoicesCard, { invoices: [], loading: false, jobId: 7 });
    expect(html).toContain('href="/invoices?new=1&amp;jobId=7"');
  });
  it("lists invoices as keyboard-focusable links with touch-sized rows", () => {
    const html = render(LinkedInvoicesCard, {
      jobId: 7, loading: false,
      invoices: [{ id: 3, jobId: 7, status: "sent", totalWithVat: 500, depositPaidAmount: 0, invoiceDate: "2025-01-02", dueDate: null }],
    });
    expect(html).toContain('href="/invoices/3"');
    expect(html).toContain("min-h-11");
    expect(html).toContain("focus-visible:ring-2");
  });
});

describe("JobStatusBadge (rendered)", () => {
  it("announces status with context", () => {
    expect(renderToStaticMarkup(createElement(JobStatusBadge, { status: "Completed" }))).toContain("Job status: </span>Completed");
  });
});
