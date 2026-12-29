import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ActionCard } from "./action-card";
import type { AssistantAction } from "@/lib/assistant-api";

Object.assign(globalThis, { React });

const action = (status: AssistantAction["status"]): AssistantAction => ({
  id: "a1", tool: "add_job_note", title: "Add note", input: { id: 7, note: "Bring samples" }, status,
  preview: "Add the note \"Bring samples\" to Priya Nair's Wardrobe job (J-7)?",
});
const render = (value: AssistantAction) =>
  renderToStaticMarkup(createElement(ActionCard, { action: value, busy: false, onDecide: () => undefined }));

describe("assistant approval card", () => {
  it("names the customer and record before approval", () => {
    const html = render(action("pending"));
    expect(html).toContain("Priya Nair");
    expect(html).toContain("(J-7)");
    expect(html).toContain('aria-label="Approve Add the note &quot;Bring samples&quot; to Priya Nair&#x27;s Wardrobe job (J-7)?"');
    expect(html).toContain('aria-label="Cancel Add the note &quot;Bring samples&quot; to Priya Nair&#x27;s Wardrobe job (J-7)?"');
  });
  it("drops the approval question once the change is saved", () => {
    expect(render(action("succeeded"))).not.toContain("text-action-target-a1");
  });
});
