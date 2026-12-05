import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as React from "react";
import type { ReactElement, ReactNode } from "react";
import { CreateManualQuoteBody } from "../../../../lib/api-zod/src/generated/api";
import { manualQuoteErrorDescription } from "./manual-quote-errors";

const harness = vi.hoisted(() => ({
  states: [] as unknown[],
  cursor: 0,
  toast: vi.fn(),
  navigate: vi.fn(),
  mutationOptions: null as any,
  request: null as Promise<unknown> | null,
  routeId: undefined as string | undefined,
  savedQuote: undefined as any,
  company: { name: "Synthetic Business", documentMode: "custom", logoUrl: "/objects/uploads/test.png" },
}));

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = harness.cursor++;
    if (!(index in harness.states)) {
      harness.states[index] = typeof initial === "function" ? initial() : initial;
    }
    return [harness.states[index], (value: any) => {
      harness.states[index] = typeof value === "function" ? value(harness.states[index]) : value;
    }];
  },
  useMemo: (compute: () => unknown) => compute(),
  useEffect: () => {},
  useRef: (value: unknown) => ({ current: value }),
}));
vi.mock("wouter", () => ({
  useParams: () => ({ id: harness.routeId }),
  useLocation: () => ["/quotes/new", harness.navigate],
  Link: "a",
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: harness.toast }) }));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tanstack/react-query")>(),
  useQueryClient: () => ({
    setQueryData: (_key: unknown, quote: unknown) => { harness.savedQuote = quote; },
    invalidateQueries: vi.fn(),
  }),
}));
vi.mock("@workspace/api-client-react", async (importOriginal) => {
  const api = await importOriginal<typeof import("@workspace/api-client-react")>();
  const idle = () => ({ isPending: false });
  return {
    ...api,
    useGetManualQuote: () => ({ data: harness.savedQuote }),
    useGetCompany: () => ({ data: harness.company }),
    useListJobs: () => ({ data: [], isLoading: false, isError: false }),
    useCreateManualQuote: (options: any) => {
      harness.mutationOptions = options.mutation;
      return {
        isPending: false,
        mutate: ({ data }: any) => {
          harness.request = api.createManualQuote(data).then(
            options.mutation.onSuccess,
            options.mutation.onError,
          );
        },
      };
    },
    useUpdateManualQuote: (options: any) => {
      const update = ({ id, data }: any) => {
        const request = api.updateManualQuote(id, data).then(
          options.mutation.onSuccess,
          options.mutation.onError,
        );
        harness.request = request;
        return request;
      };
      return { isPending: false, mutate: update, mutateAsync: update };
    },
    useApproveAndSendManualProposal: idle,
    useResendManualProposalEmail: idle,
    useMarkManualQuoteDepositPaid: idle,
    useConvertManualQuoteToJob: idle,
  };
});

import ManualQuoteEditor from "../pages/manual-quote-editor";

function elements(node: ReactNode): ReactElement<any>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as ReactElement<any>;
  return [element, ...elements(element.props.children)];
}

function render() {
  harness.cursor = 0;
  return elements(ManualQuoteEditor());
}

function enter(testId: string, value: string) {
  const input = render().find((element) => element.props["data-testid"] === testId);
  expect(input, `Visible input ${testId}`).toBeDefined();
  input!.props.onChange({ target: { value } });
}

function save() {
  const buttons = render().filter((element) => element.props.onClick);
  const button = buttons.find((element) =>
    JSON.stringify(element.props.children)?.includes("Create quote"));
  expect(button).toBeDefined();
  button!.props.onClick();
}

beforeEach(() => {
  // The production Vite React plugin supplies the JSX runtime; this Node-only
  // harness deliberately uses no DOM, live app, authentication or database.
  vi.stubGlobal("React", React);
});

