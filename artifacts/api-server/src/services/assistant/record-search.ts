import {
  and, desc, eq, gte, ilike, inArray, isNotNull, isNull, lt, lte, not, or,
  sql, type SQL,
} from "drizzle-orm";
import {
  db, calendarEventsTable, enquiriesTable, jobsTable, quotesTable,
} from "@workspace/db";
import { owner, jobScope, quoteScope } from "./scope";
import type { SearchMatchQuality, SearchRecordsInput } from "./contracts";

type SearchTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type SearchRecordType = "enquiry" | "quote" | "invoice" | "job" | "calendar_event";
type SearchableValue = { value: string | null | undefined; weight: number };
type SearchRecord = {
  type: SearchRecordType;
  id: number;
  label: string;
  customerName: string | null;
  project: string | null;
  description: string | null;
  location: string | null;
  status: string | null;
  testRecord?: boolean | null;
  reference: string;
  createdAt: string | null;
  updatedAt: string | null;
  scheduledAt: string | null;
  completedAt: string | null;
  href: string;
  matchQuality: SearchMatchQuality;
  searchable: SearchableValue[];
  score: number;
};

const recordTypes: SearchRecordType[] = ["enquiry", "quote", "invoice", "job", "calendar_event"];
const genericTerms = new Set([
  "a", "an", "and", "are", "about", "at", "by", "find", "for", "from", "got", "have",
  "in", "is", "it", "latest", "last", "me", "most", "my", "of", "on", "please", "recent",
  "show", "the", "this", "to", "under", "what", "which", "with", "work", "job", "jobs",
  "customer", "customers", "enquiry", "enquiries", "quote", "quotes", "invoice", "invoices",
  "schedule", "calendar", "record", "records", "recently", "created", "updated", "newest",
  "oldest", "active", "upcoming", "completed", "outstanding", "open",
]);

const todayLondon = (now = new Date()) => new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
}).format(now);

function londonDayStart(day: string) {
  const probe = new Date(`${day}T12:00:00.000Z`);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(probe);
  const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const localAsUtc = Date.UTC(
    Number(value.year), Number(value.month) - 1, Number(value.day),
    Number(value.hour), Number(value.minute), Number(value.second),
  );
  const offset = localAsUtc - probe.getTime();
  return new Date(Date.parse(`${day}T00:00:00.000Z`) - offset);
}

