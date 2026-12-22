import { and, asc, eq, gte, ilike, inArray, lte, or, isNull } from "drizzle-orm";
import {
  db,
  calendarEventsTable,
  companiesTable,
  enquiriesTable,
  jobsTable,
  type CalendarEvent,
} from "@workspace/db";

export type CalendarTx = Pick<typeof db, "select" | "insert" | "update">;
export type CalendarInput = {
  customerName: string;
  title: string;
  eventType: string;
  startsAt: Date;
  endsAt: Date;
  jobId?: number | null;
  location?: string | null;
  notes?: string | null;
  idempotencyKey: string;
};
export type CalendarUpdate = Partial<Omit<CalendarInput, "idempotencyKey">> & {
  status?: string;
};

const jobScope = (ownerUserId: string) => or(
  eq(jobsTable.ownerUserId, ownerUserId),
  and(
    isNull(jobsTable.ownerUserId),
    eq(enquiriesTable.ownerUserId, ownerUserId),
  ),
);

function asPublicEvent(event: CalendarEvent, job?: typeof jobsTable.$inferSelect | null) {
  return {
    id: event.id,
    customerName: event.customerName,
    title: event.title,
    eventType: event.eventType,
    status: event.status,
    startsAt: event.startsAt.toISOString(),
    endsAt: event.endsAt.toISOString(),
    location: event.location,
    notes: event.notes,
    jobId: job?.id ?? null,
    jobLabel: job ? `J-${job.id}${job.projectType ? ` · ${job.projectType}` : ""}` : null,
    projectType: job?.projectType ?? null,
    legacy: false,
    dateOnly: null,
  };
}

async function ownedJob(tx: CalendarTx, ownerUserId: string, id: number) {
  const [result] = await tx.select({ job: jobsTable }).from(jobsTable)
    .leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId))
    .where(and(eq(jobsTable.id, id), jobScope(ownerUserId)))
    .limit(1);
  return result?.job ?? null;
}

function stableInput(input: CalendarInput) {
  return JSON.stringify({
    customerName: input.customerName.trim(),
    title: input.title.trim(),
    eventType: input.eventType,
    startsAt: input.startsAt.toISOString(),
    endsAt: input.endsAt.toISOString(),
    jobId: input.jobId ?? null,
    location: input.location?.trim() || null,
    notes: input.notes?.trim() || null,
  });
}

export async function createCalendarEvent(
  tx: CalendarTx,
  ownerUserId: string,
  input: CalendarInput,
  actorUserId = ownerUserId,
) {
  const [company] = await tx.select({ id: companiesTable.id }).from(companiesTable)
    .where(eq(companiesTable.ownerUserId, ownerUserId)).limit(1);
  if (!company) return { kind: "missing_company" as const };

  let job: typeof jobsTable.$inferSelect | null = null;
  if (input.jobId != null) {
    job = await ownedJob(tx, ownerUserId, input.jobId);
    if (!job) return { kind: "missing_job" as const };
  }

  const normalized: CalendarInput = {
    ...input,
    customerName: job?.customerName ?? input.customerName.trim(),
    location: input.location?.trim() || job?.location || null,
  };
  const payloadHash = stableInput(normalized);

  const [existing] = await tx.select().from(calendarEventsTable)
    .where(and(
      eq(calendarEventsTable.ownerUserId, ownerUserId),
      eq(calendarEventsTable.idempotencyKey, input.idempotencyKey),
    )).limit(1);
  if (existing) {
    return stableInput({
      customerName: existing.customerName,
      title: existing.title,
      eventType: existing.eventType,
      startsAt: existing.startsAt,
      endsAt: existing.endsAt,
      jobId: existing.jobId,
      location: existing.location,
      notes: existing.notes,
      idempotencyKey: existing.idempotencyKey,
    }) === payloadHash
      ? { kind: "existing" as const, event: asPublicEvent(existing, job) }
      : { kind: "idempotency_conflict" as const };
  }

  const [created] = await tx.insert(calendarEventsTable).values({
    companyId: company.id,
    ownerUserId,
    jobId: normalized.jobId ?? null,
    customerName: normalized.customerName,
    title: normalized.title.trim(),
    eventType: normalized.eventType,
    status: "scheduled",
    startsAt: normalized.startsAt,
    endsAt: normalized.endsAt,
    location: normalized.location ?? null,
    notes: normalized.notes ?? null,
    idempotencyKey: normalized.idempotencyKey,
    createdByUserId: actorUserId,
    updatedByUserId: actorUserId,
  }).onConflictDoNothing({
    target: [calendarEventsTable.ownerUserId, calendarEventsTable.idempotencyKey],
  }).returning();

  if (created) return { kind: "created" as const, event: asPublicEvent(created, job) };

  // A concurrent retry may have won the unique index between the lookup and insert.
  const [raced] = await tx.select().from(calendarEventsTable)
    .where(and(
      eq(calendarEventsTable.ownerUserId, ownerUserId),
      eq(calendarEventsTable.idempotencyKey, input.idempotencyKey),
    )).limit(1);
  if (!raced) return { kind: "idempotency_conflict" as const };
  return stableInput({
    customerName: raced.customerName,
    title: raced.title,
    eventType: raced.eventType,
    startsAt: raced.startsAt,
    endsAt: raced.endsAt,
    jobId: raced.jobId,
    location: raced.location,
    notes: raced.notes,
    idempotencyKey: raced.idempotencyKey,
  }) === payloadHash
    ? { kind: "existing" as const, event: asPublicEvent(raced, job) }
    : { kind: "idempotency_conflict" as const };
}

