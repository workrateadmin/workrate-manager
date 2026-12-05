import { expect, it } from "vitest";
import { canCreateJobFromQuote } from "./quote-flow";

it("hides duplicate Job creation once quote conversion has linked a Job", () => {
  const quote = { id: 12, enquiryId: null, status: "accepted" };
  expect(canCreateJobFromQuote(quote, [])).toBe(true);
  expect(canCreateJobFromQuote(quote, [{ id: 22, quoteId: 12 }])).toBe(false);
  expect(canCreateJobFromQuote({ ...quote, jobId: 22 }, [])).toBe(false);
  expect(canCreateJobFromQuote({ ...quote, enquiryId: 2 }, [{ id: 22, enquiryId: 2, quoteId: 99 }])).toBe(false);
});

it("retains acceptance and received-deposit safeguards", () => {
  const quote = { id: 12, enquiryId: null, status: "draft" };
  expect(canCreateJobFromQuote(quote, [])).toBe(false);
  expect(canCreateJobFromQuote({ ...quote, status: "accepted", depositAmount: 200 }, [])).toBe(false);
  expect(canCreateJobFromQuote({ ...quote, status: "accepted", depositAmount: 200, depositPaidAt: "2026-12-05" }, [])).toBe(true);
});