function nextDay(day: string) {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function shiftDay(day: string, amount: number) {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function shiftMonth(day: string, amount: number) {
  const date = new Date(`${day.slice(0, 7)}-01T00:00:00.000Z`);
  date.setUTCMonth(date.getUTCMonth() + amount);
  return date.toISOString().slice(0, 10);
}

export function relativeDateRange(
  window: NonNullable<SearchRecordsInput["dateWindow"]>,
  now = new Date(),
) {
  const today = todayLondon(now);
  const weekday = new Date(`${today}T00:00:00.000Z`).getUTCDay();
  const monday = shiftDay(today, -((weekday + 6) % 7));
  const thisMonth = `${today.slice(0, 7)}-01`;
  const nextMonth = shiftMonth(thisMonth, 1);
  const lastMonth = shiftMonth(thisMonth, -1);
  switch (window) {
    case "today": return { from: today, to: today };
    case "tomorrow": {
      const tomorrow = shiftDay(today, 1);
      return { from: tomorrow, to: tomorrow };
    }
    case "last_week": return { from: shiftDay(monday, -7), to: shiftDay(monday, -1) };
    case "this_week": return { from: monday, to: shiftDay(monday, 6) };
    case "next_week": return { from: shiftDay(monday, 7), to: shiftDay(monday, 13) };
    case "last_month": return { from: lastMonth, to: shiftDay(thisMonth, -1) };
    case "this_month": return { from: thisMonth, to: shiftDay(nextMonth, -1) };
    case "next_month": return { from: nextMonth, to: shiftDay(shiftMonth(nextMonth, 1), -1) };
  }
}

function resolveRelativeDateWindow(input: SearchRecordsInput): SearchRecordsInput {
  if (!input.dateField || !input.dateWindow) return input;
  const { from, to } = relativeDateRange(input.dateWindow);
  const fromKey = `${input.dateField.replace("At", "")}From` as
    "createdFrom" | "updatedFrom" | "scheduledFrom" | "completedFrom";
  const toKey = `${input.dateField.replace("At", "")}To` as
    "createdTo" | "updatedTo" | "scheduledTo" | "completedTo";
  const existingFrom = input[fromKey];
  const existingTo = input[toKey];
  return {
    ...input,
    [fromKey]: existingFrom && existingFrom > from ? existingFrom : from,
    [toKey]: existingTo && existingTo < to ? existingTo : to,
  };
}

function timestampRange(column: any, from?: string, to?: string): SQL | undefined {
  const filters: SQL[] = [];
  if (from) filters.push(gte(column, londonDayStart(from)));
  if (to) filters.push(lt(column, londonDayStart(nextDay(to))));
  return and(...filters);
}

function textDateRange(column: any, from?: string, to?: string): SQL | undefined {
  const filters: SQL[] = [];
  if (from) filters.push(gte(column, from));
  if (to) filters.push(lt(column, nextDay(to)));
  return and(...filters);
}

function effectiveScheduledFrom(input: SearchRecordsInput) {
  const upcomingStart = input.statusGroup === "upcoming" ? todayLondon() : undefined;
  if (input.scheduledFrom && upcomingStart) return input.scheduledFrom > upcomingStart ? input.scheduledFrom : upcomingStart;
  return input.scheduledFrom ?? upcomingStart;
}

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function queryTerms(query?: string, excludedNumber?: number) {
  if (!query) return [];
  return [...new Set(query.toLowerCase().match(/[a-z0-9]+/g) ?? [])]
    .filter(term => term.length > 1 && !genericTerms.has(term) && term !== String(excludedNumber ?? ""))
    .slice(0, 8);
}

function matchTerms(columns: any[], terms: string[], isTestColumn?: any): SQL | undefined {
  if (!terms.length) return undefined;
  return and(...terms.map(term => {
    const matches = columns.map(column => ilike(column, `%${escapeLike(term)}%`));
    if (term === "test" && isTestColumn) matches.push(eq(isTestColumn, true));
    return or(...matches);
  }));
}

function dateFilters(column: any, from?: string, to?: string) {
  return textDateRange(column, from, to);
}

function jobScheduledFilter(from?: string, to?: string, upcoming = false): SQL | undefined {
  const start = from ?? (upcoming ? todayLondon() : undefined);
  const columns = [
    jobsTable.siteSurveyDate,
    jobsTable.installationStartDate,
    jobsTable.installationEndDate,
    jobsTable.installDate,
  ];
  return or(...columns.map(column => textDateRange(column, start, to)));
}

function jobGroupFilter(group?: SearchRecordsInput["statusGroup"]): SQL | undefined {
  switch (group) {
    case "active":
    case "outstanding":
      return and(not(eq(jobsTable.status, "Completed")), isNull(jobsTable.completedAt));
    case "completed":
      return or(eq(jobsTable.status, "Completed"), isNotNull(jobsTable.completedAt));
    case "upcoming":
      return and(
        not(eq(jobsTable.status, "Completed")),
        isNull(jobsTable.completedAt),
        jobScheduledFilter(undefined, undefined, true),
      );
    default:
      return undefined;
  }
}

function statusFilter(type: SearchRecordType, status?: string): SQL | undefined {
  if (!status) return undefined;
  const pattern = escapeLike(status.trim());
  if (type === "job") return ilike(jobsTable.status, pattern);
  if (type === "enquiry") return ilike(enquiriesTable.status, pattern);
  if (type === "calendar_event") {
    return or(ilike(calendarEventsTable.status, pattern), ilike(calendarEventsTable.eventType, pattern));
  }
  if (type === "quote") {
    return and(eq(quotesTable.documentType, "quote"), or(
      ilike(quotesTable.status, pattern), ilike(quotesTable.proposalStatus, pattern),
    ));
  }
  return and(eq(quotesTable.documentType, "invoice"), ilike(quotesTable.status, pattern));
}

function groupFilter(type: SearchRecordType, group?: SearchRecordsInput["statusGroup"]): SQL | undefined {
  if (!group) return undefined;
  if (type === "job") return jobGroupFilter(group);
  if (type === "calendar_event") {
    if (group === "completed") return eq(calendarEventsTable.status, "completed");
    if (group === "upcoming") return and(
      eq(calendarEventsTable.status, "scheduled"),
      gte(calendarEventsTable.startsAt, new Date()),
    );
    if (group === "active" || group === "outstanding") return eq(calendarEventsTable.status, "scheduled");
  }
  if (type === "enquiry") {
    if (group === "completed") return inArray(enquiriesTable.status, ["won", "lost"]);
    if (group === "upcoming") return inArray(enquiriesTable.status, ["new_enquiry", "reviewing", "survey_required"]);
    if (group === "active" || group === "outstanding") return not(inArray(enquiriesTable.status, ["won", "lost"]));
  }
  if (type === "invoice") {
    if (group === "completed") return or(eq(quotesTable.status, "paid"), isNotNull(quotesTable.paidAt));
    if (group === "outstanding" || group === "active") {
      return and(
        isNull(quotesTable.paidAt),
        not(inArray(quotesTable.status, ["paid", "draft", "void", "cancelled"])),
      );
    }
    if (group === "upcoming") return and(
      isNull(quotesTable.paidAt),
      gte(quotesTable.dueDate, todayLondon()),
    );
  }
  if (type === "quote") {
    if (group === "completed") return or(eq(quotesTable.proposalStatus, "accepted"), isNotNull(quotesTable.acceptedAt));
    if (group === "active" || group === "outstanding") {
      return and(not(eq(quotesTable.proposalStatus, "accepted")), isNull(quotesTable.acceptedAt));
    }
  }
  return sql`false`;
}

function valueDate(value: Date | string | null | undefined): string | null {
  if (value == null || value === "") return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
}

function earliestSchedule(input: SearchRecordsInput, ...values: Array<string | null | undefined>) {
  const from = effectiveScheduledFrom(input);
  const to = input.scheduledTo ? nextDay(input.scheduledTo) : undefined;
  const dates = values
    .filter((value): value is string => !!value)
    .filter(value => (!from || value >= from) && (!to || value < to))
    .sort();
  return dates[0] ?? null;
}

function buildLabel(record: Omit<SearchRecord, "searchable" | "score" | "matchQuality">) {
  const description = record.description?.trim();
  const details = [
    record.customerName,
    record.reference,
    record.project,
    description && description !== record.project ? description.slice(0, 80) : null,
    record.location,
    record.status,
    record.testRecord ? "Test record" : null,
    record.scheduledAt ? `scheduled ${record.scheduledAt.slice(0, 10)}` : null,
  ].filter((value): value is string => !!value);
  return details.join(" · ") || `${record.type} ${record.reference}`;
}

function editDistance(left: string, right: string, limit: number) {
  if (Math.abs(left.length - right.length) > limit) return limit + 1;
  const matrix = Array.from({ length: left.length + 1 }, () => Array<number>(right.length + 1).fill(0));
  for (let i = 0; i <= left.length; i += 1) matrix[i][0] = i;
  for (let j = 0; j <= right.length; j += 1) matrix[0][j] = j;
  for (let i = 1; i <= left.length; i += 1) {
    let rowMinimum = limit + 1;
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      let value = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost,
      );
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
        value = Math.min(value, matrix[i - 2][j - 2] + 1);
      }
      matrix[i][j] = value;
      rowMinimum = Math.min(rowMinimum, value);
    }
    if (rowMinimum > limit) return limit + 1;
  }
  return matrix[left.length][right.length];
}

