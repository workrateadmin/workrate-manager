import { beforeEach, describe, it, expect, vi } from "vitest";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Router } from "wouter";
import type { AssistantAction } from "@/lib/assistant-api";
import { ActionCard } from "./action-card";
import { actionPresentation, publicReply } from "./action-presentation";
const quote: AssistantAction = {
  id: "internal-action-secret", tool: "create_draft_quote", status: "succeeded", title: "create_draft_quote succeeded",
  input: { customerName: "James Clark", projectType: "Gates", location: "Watford", projectDescription: "Pair of garage gates, 2.6 metres wide and 1.8 metres high. Frameless and brace style. Painted white.", lineItems: [{ description: "Gates", quantity: 1, unitPrice: 0 }] },
  result: { text: `Saved.\n\n${JSON.stringify({ id: 123, customerName: "James Clark", projectType: "Gates", location: "Watford", projectDescription: "Pair of garage gates. Dimensions: 2.6m wide × 1.8m high. Frameless and brace style. Painted white.", notes: "", lineItems: [{ description: "Gates", quantity: 1, unitPrice: 0 }], brandingIdentity: { name: "Clark Gates", logoUrl: "/objects/company-logo.png" } })}`, href: "/quotes/manual/123" },
};
beforeEach(() => vi.stubGlobal("React", React));
function html(action: AssistantAction) {
  return renderToStaticMarkup(createElement(Router, { ssrPath: "/" }, createElement(ActionCard, { action, busy: false, onDecide: () => undefined })));
}
describe("customer-facing confirmations", () => {
  it("shows a useful saved quote summary, not execution output", () => {
    const output = html(quote);
    for (const text of ["Draft quote saved", "James Clark", "Gates", "Watford", "Measurements saved", "Specification saved", "Company branding applied", "Pricing still required", "Open Quote"]) expect(output).toContain(text);
    expect(output).not.toContain("create_draft_quote");
    expect(output).not.toContain("succeeded");
    expect(output).not.toContain("do not display");
    expect(output).not.toContain("<pre");
    expect(output).not.toContain("Edit values");
  });
  it("uses the same clean cards for enquiries and invoices", () => {
    for (const tool of ["create_enquiry", "read_unpaid_invoices"]) {
      const output = html({ ...quote, tool, result: { text: 'Found records.\n\n[{"invoiceNumber":"INV-2026-1","total":"900.00","ownerUserId":"private-owner"}]', href: tool.includes("invoice") ? "/invoices" : "/enquiries/2" } });
      expect(output).not.toContain(tool);
      expect(output).not.toContain("succeeded");
      expect(output).not.toContain("private-owner");
      expect(output).not.toContain("<pre");
    }
  });
  it("does not show technical model replies and preserves safe clarifications", () => {
    expect(publicReply('create_draft_quote succeeded {"id":1}')).toBe("");
    expect(publicReply("What finish would you like?")).toBe("What finish would you like?");
  });
  it("uses friendly error wording without changing the action status", () => {
    expect(actionPresentation({ ...quote, status: "failed" }).title).toBe("Not saved");
  });
  it("distinguishes proposed, saving, completed, and failed Job cost changes", () => {
    const update = {
      ...quote,
      tool: "update_job_cost",
      input: { id: 1047, costId: 42, kind: "direct", description: "Parking", amount: 42.5, category: "Travel" },
      preview: "Change cost #42 on James Clark's Job J-1047: Delivery to Parking; amount £35.00 to £42.50; category Transport to Travel?",
    } as AssistantAction;
    expect(actionPresentation({ ...update, status: "pending" }).title).toBe("Review job cost");
    expect(html({ ...update, status: "pending" })).toContain("Change cost #42");
    expect(html({ ...update, status: "pending" })).toContain("Job J-1047");
    expect(actionPresentation({ ...update, status: "approved" }).title).toBe("I’m updating the job cost");
    const completed = {
      ...update,
      status: "succeeded",
      result: { text: "I've updated cost #42 on James Clark's Job J-1047: Delivery is now Parking at £42.50, category Travel." },
    } as AssistantAction;
    expect(actionPresentation(completed).title).toBe("I’ve updated the job cost");
    expect(html(completed)).toContain("I&#x27;ve updated cost #42");
    expect(html(completed)).toContain("Job J-1047");
    expect(actionPresentation({ ...update, status: "failed" }).title).toBe("Job cost not updated");
  });
  it("does not claim saved measurements when they exist only in the proposal", () => {
    const withoutDimensions = { ...quote, result: { text: `Saved.\n\n${JSON.stringify({ id: 123, customerName: "James Clark", projectType: "Gates", location: "Watford", projectDescription: "Pair of garage gates.", notes: "", lineItems: [] })}`, href: "/quotes/manual/123" } };
    const output = html(withoutDimensions);
    expect(output).not.toContain("Measurements captured");
    expect(output).toContain("Specification saved");
  });
  it("does not show saved or open a Quote when persisted result and link IDs disagree", () => {
    const mismatched = { ...quote, result: { ...quote.result!, href: "/quotes/manual/124" } };
    const output = html(mismatched);
    expect(output).toContain("Quote not confirmed");
    expect(output).toContain("couldn’t confirm that a quote was saved");
    expect(output).not.toContain("Draft quote saved");
    expect(output).not.toContain("Open Quote");
  });
  it("keeps proposals awaiting explicit approval with human-readable item values", () => {
    const output = html({ ...quote, status: "pending", input: { ...quote.input, lineItems: [{ description: "Garage gates", quantity: 2, unitPrice: 450, unit: "item" }] } });
    expect(output).toContain("Approve");
    expect(output).toContain("Garage gates");
    expect(output).toContain("450.00");
    expect(output).not.toContain("unitPrice");
    expect(output).not.toContain("create_draft_quote");
    expect(output).not.toContain("<pre");
  });
});
