import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement, type ReactNode } from "react";
import { QuoteJobActions } from "./quote-job-actions";

vi.mock("wouter", () => ({
  useLocation: () => ["/quotes/manual/7", vi.fn()],
  Link: ({ href, children, ...props }: { href: string; children: ReactNode }) => createElement("a", { href, ...props }, children),
}));
vi.mock("@workspace/api-client-react", () => ({
  useAttachQuoteToJob: () => ({ isPending: false, mutate: vi.fn() }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/job-evidence-section", () => ({
  AddJobCostAction: ({ jobId }: { jobId: number }) => createElement("button", { "data-job-id": jobId, className: "min-h-11" }, "Add Cost"),
}));

describe("Quote Job actions", () => {
  const props = {
    quote: { id: 7, enquiryId: null },
    jobs: [], ready: true, className: "gap-1.5",
    onLinked: vi.fn(),
  };
  it("routes to the explicitly linked Job and its Costs tab with 44px touch targets", () => {
    const html = renderToStaticMarkup(createElement(QuoteJobActions, { ...props, linkedJobs: [{ id: 12, quoteId: 7 }] }));
    expect(html).toContain('href="/jobs/12"');
    expect(html).toContain('href="/jobs/12?tab=costs"');
    expect(html).toContain("View Job");
    expect(html).toContain("View Costs");
    expect(html).toContain("Add Cost");
    expect(html).toContain('data-job-id="12"');
    expect(html.match(/min-h-11/g)).toHaveLength(3);
    expect(html).not.toContain("Add to Job");
    expect(html).toContain("flex flex-wrap");
  });
  it("offers Add to Job for an unlinked historical Quote, not independent costs", () => {
    const html = renderToStaticMarkup(createElement(QuoteJobActions, { ...props, linkedJobs: [] }));
    expect(html).toContain("Add to Job");
    expect(html).not.toContain("View Costs");
    expect(html).not.toContain("Add Cost");
    expect(html).not.toContain('disabled=""');
  });
  it("does not offer cost entry when the explicit Job link is ambiguous", () => {
    const html = renderToStaticMarkup(createElement(QuoteJobActions, { ...props, linkedJobs: [{ id: 12, quoteId: 7 }, { id: 13, quoteId: 7 }] }));
    expect(html).not.toContain("Add Cost");
  });
  it("does not offer an active create action before authorized relationships have loaded", () => {
    const html = renderToStaticMarkup(createElement(QuoteJobActions, { ...props, ready: false, linkedJobs: [] }));
    expect(html).toContain('disabled=""');
  });
});
