import { describe, expect, it } from "vitest";
import { filterJobs, invoicesForJob, paymentSummary, workflowSteps, nextAction, projectDetails, quoteHref } from "./job-workspace";

const job = (o: Record<string, unknown> = {}) => ({ id: 1, status: "In Progress", customerName: "James Clark", location: "Watford", ...o });
const now = new Date(2025, 0, 22);

describe("filterJobs", () => {
  const jobs = [job(), job({ id: 2, status: "Completed", customerName: "Emma Green", location: "St Albans" })];
  it("filters by tab and searches name/location/ref", () => {
    expect(filterJobs(jobs, "active", "").map((j) => j.id)).toEqual([1]);
    expect(filterJobs(jobs, "completed", "").map((j) => j.id)).toEqual([2]);
    expect(filterJobs(jobs, "all", "albans").map((j) => j.id)).toEqual([2]);
    expect(filterJobs(jobs, "all", "j-1").map((j) => j.id)).toEqual([1]);
  });
});

describe("paymentSummary", () => {
  const invoices = [
    { id: 1, jobId: 1, status: "paid", totalWithVat: 1000 },
    { id: 2, jobId: 1, status: "sent", totalWithVat: 2000, depositPaidAmount: 500, dueDate: "2025-01-10" },
    { id: 3, jobId: 1, status: "draft", totalWithVat: 9000 },
    { id: 4, jobId: 2, status: "sent", totalWithVat: 700 },
  ];
  it("aggregates all linked invoices without double-counting deposits", () => {
    const s = paymentSummary(invoicesForJob(invoices, 1), now);
    expect(s).toEqual({ invoiced: 3000, paid: 1500, outstanding: 1500, sentCount: 2, draftCount: 1, overdueCount: 1 });
  });
});

describe("workflow + next action", () => {
  it("standalone job without quote suggests creating a quote", () => {
    const steps = workflowSteps(job(), false, []);
    expect(steps.map((s) => s.state)).toEqual(["todo", "current", "todo", "todo"]);
    expect(nextAction(job(), false, [])).toMatchObject({ kind: "link", href: "/quotes/new?jobId=1" });
  });
  it("completed and fully paid is done", () => {
    const inv = [{ id: 1, status: "paid", totalWithVat: 100 }];
    const j = job({ enquiryId: 5, status: "Completed" });
    expect(workflowSteps(j, true, inv).every((s) => s.state === "done")).toBe(true);
    expect(nextAction(j, true, inv).kind).toBe("none");
  });
  it("completed with no invoice prompts final invoice", () => {
    expect(nextAction(job({ status: "Completed" }), true, [])).toMatchObject({ tab: "invoice" });
  });
});

it("projectDetails merges job and enquiry summaries", () => {
  const d = projectDetails(JSON.stringify({ summary: "Gates" }), JSON.stringify({ summary: "x", measurements: "2.6m x 1.8m" }));
  expect(d).toEqual({ summary: "Gates", measurements: "2.6m x 1.8m", materials: "" });
});

it("quoteHref routes manual vs enquiry quotes", () => {
  expect(quoteHref({ id: 3, enquiryId: null })).toBe("/quotes/manual/3");
  expect(quoteHref({ id: 3, enquiryId: 9 })).toBe("/quotes/9");
});