afterEach(() => {
  harness.states = [];
  harness.cursor = 0;
  harness.request = null;
  harness.routeId = undefined;
  harness.savedQuote = undefined;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

test("visible customer and line inputs reach the real generated POST with the API field names and numeric types", async () => {
  let submitted: any;
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    expect(url).toBe("/api/quotes");
    expect(init.method).toBe("POST");
    submitted = JSON.parse(init.body);
    expect(CreateManualQuoteBody.safeParse(submitted).success).toBe(true);
    return Response.json({ id: 321, ...submitted }, { status: 201 });
  }));
  enter("input-customer-name", " Alex Morgan ");
  enter("input-item-description-0", " Repair fence ");
  enter("input-item-quantity-0", "2.5");
  enter("input-item-unit-price-0", "120.50");
  // Inspect the same local draft used by the submit callback, not a separately constructed payload.
  expect(harness.states[0]).toMatchObject({
    customerName: " Alex Morgan ",
    lineItems: [{ description: " Repair fence ", quantity: "2.5", unitPrice: "120.50" }],
  });
  save();
  await harness.request;
  expect(submitted).toMatchObject({
    customerName: "Alex Morgan",
    lineItems: [{ description: "Repair fence", quantity: 2.5, unitPrice: 120.5 }],
    vatRate: 20,
    depositType: "none",
  });
  expect(submitted.lineItems[0]).not.toHaveProperty("unit");
  expect(submitted).not.toHaveProperty("line_items");
  expect(harness.navigate).toHaveBeenCalledWith("/quotes/manual/321");
});

test("a server error is not evidence that visible required fields were empty", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(
    { error: "An unexpected server error occurred.", requestId: "test-request-123" },
    { status: 500 },
  )));
  enter("input-customer-name", "Alex Morgan");
  enter("input-item-description-0", "Repair fence");
  enter("input-item-unit-price-0", "100");
  save();
  await harness.request;
  expect(harness.toast).toHaveBeenCalledWith(expect.objectContaining({
    title: "Could not create quote",
    description: "The server could not confirm that the quote was saved. Check the Quotes list before trying again. Reference: test-request-123.",
  }));
});

test("validation errors identify the actual API field without exposing input values", () => {
  expect(manualQuoteErrorDescription({
    status: 400,
    data: { error: JSON.stringify([{
      path: ["lineItems", 0, "quantity"], message: "Must be greater than zero", input: "private",
    }]) },
  })).toBe("Line items / item 1 / quantity: Must be greater than zero");
  expect(manualQuoteErrorDescription({
    status: 500, data: { error: "SQL private-value", requestId: "diagnostic-id" },
  })).not.toContain("private-value");
});

test("blank visible customer and missing described items still block submission", () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  save();
  expect(harness.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Customer name required" }));
  enter("input-customer-name", "Alex Morgan");
  save();
  expect(harness.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Check the quote items" }));
  expect(fetcher).not.toHaveBeenCalled();
});

test("saved quote preview uses persisted data and refreshes after Save without using unsaved draft values", async () => {
  harness.routeId = "19";
  harness.savedQuote = {
    id: 19, enquiryId: null, customerName: "Saved Customer",
    customerDetails: "Saved Customer", projectDescription: "Saved work",
    lineItems: [{ description: "Saved item", quantity: 1, unitPrice: 100, lineTotal: 100 }],
    estimatedTotal: 100, vatRate: 20, vatAmount: 20, totalWithVat: 120,
    depositType: "none", proposalStatus: "draft", status: "draft",
    createdAt: "2026-12-02T10:00:00Z", updatedAt: "2026-12-02T10:00:00Z",
  };
  const saved = harness.savedQuote;
  const preview = () => render().find((element) =>
    element.props.quote === harness.savedQuote && element.props.company === harness.company);
  expect(preview()).toBeDefined();
  expect(preview()!.props.quote.totalWithVat).toBe(120);
  enter("input-customer-name", "Updated Customer");
  enter("input-item-description-0", "Updated item");
  enter("input-item-unit-price-0", "200");
  expect(preview()!.props.quote).toBe(saved);
  expect(preview()!.props.quote.customerDetails).toBe("Saved Customer");

  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    expect(url).toBe("/api/quotes/19");
    expect(init.method).toBe("PATCH");
    const payload = JSON.parse(init.body);
    return Response.json({ ...saved, ...payload, totalWithVat: 240, updatedAt: "2026-12-02T11:00:00Z" });
  }));
  const saveButton = render().find((element) => element.props.onClick
    && JSON.stringify(element.props.children)?.includes("Save quote"));
  expect(saveButton).toBeDefined();
  saveButton!.props.onClick();
  await harness.request;
  expect(preview()!.props.quote.customerDetails).toBe("Updated Customer");
  expect(preview()!.props.quote.totalWithVat).toBe(240);
  expect(harness.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Quote saved" }));
});