function scoreRecord(values: SearchableValue[], terms: string[], allowFuzzy = false) {
  let score = 0;
  let matchQuality: SearchMatchQuality = "exact";
  for (const term of terms) {
    const matching = values
      .filter(item => item.value?.toLowerCase().includes(term))
      .sort((a, b) => b.weight - a.weight)[0];
    if (matching) {
      const value = matching.value!.toLowerCase();
      score += matching.weight + (value === term ? 4 : value.startsWith(term) ? 2 : 0);
      continue;
    }
    if (!allowFuzzy || term.length < 3) return null;
    const maxDistance = term.length >= 8 ? 2 : 1;
    let closest: { distance: number; weight: number } | undefined;
    for (const item of values) {
      const words = item.value?.toLowerCase().match(/[a-z0-9]{3,32}/g) ?? [];
      for (const word of words) {
        const distance = editDistance(term, word, maxDistance);
        if (distance <= maxDistance && (!closest || distance < closest.distance || (distance === closest.distance && item.weight > closest.weight))) {
          closest = { distance, weight: item.weight };
        }
      }
    }
    if (!closest) return null;
    matchQuality = "fuzzy";
    score += Math.max(1, closest.weight - closest.distance * 2);
  }
  if (terms.length) {
    const exactPhrase = values.some(item => (item.value?.toLowerCase().match(/[a-z0-9]+/g) ?? []).join(" ") === terms.join(" "));
    const exactWordSequence = values.some(item => {
      const words = item.value?.toLowerCase().match(/[a-z0-9]+/g) ?? [];
      return words.some((_word, index) => terms.every((term, offset) => words[index + offset] === term));
    });
    score += exactPhrase ? 20 : exactWordSequence ? 10 : 0;
  }
  return { score, matchQuality };
}