export async function getCalendarEvent(tx: CalendarTx, ownerUserId: string, id: number) {
  const [event] = await tx.select().from(calendarEventsTable)
    .where(and(eq(calendarEventsTable.id, id), eq(calendarEventsTable.ownerUserId, ownerUserId)))
    .limit(1);
  if (!event) return null;
  const job = event.jobId == null ? null : await ownedJob(tx, ownerUserId, event.jobId);
  return asPublicEvent(event, job);
}

export async function updateCalendarEvent(
  tx: CalendarTx,
  ownerUserId: string,
  id: number,
  updates: CalendarUpdate,
  actorUserId = ownerUserId,
) {
  const [existing] = await tx.select().from(calendarEventsTable)
    .where(and(eq(calendarEventsTable.id, id), eq(calendarEventsTable.ownerUserId, ownerUserId)))
    .for("update")
    .limit(1);
  if (!existing) return { kind: "missing_event" as const };

  let job: typeof jobsTable.$inferSelect | null = null;
  const jobId = updates.jobId === undefined ? existing.jobId : updates.jobId;
  if (jobId != null) {
    job = await ownedJob(tx, ownerUserId, jobId);
    if (!job) return { kind: "missing_job" as const };
  }

  const startsAt = updates.startsAt ?? existing.startsAt;
  const endsAt = updates.endsAt ?? existing.endsAt;
  if (endsAt <= startsAt) return { kind: "invalid_range" as const };

  const patch: Partial<typeof calendarEventsTable.$inferInsert> = {
    updatedByUserId: actorUserId,
    updatedAt: new Date(),
  };
  if (updates.customerName !== undefined) patch.customerName = updates.customerName.trim();
  if (jobId !== existing.jobId) patch.jobId = jobId;
  if (job) patch.customerName = job.customerName;
  if (updates.title !== undefined) patch.title = updates.title.trim();
  if (updates.eventType !== undefined) patch.eventType = updates.eventType;
  if (updates.status !== undefined) patch.status = updates.status;
  if (updates.startsAt !== undefined) patch.startsAt = startsAt;
  if (updates.endsAt !== undefined) patch.endsAt = endsAt;
  if (updates.location !== undefined) patch.location = updates.location?.trim() || null;
  else if (job && updates.jobId !== undefined) patch.location = job.location ?? null;
  if (updates.notes !== undefined) patch.notes = updates.notes?.trim() || null;

  const [updated] = await tx.update(calendarEventsTable).set(patch)
    .where(and(eq(calendarEventsTable.id, id), eq(calendarEventsTable.ownerUserId, ownerUserId)))
    .returning();
  return { kind: "updated" as const, event: asPublicEvent(updated, job) };
}

