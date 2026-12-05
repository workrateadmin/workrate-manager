import { describe, expect, it } from "vitest";
import { invoiceFromDepositConflict } from "./use-quote-payment-authority";

describe("Quote receipt dialog opened before conversion", () => {
  it("uses only the explicit Invoice destination authorized by the server", () => {
    expect(invoiceFromDepositConflict({ status: 409, data: { invoiceId: 42 } })).toBe(42);
  });
  it("never guesses a destination for ambiguous, unauthorized or invalid responses", () => {
    for (const response of [
      null, {}, { status: 409, data: {} },
      { status: 404, data: { invoiceId: 42 } },
      { status: 409, data: { invoiceId: "42" } },
      { status: 409, data: { invoiceId: -1 } },
      { status: 409, data: { invoiceId: 1.5 } },
    ]) expect(invoiceFromDepositConflict(response)).toBeUndefined();
  });
});