function searchCondition(type: SearchRecordType, terms: string[], jobReference?: number): SQL | undefined {
  if (type === "job") {
    if (jobReference != null) return eq(jobsTable.id, jobReference);
    const matching = matchTerms([
      jobsTable.customerName, jobsTable.projectType, jobsTable.projectDescription,
      jobsTable.location, jobsTable.status,
    ], terms, enquiriesTable.isTest);
    return matching;
  }
  if (type === "enquiry") {
    const matching = matchTerms([
      enquiriesTable.customerName, enquiriesTable.customerEmail, enquiriesTable.customerPhone,
      enquiriesTable.projectType, enquiriesTable.location, enquiriesTable.description,
      enquiriesTable.aiSummary, enquiriesTable.budget, enquiriesTable.timescale,
      enquiriesTable.channel, enquiriesTable.status,
    ], terms, enquiriesTable.isTest);
    return matching;
  }
  if (type === "quote" || type === "invoice") {
    const matching = matchTerms([
      quotesTable.customerDetails, quotesTable.projectDescription, quotesTable.status,
      quotesTable.proposalStatus, quotesTable.invoiceNumber,
    ], terms);
    return matching;
  }
  const matching = matchTerms([
    calendarEventsTable.customerName, calendarEventsTable.title,
    calendarEventsTable.location, calendarEventsTable.eventType,
    calendarEventsTable.status,
  ], terms);
  return matching;
}

