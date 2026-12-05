import { describe, expect, it } from "vitest";
import { displayText, shortRecordTitle } from "./display-text";

describe("missing-value presentation", () => {
  it.each([null, undefined, "", "  ", "null", " NULL ", "undefined"])("omits missing value %s", value => {
    expect(displayText(value)).toBe("");
    expect(displayText(value, "Not provided")).toBe("Not provided");
  });
  it("preserves meaningful text rather than removing words or rewriting data", () => {
    expect(displayText(" Null Island ")).toBe("Null Island");
    expect(displayText("Specification: null joint clearance")).toBe("Specification: null joint clearance");
  });
  it("keeps headers short and excludes subsequent description lines", () => {
    expect(shortRecordTitle("Garage gates\nFull specification")).toBe("Garage gates");
    expect(shortRecordTitle("a".repeat(100))).toHaveLength(62);
    expect(shortRecordTitle("a".repeat(100))).toMatch(/…$/);
    expect(shortRecordTitle("null")).toBe("");
  });
});
