import { Router, type IRouter, type Request } from "express";
import { getAuth } from "@clerk/express";
import { z } from "zod/v4";
import { db } from "@workspace/db";
import {
  createCalendarEvent,
  getCalendarDateRange,
  getCalendarEvent,
  listCalendarEvents,
  updateCalendarEvent,
  type CalendarInput,
  type CalendarUpdate,
} from "../services/calendar-events";

const router: IRouter = Router();
const eventType = z.enum(["site_survey", "installation", "fitting", "delivery", "other"]);
const eventStatus = z.enum(["scheduled", "completed", "cancelled"]);
const isoWithZone = z.string().datetime({ offset: true }).transform(value => new Date(value));
const inputSchema = z.object({
  customerName: z.string().trim().min(1).max(300),
  title: z.string().trim().min(1).max(200),
  eventType,
  startsAt: isoWithZone,
  endsAt: isoWithZone,
  jobId: z.number().int().positive().nullable().optional(),
  location: z.string().max(500).nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
  idempotencyKey: z.string().trim().min(1).max(100),
}).strict().refine(v => v.endsAt > v.startsAt, { message: "End time must be after start time." });

const updateSchema = z.object({
  customerName: z.string().trim().min(1).max(300).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  eventType: eventType.optional(),
  status: eventStatus.optional(),
  startsAt: isoWithZone.optional(),
  endsAt: isoWithZone.optional(),
  jobId: z.number().int().positive().nullable().optional(),
  location: z.string().max(500).nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
}).strict();

function ownerId(req: Request) {
  return getAuth(req).userId;
}

router.use((req, res, next) => {
  if (!getAuth(req).userId) {
    res.status(401).json({ error: "Sign in to use WorkRate Schedule." });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  next();
});

router.get("/calendar/events", async (req, res): Promise<void> => {
  const ownerUserId = ownerId(req);
  if (!ownerUserId) { res.status(401).json({ error: "Unauthorized" }); return; }
  const fromParam = typeof req.query.from === "string" ? req.query.from : "";
  const toParam = typeof req.query.to === "string" ? req.query.to : "";
  const range = getCalendarDateRange(new URLSearchParams({ from: fromParam, to: toParam }));
  if (!range) {
    res.status(400).json({ error: "Provide a valid time range of up to 100 days." });
    return;
  }
  const eventTypeParam = typeof req.query.eventType === "string" ? req.query.eventType : undefined;
  const statusParam = typeof req.query.status === "string" ? req.query.status : undefined;
  const customerName = typeof req.query.customerName === "string" ? req.query.customerName.trim().slice(0, 100) : undefined;
  if (eventTypeParam && !eventType.safeParse(eventTypeParam).success) {
    res.status(400).json({ error: "Invalid event type filter." });
    return;
  }
  if (statusParam && !eventStatus.safeParse(statusParam).success) {
    res.status(400).json({ error: "Invalid event status filter." });
    return;
  }
  const results = await listCalendarEvents(db, ownerUserId, range.from, range.to, {
    eventType: eventTypeParam,
    status: statusParam,
    customerName,
  });
  res.json(results);
});

router.post("/calendar/events", async (req, res): Promise<void> => {
  const ownerUserId = ownerId(req);
  if (!ownerUserId) { res.status(401).json({ error: "Unauthorized" }); return; }
  const parsed = inputSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues.map(issue => issue.message).join("; ") });
    return;
  }
  const result = await db.transaction(tx => createCalendarEvent(tx, ownerUserId, parsed.data as CalendarInput));
  if (result.kind === "missing_company") { res.status(409).json({ error: "Business profile is not set up." }); return; }
  if (result.kind === "missing_job") { res.status(404).json({ error: "Linked Job not found in your business." }); return; }
  if (result.kind === "idempotency_conflict") { res.status(409).json({ error: "That retry key is already used for a different event." }); return; }
  res.status(result.kind === "created" ? 201 : 200).json(result.event);
});

router.get("/calendar/events/:id", async (req, res): Promise<void> => {
  const ownerUserId = ownerId(req);
  if (!ownerUserId) { res.status(401).json({ error: "Unauthorized" }); return; }
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) { res.status(400).json({ error: "Invalid event ID." }); return; }
  const event = await getCalendarEvent(db, ownerUserId, id);
  if (!event) { res.status(404).json({ error: "Calendar event not found." }); return; }
  res.json(event);
});

router.patch("/calendar/events/:id", async (req, res): Promise<void> => {
  const ownerUserId = ownerId(req);
  if (!ownerUserId) { res.status(401).json({ error: "Unauthorized" }); return; }
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) { res.status(400).json({ error: "Invalid event ID." }); return; }
  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues.map(issue => issue.message).join("; ") });
    return;
  }
  if (!Object.keys(parsed.data).length) { res.status(400).json({ error: "Provide at least one event field to update." }); return; }
  const result = await db.transaction(tx => updateCalendarEvent(tx, ownerUserId, id, parsed.data as CalendarUpdate));
  if (result.kind === "missing_event") { res.status(404).json({ error: "Calendar event not found." }); return; }
  if (result.kind === "missing_job") { res.status(404).json({ error: "Linked Job not found in your business." }); return; }
  if (result.kind === "invalid_range") { res.status(400).json({ error: "End time must be after start time." }); return; }
  res.json(result.event);
});

export default router;