function explicitJobReference(query?: string) {
  if (!query) return undefined;
  const match = query.match(/\b(?:J[-\s]?|job\s+(?:number\s*)?#?)(\d+)\b/i);
  return match ? Number(match[1]) : undefined;
}

function applyDateFilters(type: SearchRecordType, input: SearchRecordsInput): SQL | undefined {
  const filters: SQL[] = [];
  if (type === "job") {
    if (input.createdFrom || input.createdTo) {
      const range = timestampRange(jobsTable.createdAt, input.createdFrom, input.createdTo);
      if (range) filters.push(range);
    }
    if (input.updatedFrom || input.updatedTo) {
      const range = timestampRange(jobsTable.updatedAt, input.updatedFrom, input.updatedTo);
      if (range) filters.push(range);
    }
    if (input.scheduledFrom || input.scheduledTo) {
      const range = jobScheduledFilter(input.scheduledFrom, input.scheduledTo);
      if (range) filters.push(range);
    }
    if (input.completedFrom || input.completedTo) {
      const range = dateFilters(jobsTable.completedAt, input.completedFrom, input.completedTo);
      if (range) filters.push(range);
    }
  } else if (type === "calendar_event") {
    if (input.createdFrom || input.createdTo) {
      const range = timestampRange(calendarEventsTable.createdAt, input.createdFrom, input.createdTo);
      if (range) filters.push(range);
    }
    if (input.updatedFrom || input.updatedTo) {
      const range = timestampRange(calendarEventsTable.updatedAt, input.updatedFrom, input.updatedTo);
      if (range) filters.push(range);
    }
    if (input.scheduledFrom || input.scheduledTo) {
      const range = timestampRange(calendarEventsTable.startsAt, input.scheduledFrom, input.scheduledTo);
      if (range) filters.push(range);
    }
  } else if (type === "enquiry") {
    if (input.createdFrom || input.createdTo) {
      const range = timestampRange(enquiriesTable.createdAt, input.createdFrom, input.createdTo);
      if (range) filters.push(range);
    }
    if (input.updatedFrom || input.updatedTo) {
      const range = timestampRange(enquiriesTable.updatedAt, input.updatedFrom, input.updatedTo);
      if (range) filters.push(range);
    }
  } else {
    const expectedType = type === "invoice" ? "invoice" : "quote";
    if (input.createdFrom || input.createdTo) {
      const range = timestampRange(quotesTable.createdAt, input.createdFrom, input.createdTo);
      if (range) filters.push(range);
    }
    if (input.updatedFrom || input.updatedTo) {
      const range = timestampRange(quotesTable.updatedAt, input.updatedFrom, input.updatedTo);
      if (range) filters.push(range);
    }
    filters.push(eq(quotesTable.documentType, expectedType));
    if (type === "invoice" && (input.completedFrom || input.completedTo)) {
      const range = timestampRange(quotesTable.paidAt, input.completedFrom, input.completedTo);
      if (range) filters.push(range);
    }
  }
  return and(...filters);
}

function filtersFor(
  type: SearchRecordType, userId: string, input: SearchRecordsInput, terms: string[],
  reference?: number, includeTextQuery = true,
) {
  const query = includeTextQuery ? searchCondition(type, terms, reference) : undefined;
  const status = statusFilter(type, input.status);
  const group = groupFilter(type, input.statusGroup);
  const dates = applyDateFilters(type, input);
  const scope = type === "job" ? jobScope(userId)
    : type === "enquiry" ? owner(userId)
      : type === "calendar_event" ? eq(calendarEventsTable.ownerUserId, userId)
        : quoteScope(userId);
  return and(scope, query, status, group, dates);
}

function searchValues(record: Pick<SearchRecord, "customerName" | "reference" | "project" | "description" | "location" | "status" | "label">): SearchableValue[] {
  return [
    { value: record.customerName, weight: 12 },
    { value: record.reference, weight: 10 },
    { value: record.project, weight: 8 },
    { value: record.description, weight: 6 },
    { value: record.location, weight: 5 },
    { value: record.status, weight: 3 },
    { value: record.label, weight: 2 },
  ];
}

function sortValue(record: SearchRecord, sortBy: SearchRecordsInput["sortBy"]) {
  if (sortBy === "createdAt") return record.createdAt;
  if (sortBy === "scheduledAt") return record.scheduledAt;
  if (sortBy === "completedAt") return record.completedAt;
  return record.updatedAt;
}

function effectiveSortBy(input: SearchRecordsInput, terms: string[]): NonNullable<SearchRecordsInput["sortBy"]> {
  return input.sortBy ?? (input.statusGroup === "upcoming" ? "scheduledAt"
    : input.statusGroup === "completed" ? "completedAt"
      : terms.length ? "relevance" : "updatedAt");
}

function effectiveSortOrder(input: SearchRecordsInput, sortBy: NonNullable<SearchRecordsInput["sortBy"]>) {
  return input.sortOrder ?? (sortBy === "scheduledAt" ? "asc" : "desc");
}

function compareRecords(a: SearchRecord, b: SearchRecord, input: SearchRecordsInput, terms: string[]) {
  if (a.matchQuality !== b.matchQuality) return a.matchQuality === "exact" ? -1 : 1;
  const sortBy = effectiveSortBy(input, terms);
  const direction = effectiveSortOrder(input, sortBy) === "asc" ? 1 : -1;
  if (sortBy === "relevance") {
    const scoreDiff = b.score - a.score;
    if (scoreDiff) return scoreDiff;
    const aUpdated = a.updatedAt ? Date.parse(a.updatedAt) : 0;
    const bUpdated = b.updatedAt ? Date.parse(b.updatedAt) : 0;
    if (aUpdated !== bUpdated) return bUpdated - aUpdated;
  } else {
    const aValue = sortValue(a, sortBy);
    const bValue = sortValue(b, sortBy);
    if (aValue == null && bValue != null) return 1;
    if (aValue != null && bValue == null) return -1;
    if (aValue && bValue) {
      const aTime = Date.parse(aValue);
      const bTime = Date.parse(bValue);
      if (aTime !== bTime) return (aTime - bTime) * direction;
    }
  }
  return a.type.localeCompare(b.type) || a.id - b.id;
}

function orderColumn(column: any, order: "asc" | "desc") {
  return order === "asc" ? sql`${column} asc nulls last` : sql`${column} desc nulls last`;
}

function jobOrder(input: SearchRecordsInput, terms: string[]) {
  const sortBy = effectiveSortBy(input, terms);
  const order = effectiveSortOrder(input, sortBy);
  if (sortBy === "createdAt") return [orderColumn(jobsTable.createdAt, order), desc(jobsTable.id)];
  if (sortBy === "scheduledAt") {
    const from = effectiveScheduledFrom(input);
    const to = input.scheduledTo ? nextDay(input.scheduledTo) : undefined;
    const columns = [
      jobsTable.siteSurveyDate,
      jobsTable.installationStartDate,
      jobsTable.installationEndDate,
      jobsTable.installDate,
    ];
    const sortDate = (column: any) => {
      const conditions = [
        sql`${column} <> ''`,
        from ? gte(column, from) : undefined,
        to ? lt(column, to) : undefined,
      ].filter((condition): condition is SQL => !!condition);
      return sql`case when ${and(...conditions)} then ${column} end`;
    };
    const schedule = sql<string>`least(${sortDate(columns[0])}, ${sortDate(columns[1])}, ${sortDate(columns[2])}, ${sortDate(columns[3])})`;
    return [orderColumn(schedule, order), desc(jobsTable.id)];
  }
  if (sortBy === "completedAt") return [orderColumn(jobsTable.completedAt, order), desc(jobsTable.id)];
  return [orderColumn(jobsTable.updatedAt, sortBy === "relevance" ? "desc" : order), desc(jobsTable.id)];
}

function enquiryOrder(input: SearchRecordsInput, terms: string[]) {
  const sortBy = effectiveSortBy(input, terms);
  const order = sortBy === "createdAt" ? effectiveSortOrder(input, sortBy) : "desc";
  return sortBy === "createdAt"
    ? [orderColumn(enquiriesTable.createdAt, order), desc(enquiriesTable.id)]
    : [orderColumn(enquiriesTable.updatedAt, order), desc(enquiriesTable.id)];
}

function documentOrder(type: "quote" | "invoice", input: SearchRecordsInput, terms: string[]) {
  const sortBy = effectiveSortBy(input, terms);
  const order = effectiveSortOrder(input, sortBy);
  if (sortBy === "createdAt") return [orderColumn(quotesTable.createdAt, order), desc(quotesTable.id)];
  if (sortBy === "completedAt") {
    return [orderColumn(type === "invoice" ? quotesTable.paidAt : quotesTable.acceptedAt, order), desc(quotesTable.id)];
  }
  if (sortBy === "scheduledAt") return [orderColumn(quotesTable.dueDate, order), desc(quotesTable.id)];
  return [orderColumn(quotesTable.updatedAt, sortBy === "relevance" ? "desc" : order), desc(quotesTable.id)];
}

function calendarOrder(input: SearchRecordsInput, terms: string[]) {
  const sortBy = effectiveSortBy(input, terms);
  const order = effectiveSortOrder(input, sortBy);
  if (sortBy === "createdAt") return [orderColumn(calendarEventsTable.createdAt, order), desc(calendarEventsTable.id)];
  if (sortBy === "scheduledAt") return [orderColumn(calendarEventsTable.startsAt, order), desc(calendarEventsTable.id)];
  return [orderColumn(calendarEventsTable.updatedAt, sortBy === "relevance" ? "desc" : order), desc(calendarEventsTable.id)];
}

/** Which of the listed enquiries and jobs already have a quote, for "the one we've quoted". */
async function quotedRecords(tx: SearchTx, userId: string, records: Array<{ type: SearchRecordType; id: number }>) {
  const found = new Set<string>();
  const enquiryIds = records.filter(record => record.type === "enquiry").map(record => record.id);
  const jobIds = records.filter(record => record.type === "job").map(record => record.id);
  const jobs = jobIds.length
    ? await tx.select({ id: jobsTable.id, enquiryId: jobsTable.enquiryId, quoteId: jobsTable.quoteId }).from(jobsTable)
      .leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId))
      .where(and(jobScope(userId), inArray(jobsTable.id, jobIds)))
    : [];
  const lookup = [...new Set([...enquiryIds, ...jobs.flatMap(job => job.enquiryId == null ? [] : [job.enquiryId])])];
  const quotes = lookup.length
    ? await tx.select({ enquiryId: quotesTable.enquiryId }).from(quotesTable)
      .leftJoin(enquiriesTable, eq(enquiriesTable.id, quotesTable.enquiryId))
      .where(and(quoteScope(userId), eq(quotesTable.documentType, "quote"), inArray(quotesTable.enquiryId, lookup)))
    : [];
  const withQuote = new Set(quotes.map(quote => quote.enquiryId));
  for (const id of enquiryIds) if (withQuote.has(id)) found.add(`enquiry:${id}`);
  for (const job of jobs) if (job.quoteId != null || (job.enquiryId != null && withQuote.has(job.enquiryId))) found.add(`job:${job.id}`);
  return found;
}

