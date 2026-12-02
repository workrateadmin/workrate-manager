import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { state } from "./proposal-email-context";
import { sendProposalEmail } from "../src/services/customer-comms";
import { getWorkRatePublicUrl } from "../src/lib/public-url";

const liveUrl = "https://workrate-manager-759419673712.europe-west1.run.app";
const params = {
  customerName: "Synthetic Customer",
  customerEmail: "synthetic@example.test",
  projectType: "Synthetic project",
  totalWithVat: 120,
  depositAmount: null,
  proposalToken: "synthetic-token",
  proposalBaseUrl: liveUrl,
};
const company = { name: "Synthetic Company", email: "reply@example.test", proposalEmailEnabled: true };

beforeEach(() => {
  // This suite runs in a separate process with only a fake provider.
  process.env.WORKRATE_ENV = "production";
  process.env.RESEND_API_KEY = "synthetic-key-never-used-on-network";
  state.quote = {
    id: 100, enquiryId: null, documentType: "quote", totalWithVat: "120",
    customerDetails: "Synthetic Customer\nsynthetic@example.test",
    proposalToken: params.proposalToken, updatedAt: new Date(),
    brandingSnapshot: JSON.stringify({ manualQuoteDetails: { termsAndConditions: "Synthetic terms" } }),
  };
  state.enquiry = null;
  state.updates.length = state.sends.length = state.logs.length = state.pdfs.length = 0;
  state.providerError = null;
  state.pdfFailure = false;
});

for (const manual of [true, false]) {
  test(`${manual ? "manual" : "enquiry-generated"} proposal uses the verified-domain sender, production URL and PDF`, async () => {
    if (!manual) {
      state.quote.enquiryId = 23;
      state.enquiry = { customerName: "Enquiry Customer", customerEmail: "enquiry@example.test", projectType: "Enquiry work" };
    }
    const result = await sendProposalEmail(100, params, company);
    assert.equal(result.emailStatus, "sent");
    assert.equal(state.sends.length, 1);
    const payload = state.sends[0];
    assert.equal(payload.from, "Synthetic Company via WorkRate <notifications@work-rate.uk>");
    assert.equal(payload.replyTo, company.email);
    assert.equal(payload.to[0], manual ? params.customerEmail : state.enquiry!.customerEmail);
    assert.ok(payload.html.includes(`${liveUrl}/proposal/synthetic-token`));
    assert.ok(!payload.html.includes("replit.app"));
    assert.ok(payload.attachments[0].content.length > 0);
    assert.equal(state.updates[0].emailDeliveryStatus, "sent");
    assert.ok(state.updates[0].emailSentAt instanceof Date);
    assert.equal(state.logs.length, 0);
  });
}

test("missing key persists an actionable reference without PDF or provider calls", async () => {
  delete process.env.RESEND_API_KEY;
  const result = await sendProposalEmail(100, params, company);
  assert.equal(result.emailStatus, "not_configured");
  assert.match(result.emailError!, /existing RESEND_API_KEY secret.*Reference:/);
  assert.equal(state.sends.length, 0);
  assert.equal(state.pdfs.length, 0);
  assert.equal(state.logs[0].reason, "missing_resend_api_key");
  assert.ok(result.emailError!.includes(state.logs[0].reference));
  assert.equal(state.updates[0].emailError, result.emailError);
});

test("provider failure logs only an allowed error code, not raw messages, tokens or recipient data", async () => {
  state.providerError = { name: "validation_error", message: "synthetic-key-never-used-on-network synthetic@example.test private-provider-details" };
  const result = await sendProposalEmail(100, params, company);
  assert.equal(result.emailStatus, "failed");
  assert.equal(state.logs[0].providerCode, "validation_error");
  const serialized = JSON.stringify([result, state.logs, state.updates[0].emailError]);
  for (const sensitive of ["synthetic-key-never-used-on-network", "synthetic@example.test", "synthetic-token", "private-provider-details"]) {
    assert.ok(!serialized.includes(sensitive));
  }
  assert.ok(result.emailError!.includes(state.logs[0].reference));
  assert.equal(state.updates[0].emailSentAt, undefined);
});

test("PDF failure has a safe reference and never attempts delivery", async () => {
  state.pdfFailure = true;
  const result = await sendProposalEmail(100, params, company);
  assert.equal(result.emailStatus, "failed");
  assert.equal(state.logs[0].stage, "pdf_preparation");
  assert.ok(!JSON.stringify(state.logs).includes("Sensitive PDF"));
  assert.equal(state.sends.length, 0);
});

test("company settings, missing recipient and environment policy are enforced before sending", async () => {
  assert.equal((await sendProposalEmail(100, params, { ...company, proposalEmailEnabled: false })).emailStatus, "disabled");
  assert.equal((await sendProposalEmail(100, { ...params, customerEmail: null }, company)).emailStatus, "no_recipient");
  process.env.WORKRATE_ENV = "staging";
  process.env.WORKRATE_NON_PRODUCTION_CUSTOMER_COMMS_ENABLED = "false";
  assert.equal((await sendProposalEmail(100, params, company)).emailStatus, "disabled");
  assert.equal(state.sends.length, 0);
  assert.equal(state.pdfs.length, 0);
});

test("public URL is explicit outside development and never falls back to a Replit host", () => {
  assert.equal(getWorkRatePublicUrl({ WORKRATE_ENV: "production", WORKRATE_PUBLIC_URL: `${liveUrl}/` }), liveUrl);
  assert.throws(() => getWorkRatePublicUrl({ WORKRATE_ENV: "production", REPLIT_DOMAINS: "old.replit.app" }), /WORKRATE_PUBLIC_URL/);
});

for (const enquiryId of [null, 23]) {
  test(`proposal email and its PDF use the invoice-compatible frozen brand (${enquiryId ?? "manual"})`, async () => {
    state.quote.enquiryId = enquiryId;
    if (enquiryId) state.enquiry = { customerName: "Enquiry Customer", customerEmail: "enquiry@example.test" };
    const brand = {
      name: "Original Brand", email: "original@example.test", phone: "012345",
      address: "Original address", documentMode: "custom",
      logoUrl: "/objects/uploads/original.png", brandColourPrimary: "#123456",
    };
    state.quote.brandingSnapshot = JSON.stringify(brand);
    const result = await sendProposalEmail(100, params, { ...company, name: "Renamed Company", logoUrl: "/new.png" });
    assert.equal(result.emailStatus, "sent");
    assert.match(state.sends[0].html, /Original Brand/);
    assert.ok(state.sends[0].html.includes(`${liveUrl}${brand.logoUrl}`));
    assert.ok(!state.sends[0].html.includes("Renamed Company"));
    assert.equal(state.pdfs[0].company.name, brand.name);
    assert.equal(state.pdfs[0].company.logoUrl, brand.logoUrl);
    assert.equal(state.sends[0].replyTo, brand.email);
  });
}
