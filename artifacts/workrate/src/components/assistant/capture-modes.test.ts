import { describe, it, expect } from "vitest";
import { CAPTURE_MODES, MODE_LABEL, stepMode, swipeDirection } from "./capture-modes";

describe("capture modes (UI only)", () => {
  it("lists the three sections in order", () => {
    expect(CAPTURE_MODES.map((m) => MODE_LABEL[m])).toEqual(["Quotes", "Enquiries", "Invoices"]);
  });
  it("steps and clamps at the ends", () => {
    expect(stepMode("quotes", 1)).toBe("enquiries");
    expect(stepMode("quotes", -1)).toBe("quotes");
    expect(stepMode("invoices", 1)).toBe("invoices");
  });
  it("detects horizontal swipes only", () => {
    expect(swipeDirection(-50, 0)).toBe(1);
    expect(swipeDirection(50, 0)).toBe(-1);
    expect(swipeDirection(10, 0)).toBe(0);
    expect(swipeDirection(40, 60)).toBe(0);
  });
});
