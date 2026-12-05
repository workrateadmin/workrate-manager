import { describe, expect, it } from "vitest";
import { parseFilterParam, filterEnquiries, matchesFilter, relativeTime, requirementLines, nextStep, quoteStateFrom } from "./enquiry-inbox";

const e = (id: number, status: string, createdAt: string, extra: object = {}) => ({ id, customerName: `C${id}`, status, createdAt, ...extra });

describe("filters", () => {
  it("maps inbox filters to statuses", () => {
    expect(matchesFilter("reviewing", "qualified")).toBe(true);
    expect(matchesFilter("quote_sent", "new")).toBe(false);
    expect(matchesFilter("won", "closed")).toBe(true);
  });
  it("searches and sorts newest first", () => {
    const list = [e(1, "new_enquiry", "2024-01-01", { location: "Watford" }), e(2, "new_enquiry", "2024-02-01", { location: "Watford" }), e(3, "new_enquiry", "2024-03-01")];
    expect(filterEnquiries(list, "all", "watford").map((x) => x.id)).toEqual([2, 1]);
  });
});

describe("relativeTime", () => {
  const now = new Date(2024, 4, 10, 12, 0);
  it("formats", () => {
    expect(relativeTime(new Date(2024, 4, 10, 11, 56).toISOString(), now)).toBe("4 mins ago");
    expect(relativeTime(new Date(2024, 4, 9, 9, 0).toISOString(), now)).toBe("Yesterday");
  });
});

describe("requirementLines", () => {
  it("flags measurements", () => {
    const lines = requirementLines("Pair of timber gates.\nApprox. 2.6m wide × 1.8m high.");
    expect(lines).toHaveLength(2);
    expect(lines[1].isMeasurement).toBe(true);
    expect(lines[0].isMeasurement).toBe(false);
  });
});

describe("nextStep", () => {
  it("prefers existing job", () => {
    expect(nextStep({ quote: "error", jobs: "ok", existingJobId: 5 })).toEqual({ kind: "view-job", jobId: 5 });
  });
  it("never offers create when quote unknown", () => {
    expect(nextStep({ quote: "error", jobs: "ok" }).kind).toBe("error");
    expect(nextStep({ quote: "none", jobs: "error" }).kind).toBe("error");
    expect(nextStep({ quote: "none", jobs: "ok" }).kind).toBe("create-quote");
  });
  it("blocks convert when jobs unknown", () => {
    expect(nextStep({ quote: "exists", jobs: "error", canConvert: true })).toEqual({ kind: "view-quote", canConvert: false, jobsUnknown: true });
  });
  it("treats only 404 as no quote", () => {
    expect(quoteStateFrom({ isLoading: false, error: { status: 404 } })).toBe("none");
    expect(quoteStateFrom({ isLoading: false, error: { status: 500 } })).toBe("error");
  });
});

describe("parseFilterParam", () => {
  it("accepts aliases", () => {
    expect(parseFilterParam("new_enquiry")).toBe("new");
    expect(parseFilterParam("quoted")).toBe("quoted");
    expect(parseFilterParam("survey_required")).toBe("qualified");
    expect(parseFilterParam("bogus")).toBe("all");
  });
});
