import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manualRoutes = readFileSync(path.join(apiDir, "src/routes/manual-quotes.ts"), "utf8");
const enquiryRoutes = readFileSync(path.join(apiDir, "src/routes/quotes.ts"), "utf8");
const proposalRoutes = readFileSync(path.join(apiDir, "src/routes/proposals.ts"), "utf8");
const routesIndex = readFileSync(path.join(apiDir, "src/routes/index.ts"), "utf8");

test("manual quote endpoints are mounted under /quotes", () => {
  assert.match(routesIndex, /router\.use\("\/quotes",\s*manualQuotesRouter\)/);
  assert.match(manualRoutes, /router\.get\("\/",\s*requireAuth/);
  assert.match(manualRoutes, /router\.post\("\/",\s*requireAuth/);
  assert.match(manualRoutes, /router\.get\("\/:id",\s*requireAuth/);
  assert.match(manualRoutes, /router\.patch\("\/:id",\s*requireAuth/);
  assert.match(manualRoutes, /router\.post\("\/:id\/approve-and-send",\s*requireAuth/);
  assert.match(manualRoutes, /router\.post\("\/:id\/convert-to-job",\s*requireAuth/);
});

test("existing enquiry-generated quote routes remain registered", () => {
  assert.match(enquiryRoutes, /router\.get\("\/enquiries\/:id\/quote",\s*requireAuth/);
  assert.match(enquiryRoutes, /router\.post\("\/enquiries\/:id\/quote",\s*requireAuth/);
  assert.match(enquiryRoutes, /router\.patch\("\/enquiries\/:id\/quote",\s*requireAuth/);
  assert.match(enquiryRoutes, /router\.post\("\/enquiries\/:id\/quote\/approve-and-send",\s*requireAuth/);
  assert.match(enquiryRoutes, /router\.post\("\/enquiries\/:id\/quote\/resend-proposal-email",\s*requireAuth/);
  assert.match(enquiryRoutes, /router\.get\("\/enquiries\/:id\/quote\/pdf",\s*requireAuth/);
});

test("public proposals accept standalone quotes without updating a missing enquiry", () => {
  assert.match(proposalRoutes, /quote\.enquiryId == null\s*\?\s*\[\]/);
  assert.match(proposalRoutes, /quote\.enquiryId != null\)\s*\{/);
  assert.match(proposalRoutes, /quote\.ownerUserId/);
  assert.doesNotMatch(proposalRoutes, /if \(quote\.enquiryId == null\)/);
});
