import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateManualQuoteDeposit,
  calculateManualQuoteTotals,
  normalizeManualQuoteLineItems,
  quotePipelineStatus,
} from "../src/lib/manual-quote-financials";

test("manual quote totals round line items and VAT to pennies", () => {
  const items = normalizeManualQuoteLineItems([
    { description: "Fit tap", quantity: 1.5, unit: "hours", unitPrice: 42.25 },
    { description: "Tap", quantity: 1, unitPrice: 80 },
  ]);
  assert.deepEqual(items.map((item) => item.lineTotal), [63.38, 80]);
  assert.deepEqual(calculateManualQuoteTotals(items, 20), {
    subtotal: 143.38,
    vatAmount: 28.68,
    totalWithVat: 172.06,
  });
});

test("manual quote line items and VAT reject invalid values", () => {
  assert.throws(
    () => normalizeManualQuoteLineItems([{ description: " ", quantity: 1, unitPrice: 2 }]),
    /description/,
  );
  assert.throws(
    () => normalizeManualQuoteLineItems([{ description: "Work", quantity: 0, unitPrice: 2 }]),
    /quantities/,
  );
  assert.throws(
    () => calculateManualQuoteTotals([], 101),
    /VAT rate/,
  );
});

test("manual quote deposits honor none, fixed, and percentage settings", () => {
  assert.deepEqual(calculateManualQuoteDeposit(100, "none", null, null), {
    depositAmount: 0,
    remainingBalance: 100,
  });
  assert.deepEqual(calculateManualQuoteDeposit(100, "fixed", null, 130), {
    depositAmount: 100,
    remainingBalance: 0,
  });
  assert.deepEqual(calculateManualQuoteDeposit(100, "percentage", 25, null), {
    depositAmount: 25,
    remainingBalance: 75,
  });
  assert.throws(
    () => calculateManualQuoteDeposit(100, "percentage", 120, null),
    /percentage/,
  );
});

test("manual proposal statuses share the existing Quotes pipeline filters", () => {
  assert.equal(quotePipelineStatus(null, "draft", "draft"), "reviewing");
  assert.equal(quotePipelineStatus(null, "sent", "sent"), "quote_sent");
  assert.equal(quotePipelineStatus(null, "accepted", "accepted"), "won");
  assert.equal(quotePipelineStatus(null, "accepted", "deposit_paid"), "won");
  assert.equal(quotePipelineStatus(null, "sent", "declined"), "lost");
  assert.equal(quotePipelineStatus("won", "draft", "draft"), "won");
});