export async function searchRecords(tx: SearchTx, userId: string, rawInput: SearchRecordsInput) {
  const input = resolveRelativeDateWindow(rawInput);
  const reference = explicitJobReference(input.query);
  const terms = queryTerms(input.query, reference);
  if (!terms.length && reference == null && !input.recordTypes?.length && !input.status && !input.statusGroup &&
    !input.createdFrom && !input.createdTo && !input.updatedFrom && !input.updatedTo &&
    !input.scheduledFrom && !input.scheduledTo && !input.completedFrom && !input.completedTo) {
    return { text: "Add a customer, project, job reference, status, or date range to search.", data: { results: [] }, candidates: [] };
  }
  const types = reference != null
    ? (input.recordTypes?.length && !input.recordTypes.includes("job") ? [] : ["job" as const])
    : input.recordTypes?.length ? input.recordTypes : recordTypes;
  if (!types.length) {
    return { text: "No matching records were found in your business.", data: { results: [] }, candidates: [] };
  }
  const results: SearchRecord[] = [];
  const rowLimit = 500;
  for (const type of types) {
    const where = filtersFor(type, userId, input, terms, reference);
    const fuzzyWhere = terms.length && reference == null
      ? filtersFor(type, userId, input, terms, undefined, false) : undefined;
    if (type === "job") {
      const selectJobs = () => tx.select({
        id: jobsTable.id, customerName: jobsTable.customerName, projectType: jobsTable.projectType,
        projectDescription: jobsTable.projectDescription, location: jobsTable.location, status: jobsTable.status,
        testRecord: enquiriesTable.isTest,
        createdAt: jobsTable.createdAt, updatedAt: jobsTable.updatedAt, completedAt: jobsTable.completedAt,
        siteSurveyDate: jobsTable.siteSurveyDate, installationStartDate: jobsTable.installationStartDate,
        installationEndDate: jobsTable.installationEndDate, installDate: jobsTable.installDate,
      }).from(jobsTable).leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId));
      const exactRows = await selectJobs().where(where).orderBy(...jobOrder(input, terms)).limit(rowLimit);
      const fuzzyRows = exactRows.length === 0 && !!fuzzyWhere;
      const rows = fuzzyRows
        ? await selectJobs().where(fuzzyWhere).orderBy(...jobOrder(input, terms)).limit(rowLimit)
        : exactRows;
      for (const row of rows) {
        const base = {
          type, id: row.id, customerName: row.customerName, project: row.projectType,
          description: row.projectDescription?.slice(0, 300) || null, location: row.location, status: row.status,
          testRecord: !!row.testRecord, reference: `J-${row.id}`,
          createdAt: valueDate(row.createdAt), updatedAt: valueDate(row.updatedAt),
          scheduledAt: earliestSchedule(input, row.siteSurveyDate, row.installationStartDate, row.installationEndDate, row.installDate),
          completedAt: row.completedAt, href: `/jobs/${row.id}`,
        } satisfies Omit<SearchRecord, "label" | "searchable" | "score" | "matchQuality">;
        const partial = { ...base, label: "" };
        const searchable = [
          ...searchValues(partial),
          { value: row.projectDescription, weight: 6 },
          ...(row.testRecord ? [{ value: "test", weight: 7 }] : []),
        ];
        const scored = scoreRecord(searchable, terms, fuzzyRows);
        if (scored) results.push({ ...partial, label: buildLabel(partial), searchable, ...scored });
      }
    } else if (type === "enquiry") {
      const selectEnquiries = () => tx.select({
        id: enquiriesTable.id, customerName: enquiriesTable.customerName,
        customerEmail: enquiriesTable.customerEmail, customerPhone: enquiriesTable.customerPhone,
        projectType: enquiriesTable.projectType, description: enquiriesTable.description,
        aiSummary: enquiriesTable.aiSummary, budget: enquiriesTable.budget,
        timescale: enquiriesTable.timescale, channel: enquiriesTable.channel,
        location: enquiriesTable.location, status: enquiriesTable.status,
        isTest: enquiriesTable.isTest,
        createdAt: enquiriesTable.createdAt, updatedAt: enquiriesTable.updatedAt,
      }).from(enquiriesTable);
      const exactRows = await selectEnquiries().where(where).orderBy(...enquiryOrder(input, terms)).limit(rowLimit);
      const fuzzyRows = exactRows.length === 0 && !!fuzzyWhere;
      const rows = fuzzyRows
        ? await selectEnquiries().where(fuzzyWhere).orderBy(...enquiryOrder(input, terms)).limit(rowLimit)
        : exactRows;
      for (const row of rows) {
        const base = {
          type, id: row.id, customerName: row.customerName, project: row.projectType,
          description: row.description?.slice(0, 300) || null, location: row.location, status: row.status,
          testRecord: !!row.isTest, reference: `E-${row.id}`,
          createdAt: valueDate(row.createdAt), updatedAt: valueDate(row.updatedAt),
          scheduledAt: null, completedAt: null, href: `/enquiries/${row.id}`,
        } satisfies Omit<SearchRecord, "label" | "searchable" | "score" | "matchQuality">;
        const partial = { ...base, label: "" };
        const searchable = [
          ...searchValues(partial),
          { value: row.customerEmail, weight: 8 },
          { value: row.customerPhone, weight: 8 },
          { value: row.description, weight: 6 },
          { value: row.aiSummary, weight: 5 },
          { value: row.budget, weight: 4 },
          { value: row.timescale, weight: 4 },
          { value: row.channel, weight: 4 },
          ...(row.isTest ? [{ value: "test", weight: 7 }] : []),
        ];
        const scored = scoreRecord(searchable, terms, fuzzyRows);
        if (scored) results.push({ ...partial, label: buildLabel(partial), searchable, ...scored });
      }
    } else if (type === "quote" || type === "invoice") {
      const documentType = type;
      const selectDocuments = () => tx.select({
        id: quotesTable.id, enquiryId: quotesTable.enquiryId, customerDetails: quotesTable.customerDetails,
        projectDescription: quotesTable.projectDescription, status: quotesTable.status,
        proposalStatus: quotesTable.proposalStatus, invoiceNumber: quotesTable.invoiceNumber,
        dueDate: quotesTable.dueDate, paidAt: quotesTable.paidAt, acceptedAt: quotesTable.acceptedAt,
        createdAt: quotesTable.createdAt, updatedAt: quotesTable.updatedAt,
      }).from(quotesTable).leftJoin(enquiriesTable, eq(enquiriesTable.id, quotesTable.enquiryId));
      const exactRows = await selectDocuments()
        .where(and(where, eq(quotesTable.documentType, documentType)))
        .orderBy(...documentOrder(documentType, input, terms)).limit(rowLimit);
      const fuzzyRows = exactRows.length === 0 && !!fuzzyWhere;
      const rows = fuzzyRows
        ? await selectDocuments()
          .where(and(fuzzyWhere, eq(quotesTable.documentType, documentType)))
          .orderBy(...documentOrder(documentType, input, terms)).limit(rowLimit)
        : exactRows;
      for (const row of rows) {
        const customerName = row.customerDetails?.split("\n")[0]?.trim() || null;
        const status = documentType === "quote" ? row.proposalStatus || row.status : row.status;
        const referenceText = documentType === "invoice"
          ? row.invoiceNumber || `Invoice #${row.id}` : `Quote Q-${row.id}`;
        const base = {
          type, id: row.id, customerName, project: null, description: row.projectDescription?.slice(0, 300) || null,
          location: null, status, reference: referenceText,
          createdAt: valueDate(row.createdAt), updatedAt: valueDate(row.updatedAt),
          scheduledAt: null, completedAt: valueDate(documentType === "quote" ? row.acceptedAt : row.paidAt),
          href: documentType === "invoice" ? `/invoices/${row.id}` : row.enquiryId == null ? `/quotes/manual/${row.id}` : `/quotes/${row.enquiryId}`,
        } satisfies Omit<SearchRecord, "label" | "searchable" | "score" | "matchQuality">;
        const partial = { ...base, label: "" };
        const searchable = [
          ...searchValues(partial),
          { value: row.projectDescription, weight: 6 },
          { value: row.invoiceNumber, weight: 12 },
          { value: row.dueDate, weight: 4 },
        ];
        const scored = scoreRecord(searchable, terms, fuzzyRows);
        if (scored) results.push({ ...partial, label: buildLabel(partial), searchable, ...scored });
      }
    } else {
      const selectCalendarEvents = () => tx.select({
        id: calendarEventsTable.id, customerName: calendarEventsTable.customerName,
        title: calendarEventsTable.title, eventType: calendarEventsTable.eventType,
        status: calendarEventsTable.status, startsAt: calendarEventsTable.startsAt,
        location: calendarEventsTable.location, createdAt: calendarEventsTable.createdAt,
        updatedAt: calendarEventsTable.updatedAt, jobId: calendarEventsTable.jobId,
      }).from(calendarEventsTable);
      const exactRows = await selectCalendarEvents().where(where)
        .orderBy(...calendarOrder(input, terms)).limit(rowLimit);
      const fuzzyRows = exactRows.length === 0 && !!fuzzyWhere;
      const rows = fuzzyRows
        ? await selectCalendarEvents().where(fuzzyWhere).orderBy(...calendarOrder(input, terms)).limit(rowLimit)
        : exactRows;
      for (const row of rows) {
        const base = {
          type, id: row.id, customerName: row.customerName, project: row.title,
          description: null, location: row.location, status: `${row.eventType} · ${row.status}`,
          reference: `Calendar event ${row.id}`,
          createdAt: valueDate(row.createdAt), updatedAt: valueDate(row.updatedAt),
          scheduledAt: valueDate(row.startsAt), completedAt: null, href: "/schedule",
        } satisfies Omit<SearchRecord, "label" | "searchable" | "score" | "matchQuality">;
        const partial = { ...base, label: "" };
        const searchable = [
          ...searchValues(partial),
          { value: row.title, weight: 10 },
          { value: row.eventType, weight: 4 },
        ];
        const scored = scoreRecord(searchable, terms, fuzzyRows);
        if (scored) results.push({ ...partial, label: buildLabel(partial), searchable, ...scored });
      }
    }
  }
  results.sort((a, b) => compareRecords(a, b, input, terms));
  const limit = input.limit ?? 10;
  const visible = results.slice(0, limit).map(({ searchable: _searchable, score: _score, ...record }) => record);
  const quoted = await quotedRecords(tx, userId, visible);
  const candidates = visible.map(record => ({
    type: record.type, id: record.id, label: record.label, matchQuality: record.matchQuality,
    customerName: record.customerName, project: record.project, description: record.description,
    location: record.location, status: record.status, createdAt: record.createdAt,
    ...(record.type === "enquiry" || record.type === "job" ? { quoted: quoted.has(`${record.type}:${record.id}`) } : {}),
  }));
  const sortBy = effectiveSortBy(input, terms);
  const fuzzyCount = visible.filter(record => record.matchQuality === "fuzzy").length;
  const preview = visible.slice(0, 5).map((record, index) => `${index + 1}. ${record.label}`).join("; ");
  const summaryText = visible.length
    ? `${fuzzyCount ? "No exact match was found. " : ""}Found ${visible.length} matching record${visible.length === 1 ? "" : "s"}, ordered by ${sortBy}: ${preview}.${visible.length > 5 ? ` Showing the first 5 of ${visible.length}.` : ""}${visible.length > 1 || fuzzyCount ? " Ask one clear question if more than one could be the intended record." : ""}`
    : "No matching records were found in your business.";
  return {
    text: summaryText,
    data: { results: visible },
    candidates,
  };
}
