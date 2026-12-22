import { useEffect, useMemo, useRef, useState } from "react";
import * as React from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  addDays, addMonths, addWeeks, eachDayOfInterval, endOfDay, endOfMonth,
  endOfWeek, format, isSameMonth, isToday, startOfDay, startOfMonth,
  startOfWeek, subDays, subMonths, subWeeks,
} from "date-fns";
import {
  useCreateCalendarEvent, useListCalendarEvents, useListJobs,
  useUpdateCalendarEvent, getListCalendarEventsQueryKey, getListJobsQueryKey,
  type CalendarEvent, type CalendarEventInput, type CalendarEventUpdate, type Job,
} from "@workspace/api-client-react";
import { Badge } from "@workspace/memphis-bold/components/ui/badge";
import { Button } from "@workspace/memphis-bold/components/ui/button";
import { Card, CardContent } from "@workspace/memphis-bold/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@workspace/memphis-bold/components/ui/dialog";
import { Input } from "@workspace/memphis-bold/components/ui/input";
import { Label } from "@workspace/memphis-bold/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@workspace/memphis-bold/components/ui/select";
import { Textarea } from "@workspace/memphis-bold/components/ui/textarea";
import { toast } from "@workspace/memphis-bold/hooks/use-toast";
import { cn } from "@workspace/memphis-bold/lib/utils";
import { CalendarDays, Check, ChevronLeft, ChevronRight, Clock3, MapPin, Plus, RotateCw } from "lucide-react";

/** Transitional Job milestones remain visible until the user creates timed events. */
export type EventType = "survey" | "install-start" | "install-end";
export const EVENT_CONFIG: Record<EventType, { label: string; dot: string }> = {
  survey: { label: "Site survey", dot: "bg-primary" },
  "install-start": { label: "Installation", dot: "bg-secondary-foreground" },
  "install-end": { label: "Installation end", dot: "bg-muted-foreground" },
};
export function eventsFromJobs(jobs: Job[]) {
  return jobs.flatMap(job => [
    ...(job.siteSurveyDate ? [{ id: `${job.id}-survey`, jobId: job.id, type: "survey" as const, date: job.siteSurveyDate, jobName: job.customerName, location: job.location }] : []),
    ...((job.installationStartDate ?? job.installDate) ? [{
      id: `${job.id}-install-start`, jobId: job.id, type: "install-start" as const,
      date: (job.installationStartDate ?? job.installDate)!, jobName: job.customerName, location: job.location,
    }] : []),
    ...(job.installationEndDate ? [{
      id: `${job.id}-install-end`, jobId: job.id, type: "install-end" as const,
      date: job.installationEndDate, jobName: job.customerName, location: job.location,
    }] : []),
  ]);
}

type View = "agenda" | "day" | "week" | "month";
type EventForm = {
  customerName: string;
  title: string;
  eventType: CalendarEventInput["eventType"];
  startsAt: string;
  endsAt: string;
  jobId: string;
  location: string;
  notes: string;
  status?: CalendarEvent["status"];
};

const eventTypeOptions = [
  ["site_survey", "Site survey"],
  ["installation", "Installation"],
  ["fitting", "Fitting"],
  ["delivery", "Delivery"],
  ["other", "Other"],
] as const;

function initialView(): View {
  return typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches ? "month" : "agenda";
}

function ukInputToIso(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) throw new Error("Enter a valid UK date and time.");
  const [, year, month, day, hour, minute, seconds = "00"] = match;
  const target = `${year}-${month}-${day}T${hour}:${minute}`;
  const naive = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(seconds));
  const candidates: number[] = [];
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  for (let offsetMinutes = -120; offsetMinutes <= 120; offsetMinutes += 15) {
    const candidate = naive + offsetMinutes * 60_000;
    const parts = formatter.formatToParts(new Date(candidate));
    const part = (key: string) => parts.find(item => item.type === key)?.value ?? "00";
    if (`${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}` === target) candidates.push(candidate);
  }
  if (candidates.length !== 1) {
    throw new Error(candidates.length
      ? "That UK clock time occurs twice when the clocks change. Choose a different time."
      : "That UK clock time does not exist when the clocks change. Choose a different time.");
  }
  return new Date(candidates[0]).toISOString();
}

