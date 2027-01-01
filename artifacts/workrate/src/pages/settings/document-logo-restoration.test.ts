import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import DocumentLogoRestorationPage from "./document-logo-restoration";

const mocked = vi.hoisted(() => ({
  quotes: [
    {
      id: 12,
      enquiryId: 12,
      customerName: "Anne Customer",
      status: "issued",
      proposalStatus: "accepted",
      createdAt: "2027-01-02T12:00:00.000Z",
    },
  ],
  invoices: [
    {
      id: 27,
      invoiceNumber: "INV-27",
      customerDetails: "Bob Customer\n12 Example Street",
      status: "paid",
      createdAt: "2027-01-01T12:00:00.000Z",
    },
  ],
}));

vi.mock("@workspace/api-client-react", () => ({
  getListInvoicesQueryKey: () => ["/api/invoices"],
  getListQuotesQueryKey: () => ["/api/quotes"],
  useListInvoices: () => ({ data: mocked.invoices, isLoading: false, isError: false }),
  useListQuotes: () => ({ data: mocked.quotes, isLoading: false, isError: false }),
  usePreviewDocumentLogoRestoration: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useRestoreDocumentLogoBatch: () => ({ isPending: false, mutate: vi.fn() }),
}));

vi.mock("@workspace/memphis-bold/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock("@/components/settings-breadcrumb", () => ({
  SettingsBreadcrumb: () => createElement("nav", null, "Settings / Business / Restore document logos"),
}));

function renderPage(): string {
  const queryClient = new QueryClient();
  return renderToStaticMarkup(createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(DocumentLogoRestorationPage),
  ));
}

describe("saved-document logo restoration page", () => {
  afterEach(() => vi.clearAllMocks());

  it("lists tenant-selected quotations and invoices with customer and reference, without financial fields", () => {
    const html = renderPage();

    expect(html).toContain("ENQ-12");
    expect(html).toContain("Anne Customer");
    expect(html).toContain("Quotation");
    expect(html).toContain("INV-27");
    expect(html).toContain("Bob Customer");
    expect(html).toContain("Invoice");
    expect(html).toContain("2 documents available");
    expect(html).not.toContain("£");
    expect(html).not.toContain("Example Street");
  });

  it("shows an explicit review step before any restoration confirmation is available", () => {
    const html = renderPage();

    expect(html).toContain("Review 0 selected");
    expect(html).not.toContain("Confirm restoration");
  });
});
