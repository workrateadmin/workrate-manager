import { afterEach, expect, test, vi } from "vitest";
import { createRequire } from "node:module";
import { once } from "node:events";
import type { Server } from "node:http";
import { createManualQuote } from "@workspace/api-client-react";
import { setBaseUrl } from "../../../../lib/api-client-react/src/custom-fetch";

const apiRequire = createRequire(new URL("../../../api-server/package.json", import.meta.url));
const clerkModule = apiRequire.resolve("@clerk/express").replace(/index\.js$/, "index.mjs");
let server: Server | undefined;

afterEach(async () => {
  setBaseUrl(null);
  if (server) {
    server.close();
    await once(server, "close");
    server = undefined;
  }
  vi.doUnmock("../../../../lib/db/src/index.ts");
  vi.doUnmock(clerkModule);
  vi.doUnmock("../../../api-server/src/services/customer-comms.ts");
  vi.doUnmock("../../../api-server/src/services/invoice-pdf.ts");
});

test("real POST /api/quotes accepts customer and line items, persists their mapping, and returns 201", async () => {
  // Exercise the real route and generated client, but never connect to a database
  // or provider. Model the canonical transaction, insert and read-after-write.
  let inserted: any;
  const savedRow = () => ({
    id: 501,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    ...inserted,
  });
  const insert = vi.fn(() => ({
    values(values: any) {
      inserted = values;
      return {
        returning: async () => [savedRow()],
      };
    },
  }));
  const select = vi.fn(() => ({
    from: (table: { table?: string }) => ({ where: () => ({ limit: async () => table.table === "quotes" ? [savedRow()] : [] }) }),
  }));
  const transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback({ insert, select }));
  vi.doMock("../../../../lib/db/src/index.ts", () => ({
    db: { insert, select, transaction },
    quotesTable: { table: "quotes" },
    companiesTable: {},
    enquiriesTable: {},
    jobsTable: {},
  }));
  vi.doMock(clerkModule, () => ({
    getAuth: () => ({ userId: "isolated-test-user" }),
  }));
  const forbiddenCall = vi.fn(() => { throw new Error("Provider call forbidden in quote creation test"); });
  vi.doMock("../../../api-server/src/services/customer-comms.ts", () => ({
    sendProposalEmail: forbiddenCall,
  }));
  vi.doMock("../../../api-server/src/services/invoice-pdf.ts", () => ({
    renderQuotePdf: forbiddenCall,
  }));
  const { default: router } = await import("../../../api-server/src/routes/manual-quotes");
  const express = apiRequire("express");
  const app = express();
  app.use(express.json());
  app.use("/api/quotes", router);
  server = app.listen(0, "127.0.0.1");
  await once(server!, "listening");
  const address = server!.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener");
  setBaseUrl(`http://127.0.0.1:${address.port}`);
  const created = await createManualQuote({
    customerName: "Alex Morgan",
    customerEmail: "alex@example.test",
    lineItems: [{ description: "Repair fence", quantity: 2.5, unitPrice: 120.5 }],
    vatRate: 20,
    depositType: "percentage",
    depositPercent: 25,
  });
  expect(insert).toHaveBeenCalledTimes(1);
  expect(inserted).toMatchObject({
    enquiryId: null,
    ownerUserId: "isolated-test-user",
    emailRecipient: "alex@example.test",
    vatRate: "20",
    depositPercent: "25",
  });
  expect(JSON.parse(inserted.brandingSnapshot).manualQuoteDetails.customerName).toBe("Alex Morgan");
  expect(inserted).not.toHaveProperty("customerName");
  expect(JSON.parse(inserted.lineItems)).toEqual([{
    description: "Repair fence", quantity: 2.5, unit: null, unitPrice: 120.5, lineTotal: 301.25,
  }]);
  expect(created).toMatchObject({
    id: 501, enquiryId: null, customerName: "Alex Morgan",
    lineItems: [{ description: "Repair fence", quantity: 2.5, unitPrice: 120.5 }],
    estimatedTotal: 301.25, vatAmount: 60.25, totalWithVat: 361.5,
    depositType: "percentage", depositPercent: 25,
  });
  expect(forbiddenCall).not.toHaveBeenCalled();
});