function eventTime(date: string) {
  return new Date(date).toLocaleTimeString("en-GB", {
    timeZone: "Europe/London", hour: "2-digit", minute: "2-digit",
  });
}

function eventDate(date: string | Date) {
  return new Date(date).toLocaleDateString("en-GB", {
    timeZone: "Europe/London", weekday: "long", day: "numeric", month: "long",
  });
}

function ukDay(date: Date | string) {
  const value = date instanceof Date ? date : new Date(date);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(value);
}

function typeLabel(type: string) {
  return eventTypeOptions.find(([key]) => key === type)?.[1] ?? "Other";
}

function newForm(date: Date, job?: Job | null): EventForm {
  const day = ukDay(date);
  return {
    customerName: job?.customerName ?? "",
    title: "",
    eventType: "other",
    startsAt: `${day}T08:00`,
    endsAt: `${day}T09:00`,
    jobId: job ? String(job.id) : "",
    location: job?.location ?? "",
    notes: "",
  };
}

function ukDateTimeInput(value: Date | string) {
  const date = value instanceof Date ? value : new Date(value);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const part = (key: string) => parts.find(item => item.type === key)?.value ?? "00";
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}

function EventCard({
  event, onEdit, onComplete, compact = false,
}: {
  event: CalendarEvent;
  onEdit: (event: CalendarEvent) => void;
  onComplete: (event: CalendarEvent) => void;
  compact?: boolean;
}) {
  const legacyDate = event.legacy && event.dateOnly ? event.dateOnly : null;
  const mapHref = event.location
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(event.location)}`
    : null;

  return (
    <Card className="min-w-0">
      <CardContent className={cn("p-3 sm:p-4", compact && "p-2")}>
        <div className="flex items-start gap-3">
          <div className="w-14 shrink-0 pt-0.5 text-sm font-semibold tabular-nums text-foreground">
            {legacyDate ? <span className="text-xs text-muted-foreground">All day</span> : eventTime(event.startsAt)}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="truncate font-semibold text-foreground">{event.customerName}</p>
              <Badge variant={event.status === "completed" ? "secondary" : event.status === "cancelled" ? "outline" : "default"}>
                {event.status === "completed" ? "Complete" : event.status === "cancelled" ? "Cancelled" : "Scheduled"}
              </Badge>
            </div>
            <p className="mt-0.5 truncate text-sm text-foreground">
              {event.title}{event.projectType ? ` · ${event.projectType}` : ""}
            </p>
            {event.jobLabel && event.jobId != null && (
              <Link href={`/jobs/${event.jobId}`} className="mt-1 inline-block text-xs font-medium text-primary underline-offset-4 hover:underline">
                {event.jobLabel}
              </Link>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span>{typeLabel(event.eventType)}</span>
              {!legacyDate && <span>{eventTime(event.endsAt)} end</span>}
              {event.location && mapHref && (
                <a href={mapHref} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-foreground">
                  <MapPin className="h-3.5 w-3.5" aria-hidden="true" /> {event.location}
                </a>
              )}
            </div>
            {!compact && event.notes && <p className="mt-2 line-clamp-2 text-sm text-muted-foreground">{event.notes}</p>}
          </div>
          {event.legacy ? (
            event.jobId != null && <Link href={`/jobs/${event.jobId}`} className="shrink-0 text-xs text-primary hover:underline">Open Job</Link>
          ) : (
            <div className="flex shrink-0 items-center gap-1">
              {event.status === "scheduled" && (
                <Button variant="ghost" size="icon" aria-label={`Mark ${event.title} complete`} title="Mark complete" onClick={() => onComplete(event)}>
                  <Check className="h-4 w-4" aria-hidden="true" />
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => onEdit(event)}>Edit</Button>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

export default function Schedule() {
  const queryClient = useQueryClient();
  const [view, setView] = useState<View>(initialView);
  const [selectedDate, setSelectedDate] = useState(() => new Date());
  const [typeFilter, setTypeFilter] = useState("all");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<CalendarEvent | null>(null);
  const [form, setForm] = useState<EventForm>(() => newForm(new Date()));
  const [saving, setSaving] = useState(false);
  const createRequestRef = useRef<{ signature: string; idempotencyKey: string } | null>(null);

  useEffect(() => {
    const media = window.matchMedia("(min-width: 768px)");
    const adjust = () => {
      if (media.matches && view === "agenda") setView("month");
      if (!media.matches && view === "month") setView("agenda");
    };
    media.addEventListener("change", adjust);
    adjust();
    return () => media.removeEventListener("change", adjust);
  }, [view]);

  const jobsQuery = useListJobs({ query: { queryKey: getListJobsQueryKey() } });
  const jobs = jobsQuery.data ?? [];
  const visibleRange = useMemo(() => {
    if (view === "month") return {
      from: startOfWeek(startOfMonth(selectedDate), { weekStartsOn: 1 }),
      to: endOfWeek(endOfMonth(selectedDate), { weekStartsOn: 1 }),
    };
    if (view === "week") return {
      from: startOfWeek(selectedDate, { weekStartsOn: 1 }),
      to: endOfWeek(selectedDate, { weekStartsOn: 1 }),
    };
    return { from: startOfDay(selectedDate), to: endOfDay(selectedDate) };
  }, [selectedDate, view]);
  const params = useMemo(() => ({
    from: ukInputToIso(`${format(visibleRange.from, "yyyy-MM-dd")}T00:00`),
    to: ukInputToIso(`${format(visibleRange.to, "yyyy-MM-dd")}T23:59:59`),
    ...(typeFilter !== "all" ? { eventType: typeFilter as CalendarEvent["eventType"] } : {}),
  }), [typeFilter, visibleRange]);
  const calendarQuery = useListCalendarEvents(params, {
    query: { queryKey: getListCalendarEventsQueryKey(params), retry: 1 },
  });
  const events = calendarQuery.data ?? [];
  const createMutation = useCreateCalendarEvent();
  const updateMutation = useUpdateCalendarEvent();

  async function invalidateSchedule() {
    await queryClient.invalidateQueries({ queryKey: getListCalendarEventsQueryKey() });
  }

  function openCreate(date = selectedDate) {
    setEditing(null);
    setForm(newForm(date));
    setDialogOpen(true);
  }

  function openEdit(event: CalendarEvent) {
    if (event.legacy) return;
    setEditing(event);
    setForm({
      customerName: event.customerName,
      title: event.title,
      eventType: event.eventType,
      startsAt: ukDateTimeInput(event.startsAt),
      endsAt: ukDateTimeInput(event.endsAt),
      jobId: event.jobId == null ? "" : String(event.jobId),
      location: event.location ?? "",
      notes: event.notes ?? "",
      status: event.status,
    });
    setDialogOpen(true);
  }

  function changeJob(value: string) {
    const job = jobs.find(item => String(item.id) === value);
    setForm(current => ({
      ...current,
      jobId: value === "none" ? "" : value,
      ...(job ? { customerName: job.customerName, location: job.location ?? current.location } : {}),
    }));
  }

  async function saveEvent(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form.startsAt || !form.endsAt) return;
    setSaving(true);
    try {
      const startsAt = ukInputToIso(form.startsAt);
      const endsAt = ukInputToIso(form.endsAt);
      if (new Date(endsAt) <= new Date(startsAt)) {
        toast({ title: "Check the event time", description: "The end time must be after the start time.", variant: "destructive" });
        return;
      }
      const jobId = form.jobId ? Number(form.jobId) : null;
      const body = {
        customerName: form.customerName.trim(),
        title: form.title.trim(),
        eventType: form.eventType,
        startsAt,
        endsAt,
        jobId,
        location: form.location.trim() || null,
        notes: form.notes.trim() || null,
        ...(editing && form.status ? { status: form.status } : {}),
      };
      if (editing) {
        await updateMutation.mutateAsync({ id: editing.id, data: body satisfies CalendarEventUpdate });
        toast({ title: "Schedule updated" });
      } else {
        const signature = JSON.stringify(body);
        if (createRequestRef.current?.signature !== signature) {
          createRequestRef.current = { signature, idempotencyKey: crypto.randomUUID() };
        }
        await createMutation.mutateAsync({
          data: { ...body, idempotencyKey: createRequestRef.current.idempotencyKey } satisfies CalendarEventInput,
        });
        createRequestRef.current = null;
        toast({ title: "Event added to Schedule" });
      }
      setDialogOpen(false);
      await invalidateSchedule();
    } catch (error) {
      toast({
        title: editing ? "Could not update event" : "Could not create event",
        description: error instanceof Error ? error.message : "Check your connection and try again.",
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  }

  async function markComplete(event: CalendarEvent) {
    try {
      await updateMutation.mutateAsync({ id: event.id, data: { status: "completed" } });
      await invalidateSchedule();
      toast({ title: "Event marked complete" });
    } catch (error) {
      toast({ title: "Could not update event", description: error instanceof Error ? error.message : "Try again.", variant: "destructive" });
    }
  }

  function navigate(direction: -1 | 1) {
    setSelectedDate(date => view === "month"
      ? direction === 1 ? addMonths(date, 1) : subMonths(date, 1)
      : view === "week" ? direction === 1 ? addWeeks(date, 1) : subWeeks(date, 1)
      : direction === 1 ? addDays(date, 1) : subDays(date, 1));
  }

  const eventsForDay = (date: Date) => events.filter(event =>
    (event.dateOnly ?? ukDay(event.startsAt)) === format(date, "yyyy-MM-dd"),
  );
  const mobileWeekDays = eachDayOfInterval({
    start: startOfWeek(selectedDate, { weekStartsOn: 1 }),
    end: endOfWeek(selectedDate, { weekStartsOn: 1 }),
  });
  const monthDays = eachDayOfInterval({
    start: startOfWeek(startOfMonth(selectedDate), { weekStartsOn: 1 }),
    end: endOfWeek(endOfMonth(selectedDate), { weekStartsOn: 1 }),
  });
  const heading = view === "month"
    ? format(selectedDate, "MMMM yyyy")
    : view === "week"
      ? `${format(startOfWeek(selectedDate, { weekStartsOn: 1 }), "d MMM")} – ${format(endOfWeek(selectedDate, { weekStartsOn: 1 }), "d MMM yyyy")}`
      : eventDate(selectedDate);

  return (
    <main className="mx-auto min-w-0 max-w-7xl space-y-5 pb-10" data-testid="schedule-page">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-tight text-foreground sm:text-3xl">Schedule</h1>
          <p className="mt-1 text-sm text-muted-foreground">Appointments, site visits and fitting slots in one place.</p>
        </div>
        <Button onClick={() => openCreate()} className="w-full shrink-0 sm:w-auto" data-testid="button-new-calendar-event">
          <Plus className="h-4 w-4" aria-hidden="true" /> Add event
        </Button>
      </header>

      <section className="space-y-4">
        <div className="flex flex-col gap-3 rounded-lg border bg-card p-3 sm:flex-row sm:items-center sm:justify-between sm:p-4">
          <div className="flex min-w-0 items-center gap-2">
            <Button variant="outline" size="icon" onClick={() => navigate(-1)} aria-label="Previous date range">
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            </Button>
            <Button variant="outline" size="icon" onClick={() => navigate(1)} aria-label="Next date range">
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setSelectedDate(new Date())}>Today</Button>
            <h2 className="truncate pl-1 text-sm font-semibold text-foreground sm:text-base" aria-live="polite">{heading}</h2>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Select value={typeFilter} onValueChange={setTypeFilter}>
              <SelectTrigger aria-label="Filter event type" className="w-full sm:w-44">
                <SelectValue placeholder="All event types" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All event types</SelectItem>
                {eventTypeOptions.map(([value, label]) => <SelectItem value={value} key={value}>{label}</SelectItem>)}
              </SelectContent>
            </Select>
            <div className="hidden items-center rounded-md border p-1 md:flex" aria-label="Calendar view">
              {(["day", "week", "month"] as const).map(item => (
                <Button key={item} size="sm" variant={view === item ? "secondary" : "ghost"} onClick={() => setView(item)} aria-pressed={view === item}>
                  {item[0].toUpperCase() + item.slice(1)}
                </Button>
              ))}
            </div>
            <div className="grid w-full grid-cols-3 gap-1 rounded-md border p-1 md:hidden" aria-label="Mobile calendar view">
              {(["agenda", "day", "week"] as const).map(item => (
                <Button key={item} size="sm" variant={view === item ? "secondary" : "ghost"} onClick={() => setView(item)} aria-pressed={view === item}>
                  {item === "agenda" ? "Today" : item[0].toUpperCase() + item.slice(1)}
                </Button>
              ))}
            </div>
          </div>
        </div>

        {calendarQuery.isLoading ? (
          <Card><CardContent className="flex items-center gap-3 p-6 text-sm text-muted-foreground">
            <RotateCw className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading your schedule…
          </CardContent></Card>
        ) : calendarQuery.isError ? (
          <Card><CardContent className="flex flex-col items-start gap-3 p-6">
            <p className="font-medium text-foreground">Schedule could not load</p>
            <Button variant="outline" onClick={() => void calendarQuery.refetch()}>Try again</Button>
          </CardContent></Card>
        ) : (
          <>
            <div className="space-y-3 md:hidden" data-testid="mobile-agenda">
              {view === "week" ? mobileWeekDays.map(day => (
                <section key={day.toISOString()} className="space-y-2">
                  <button type="button" onClick={() => { setSelectedDate(day); setView("day"); }}
                    className="flex w-full items-center justify-between border-b pb-2 text-left">
                    <span className="font-semibold text-foreground">{format(day, "EEEE, d MMM")}</span>
                    <span className={cn("text-xs text-muted-foreground", isToday(day) && "font-semibold text-primary")}>
                      {eventsForDay(day).length} {eventsForDay(day).length === 1 ? "event" : "events"}
                    </span>
                  </button>
                  {eventsForDay(day).length ? eventsForDay(day).map(event => (
                    <EventCard key={`${event.id}-${event.title}`} event={event} onEdit={openEdit} onComplete={markComplete} />
                  )) : <p className="py-2 text-sm text-muted-foreground">Nothing scheduled</p>}
                </section>
              )) : (
                <section className="space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{view === "agenda" ? "Agenda" : "Day view"}</p>
                      <p className="font-semibold text-foreground">{eventDate(selectedDate)}</p>
                    </div>
                    <Button variant="outline" size="sm" onClick={() => openCreate(selectedDate)}><Plus className="mr-1 h-4 w-4" /> Add</Button>
                  </div>
                  {eventsForDay(selectedDate).length ? eventsForDay(selectedDate).map(event => (
                    <EventCard key={`${event.id}-${event.title}`} event={event} onEdit={openEdit} onComplete={markComplete} />
                  )) : (
                    <Card><CardContent className="flex flex-col items-center gap-2 p-8 text-center">
                      <CalendarDays className="h-8 w-8 text-muted-foreground" aria-hidden="true" />
                      <p className="font-medium text-foreground">Nothing scheduled</p>
                      <p className="text-sm text-muted-foreground">Add a visit, fitting or delivery to this day.</p>
                      <Button variant="outline" onClick={() => openCreate(selectedDate)}><Plus className="mr-1 h-4 w-4" /> Add event</Button>
                    </CardContent></Card>
                  )}
                </section>
              )}
            </div>

            <div className="hidden md:block">
              {view === "day" && (
                <div className="space-y-3" data-testid="desktop-day-view">
                  {eventsForDay(selectedDate).length
                    ? eventsForDay(selectedDate).map(event => <EventCard key={`${event.id}-${event.title}`} event={event} onEdit={openEdit} onComplete={markComplete} />)
                    : <EmptyDay date={selectedDate} onAdd={() => openCreate(selectedDate)} />}
                </div>
              )}
              {view === "week" && (
                <div className="grid grid-cols-7 gap-2" data-testid="desktop-week-view">
                  {mobileWeekDays.map(day => (
                    <section key={day.toISOString()} className={cn("min-h-48 min-w-0 rounded-lg border bg-card p-2", isToday(day) && "border-primary")}>
                      <button className="mb-2 w-full text-left" onClick={() => { setSelectedDate(day); setView("day"); }}>
                        <span className="block text-xs text-muted-foreground">{format(day, "EEE")}</span>
                        <span className={cn("text-sm font-semibold", isToday(day) && "text-primary")}>{format(day, "d MMM")}</span>
                      </button>
                      <div className="space-y-2">
                        {eventsForDay(day).map(event => (
                          <button type="button" key={`${event.id}-${event.title}`} onClick={() => openEdit(event)}
                            className="block w-full min-w-0 rounded-md border bg-background p-2 text-left hover:bg-accent"
                            aria-label={`${event.customerName}, ${event.title}, ${event.legacy ? "all day" : eventTime(event.startsAt)}`}>
                            <span className="block text-xs font-semibold text-foreground">{event.legacy ? "All day" : eventTime(event.startsAt)}</span>
                            <span className="block truncate text-xs text-foreground">{event.customerName}</span>
                            <span className="block truncate text-xs text-muted-foreground">{event.title}</span>
                            <span className="block truncate text-xs text-muted-foreground">{typeLabel(event.eventType)} · {event.status}</span>
                            {event.jobLabel && <span className="block truncate text-xs text-muted-foreground">{event.jobLabel}</span>}
                            {event.location && <span className="block truncate text-xs text-muted-foreground">{event.location}</span>}
                          </button>
                        ))}
                      </div>
                    </section>
                  ))}
                </div>
              )}
              {view === "month" && (
                <div className="overflow-hidden rounded-lg border" data-testid="desktop-month-view">
                  <div className="grid grid-cols-7 border-b bg-muted/30">
                    {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map(day => (
                      <div key={day} className="px-2 py-2 text-center text-xs font-medium text-muted-foreground">{day}</div>
                    ))}
                  </div>
                  <div className="grid grid-cols-7">
                    {monthDays.map(day => (
                      <section key={day.toISOString()} className={cn(
                        "min-h-28 min-w-0 border-b border-r p-1.5",
                        !isSameMonth(day, selectedDate) && "bg-muted/20",
                        isToday(day) && "bg-primary/5",
                      )}>
                        <button type="button" onClick={() => { setSelectedDate(day); setView("day"); }}
                          className={cn("mb-1 flex h-7 w-7 items-center justify-center rounded-full text-xs", isToday(day) && "bg-primary text-primary-foreground")}>
                          {format(day, "d")}
                        </button>
                        <div className="space-y-1">
                          {eventsForDay(day).slice(0, 3).map(event => (
                            <div key={`${event.id}-${event.title}`} className="min-w-0 rounded-sm bg-secondary px-1 py-0.5 text-xs text-secondary-foreground">
                              {event.legacy && event.jobId != null ? (
                                <Link href={`/jobs/${event.jobId}`} className="block hover:underline">
                                  <span className="block truncate font-medium">{event.legacy ? "All day" : eventTime(event.startsAt)} · {event.customerName}</span>
                                  <span className="block truncate">{event.title} · {typeLabel(event.eventType)}</span>
                                  <span className="block truncate">{event.jobLabel} · {event.location ?? "No location"} · {event.status}</span>
                                </Link>
                              ) : (
                                <button type="button" onClick={() => openEdit(event)} className="block w-full text-left" title={`${event.customerName} · ${event.title} · ${event.location ?? "No location"}`}>
                                  <span className="block truncate font-medium">{eventTime(event.startsAt)} · {event.customerName}</span>
                                  <span className="block truncate">{event.title} · {typeLabel(event.eventType)}</span>
                                  <span className="block truncate">{event.jobLabel ?? "No linked Job"} · {event.location ?? "No location"} · {event.status}</span>
                                </button>
                              )}
                            </div>
                          ))}
                          {eventsForDay(day).length > 3 && <p className="px-1 text-xs text-muted-foreground">+{eventsForDay(day).length - 3} more</p>}
                        </div>
                      </section>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </section>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit calendar event" : "Add to Schedule"}</DialogTitle>
            <DialogDescription>{editing ? "Update the appointment details or change its time." : "Add a visit, fitting or delivery to your calendar."}</DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={saveEvent}>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Customer">
                <Input value={form.customerName} onChange={e => setForm({ ...form, customerName: e.target.value })} required maxLength={300} autoComplete="off" />
              </Field>
              <Field label="Job">
                <Select value={form.jobId || "none"} onValueChange={changeJob}>
                  <SelectTrigger aria-label="Link to Job"><SelectValue placeholder="No linked Job" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No linked Job</SelectItem>
                    {jobs.map(job => <SelectItem key={job.id} value={String(job.id)}>J-{job.id} · {job.customerName}{job.projectType ? ` · ${job.projectType}` : ""}</SelectItem>)}
                  </SelectContent>
                </Select>
              </Field>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Event name">
                <Input value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} required maxLength={200} placeholder="e.g. Garage gates site measure" />
              </Field>
              <Field label="Event type">
                <Select value={form.eventType} onValueChange={value => setForm({ ...form, eventType: value as EventForm["eventType"] })}>
                  <SelectTrigger aria-label="Event type"><SelectValue /></SelectTrigger>
                  <SelectContent>{eventTypeOptions.map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
                </Select>
              </Field>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Starts">
                <Input type="datetime-local" value={form.startsAt} onChange={e => setForm({ ...form, startsAt: e.target.value })} required />
              </Field>
              <Field label="Ends">
                <Input type="datetime-local" value={form.endsAt} onChange={e => setForm({ ...form, endsAt: e.target.value })} required />
              </Field>
            </div>
            <Field label="Location">
              <Input value={form.location} onChange={e => setForm({ ...form, location: e.target.value })} maxLength={500} placeholder="Site address or area" />
            </Field>
            <Field label="Notes">
              <Textarea value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} maxLength={4000} rows={3} placeholder="Access details, measurements or other notes" />
            </Field>
            {editing && (
              <Field label="Status">
                <Select value={form.status ?? "scheduled"} onValueChange={value => setForm({ ...form, status: value as CalendarEvent["status"] })}>
                  <SelectTrigger aria-label="Event status"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="scheduled">Scheduled</SelectItem>
                    <SelectItem value="completed">Complete</SelectItem>
                    <SelectItem value="cancelled">Cancelled</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            )}
            <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
              <Button variant="outline" type="button" onClick={() => setDialogOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={saving}>{saving ? "Saving…" : editing ? "Save changes" : "Add event"}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </main>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="min-w-0 space-y-1.5"><Label>{label}</Label>{children}</div>;
}

function EmptyDay({ date, onAdd }: { date: Date; onAdd: () => void }) {
  return (
    <Card><CardContent className="flex flex-col items-center gap-2 p-10 text-center">
      <Clock3 className="h-8 w-8 text-muted-foreground" aria-hidden="true" />
      <p className="font-medium text-foreground">No events on {format(date, "EEEE")}</p>
      <Button variant="outline" onClick={onAdd}><Plus className="mr-1 h-4 w-4" /> Add event</Button>
    </CardContent></Card>
  );
}
