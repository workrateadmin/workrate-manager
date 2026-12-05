/** Pure helpers for the Enquiries inbox / detail workspace. */

export type InboxFilter = "all" | "new" | "qualified" | "quoted" | "closed";

export const INBOX_FILTERS: { value: InboxFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "new", label: "New" },
  { value: "qualified", label: "Qualified" },
  { value: "quoted", label: "Quoted" },
  { value: "closed", label: "Closed" },
];

const FILTER_STATUSES: Record<Exclude<InboxFilter, "all">, string[]> = {
  new: ["new_enquiry"],
  qualified: ["reviewing", "survey_required"],
  quoted: ["quote_sent"],
  closed: ["won", "lost"],
};

export const STATUS_LABELS: Record<string, string> = {
  new_enquiry: "New",
  reviewing: "Qualified",
  survey_required: "Survey required",
  quote_sent: "Quoted",
  won: "Won",
  lost: "Lost",
};

export function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status.replace(/_/g, " ");
}

export function matchesFilter(status: string, filter: InboxFilter): boolean {
  if (filter === "all") return true;
  return FILTER_STATUSES[filter].includes(status);
}

export interface InboxEnquiry {
  id: number;
  customerName: string;
  projectType?: string | null;
  location?: string | null;
  customerEmail?: string | null;
  customerPhone?: string | null;
  status: string;
  createdAt: string;
}

export function filterEnquiries<T extends InboxEnquiry>(list: T[], filter: InboxFilter, search: string): T[] {
  const q = search.trim().toLowerCase();
  return list
    .filter((e) => matchesFilter(e.status, filter))
    .filter((e) =>
      !q ||
      [e.customerName, e.projectType, e.location, e.customerEmail, e.customerPhone]
        .some((v) => (v ?? "").toLowerCase().includes(q)),
    )
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

/** "4 mins ago", "Yesterday", "12 Mar" */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const diffMin = Math.floor((now.getTime() - d.getTime()) / 60000);
  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin} min${diffMin === 1 ? "" : "s"} ago`;
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayMs = 86400000;
  if (d.getTime() >= startToday) {
    const h = Math.floor(diffMin / 60);
    return `${h} hr${h === 1 ? "" : "s"} ago`;
  }
  if (d.getTime() >= startToday - dayMs) return "Yesterday";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** Split a free-text requirement into readable lines, flagging measurement-like lines. */
export function requirementLines(text: string | null | undefined): { text: string; isMeasurement: boolean }[] {
  if (!text) return [];
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => ({
      text: l,
      isMeasurement: /\d+(\.\d+)?\s*(mm|cm|m|metres?|meters?|ft|feet|in|")\b|\d\s*[x×]\s*\d/i.test(l),
    }));
}

export type QuoteState = "loading" | "none" | "exists" | "error";
export type JobsState = "loading" | "ok" | "error";

export type NextStep =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "view-job"; jobId: number }
  | { kind: "create-quote" }
  | { kind: "view-quote"; canConvert: boolean; jobsUnknown: boolean };

/**
 * Decide the contextual next step. Never offers a create action when the
 * existence of the record could not be confirmed (prevents duplicates).
 */
export function nextStep(input: {
  quote: QuoteState;
  jobs: JobsState;
  existingJobId?: number | null;
  canConvert?: boolean;
}): NextStep {
  if (input.existingJobId) return { kind: "view-job", jobId: input.existingJobId };
  if (input.quote === "loading") return { kind: "loading" };
  if (input.quote === "error") return { kind: "error", message: "Couldn't check for an existing quote." };
  if (input.quote === "none") {
    if (input.jobs === "error") return { kind: "error", message: "Couldn't check for an existing job." };
    if (input.jobs === "loading") return { kind: "loading" };
    return { kind: "create-quote" };
  }
  return {
    kind: "view-quote",
    canConvert: input.jobs === "ok" && !!input.canConvert,
    jobsUnknown: input.jobs !== "ok",
  };
}

/** Treat a 404 from the quote endpoint as "no quote", anything else as an error. */
export function quoteStateFrom(q: { isLoading: boolean; data?: unknown; error?: unknown }): QuoteState {
  if (q.isLoading) return "loading";
  if (q.data) return "exists";
  if (q.error) {
    const status = (q.error as { status?: number })?.status;
    return status === 404 ? "none" : "error";
  }
  return "none";
}

/** Accepts canonical inbox filters and raw enquiry statuses (e.g. ?filter=new_enquiry). */
export function parseFilterParam(value: string | null | undefined): InboxFilter {
  if (!value) return "all";
  if (INBOX_FILTERS.some((f) => f.value === value)) return value as InboxFilter;
  for (const [k, statuses] of Object.entries(FILTER_STATUSES)) {
    if (statuses.includes(value)) return k as InboxFilter;
  }
  return "all";
}