export async function listCalendarEvents(
  tx: CalendarTx,
  ownerUserId: string,
  from: Date,
  to: Date,
  filters: { eventType?: string; status?: string; customerName?: string } = {},
) {
  const conditions = [
    eq(calendarEventsTable.ownerUserId, ownerUserId),
    gte(calendarEventsTable.startsAt, from),
    lte(calendarEventsTable.startsAt, to),
  ];
  if (filters.eventType) conditions.push(eq(calendarEventsTable.eventType, filters.eventType));
  if (filters.status) conditions.push(eq(calendarEventsTable.status, filters.status));
  if (filters.customerName) conditions.push(ilike(calendarEventsTable.customerName, `%${filters.customerName}%`));
  const rows = await tx.select().from(calendarEventsTable)
    .where(and(...conditions))
    .orderBy(asc(calendarEventsTable.startsAt))
    .limit(500);
  const linkedIds = [...new Set(rows.flatMap(event => event.jobId == null ? [] : [event.jobId]))];
  const jobRows = linkedIds.length
    ? await tx.select({ job: jobsTable }).from(jobsTable)
      .leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId))
      .where(and(inArray(jobsTable.id, linkedIds), jobScope(ownerUserId)))
    : [];
  const jobsById = new Map(jobRows.map(row => [row.job.id, row.job]));
  const timed = rows.map(event => asPublicEvent(event, event.jobId == null ? null : jobsById.get(event.jobId) ?? null));

  // Preserve old Job milestone dates as date-only records. Do not invent a time
  // for legacy data; the UI labels these "All day" and opens the linked Job.
  const ukDay = (date: Date) => new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
  const fromDay = ukDay(from);
  const toDay = ukDay(to);
  const jobs = await tx.select({
    job: jobsTable,
  }).from(jobsTable)
    .leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId))
    .where(jobScope(ownerUserId))
    .orderBy(asc(jobsTable.id))
    .limit(1000);
  const legacy = jobs.flatMap(({ job }) => {
    const candidates = [
      { date: job.siteSurveyDate, type: "site_survey", title: "Site survey" },
      { date: job.installationStartDate ?? job.installDate, type: "installation", title: "Installation" },
      { date: job.installationEndDate, type: "installation", title: "Installation end" },
    ];
    return candidates.flatMap((item, slot) => {
      if (!item.date || item.date < fromDay || item.date > toDay) return [];
      if (filters.eventType && filters.eventType !== item.type) return [];
      if (filters.customerName && !job.customerName.toLocaleLowerCase().includes(filters.customerName.toLocaleLowerCase())) return [];
      const date = new Date(`${item.date}T12:00:00.000Z`);
      const eventId = -(job.id * 10 + slot + 1);
      return [{
        id: eventId,
        customerName: job.customerName,
        title: item.title,
        eventType: item.type,
        status: (job.status.toLowerCase() === "completed" ? "completed" : "scheduled"),
        startsAt: date.toISOString(),
        endsAt: date.toISOString(),
        location: job.location,
        notes: null,
        jobId: job.id,
        jobLabel: `J-${job.id}${job.projectType ? ` · ${job.projectType}` : ""}`,
        projectType: job.projectType,
        legacy: true,
        dateOnly: item.date,
      }];
    });
  });
  const filteredLegacy = filters.status ? legacy.filter(e => e.status === filters.status) : legacy;
  return [...timed, ...filteredLegacy].sort((a, b) => {
    const dateA = a.dateOnly ?? a.startsAt;
    const dateB = b.dateOnly ?? b.startsAt;
    return dateA.localeCompare(dateB) || a.startsAt.localeCompare(b.startsAt);
  });
}

export async function verifyOwnedCalendarJob(tx: CalendarTx, ownerUserId: string, id: number) {
  return ownedJob(tx, ownerUserId, id);
}

export function getCalendarDateRange(params: URLSearchParams) {
  const from = params.get("from");
  const to = params.get("to");
  const hasExplicitZone = (value: string) => /(?:Z|[+-]\d{2}:\d{2})$/i.test(value);
  if (!from || !to || !hasExplicitZone(from) || !hasExplicitZone(to)) return null;
  const start = new Date(from);
  const end = new Date(to);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start) return null;
  if ((end.getTime() - start.getTime()) > 100 * 86_400_000) return null;
  return { from: start, to: end };
}
