import { useEffect, useMemo } from "react";
import {
  useGetDashboard, getGetDashboardQueryKey,
  useListJobs, getListJobsQueryKey,
  useListQuotes, getListQuotesQueryKey,
  useListInvoices, getListInvoicesQueryKey,
  useListEnquiries, getListEnquiriesQueryKey,
  useListAiCalls,
} from "@workspace/api-client-react";
import { useUser } from "@clerk/react";
import { Link } from "wouter";
import { format, isToday, parseISO, addDays, startOfDay } from "date-fns";
import {
  Inbox, ChevronRight, Sparkles, Calendar, MapPin, Phone, PhoneOff, PhoneForwarded,
  CheckCircle2, AlertCircle, Timer, Plus, FileText, Quote, Briefcase, RotateCw,
  type LucideIcon,
} from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { formatCurrency, formatDate, cn } from "@/lib/utils";
import { useToast } from "@/hooks/use-toast";
import { FIRST_ENQUIRY_SEEN_KEY } from "@/components/setup-banner";
import { SummaryCard, parseSummary } from "@/components/summary-card";
import { openAssistant } from "@/lib/assistant-events";
import {
  pipelineSummary, activeJobs, invoicedThisMonth, paymentsDue, greetingFor,
  PIPELINE_STAGE_LABELS, type PipelineStage,
} from "@/lib/dashboard-metrics";
import { eventsFromJobs, EVENT_CONFIG } from "./schedule";

/* ── Status helpers (shared with other pages) ───────────────────────────── */
export function getStatusColorBarClass(status: string) {
  switch (status) {
    case "new_enquiry":      return "bg-teal-500";
    case "reviewing":
    case "survey_required":  return "bg-amber-500";
    case "quote_sent":       return "bg-violet-500";
    case "won":              return "bg-emerald-500";
    case "lost":             return "bg-red-500";
    default:                 return "bg-gray-300";
  }
}

export function StatusBadge({ status }: { status: string }) {
  const map: Record<string, { label: string; color: string }> = {
    new_enquiry:     { label: "New",            color: "bg-teal-50 text-teal-700 border-teal-200" },
    reviewing:       { label: "Reviewing",      color: "bg-amber-50 text-amber-700 border-amber-200" },
    survey_required: { label: "Survey Required",color: "bg-amber-50 text-amber-700 border-amber-200" },
    quote_sent:      { label: "Quote Sent",     color: "bg-violet-50 text-violet-700 border-violet-200" },
    won:             { label: "Won",            color: "bg-emerald-50 text-emerald-700 border-emerald-200" },
    lost:            { label: "Lost",           color: "bg-red-50 text-red-700 border-red-200" },
  };
  const s = map[status] || { label: status, color: "bg-gray-50 text-gray-700 border-gray-200" };
  return (
    <span className={`px-2.5 py-1 rounded-md text-[11px] font-bold uppercase tracking-wider border shadow-sm ${s.color}`}>
      {s.label}
    </span>
  );
}

const REFRESH = 60_000;
const STAGE_BAR: Record<PipelineStage, string> = {
  reviewing: "bg-primary/40",
  survey_required: "bg-primary/70",
  quote_sent: "bg-primary",
};

/* ── Main dashboard ─────────────────────────────────────────────────────── */
export default function Dashboard() {
  const { user } = useUser();
  const { toast } = useToast();

  const dash = useGetDashboard({ query: { queryKey: getGetDashboardQueryKey(), refetchInterval: REFRESH } });
  const quotesQ = useListQuotes({ query: { queryKey: getListQuotesQueryKey(), refetchInterval: REFRESH } });
  const invoicesQ = useListInvoices({ query: { queryKey: getListInvoicesQueryKey(), refetchInterval: REFRESH } });
  const jobsQ = useListJobs({ query: { queryKey: getListJobsQueryKey(), refetchInterval: REFRESH } });
  const { data: enquiries } = useListEnquiries(undefined, {
    query: { queryKey: getListEnquiriesQueryKey(), refetchInterval: 30_000 },
  });

  // One-time "widget is live" toast when the very first enquiry arrives.
  useEffect(() => {
    if (!enquiries || enquiries.length === 0) return;
    if (localStorage.getItem(FIRST_ENQUIRY_SEEN_KEY) === "1") return;
    localStorage.setItem(FIRST_ENQUIRY_SEEN_KEY, "1");
    toast({ title: "Your widget is live", description: "Your first enquiry just came in through your website." });
  }, [enquiries]); // eslint-disable-line react-hooks/exhaustive-deps

  const quotes = quotesQ.data;
  const invoices = invoicesQ.data;
  const jobs = jobsQ.data;

  const metrics = useMemo(() => {
    const now = new Date();
    return {
      pipeline: pipelineSummary(quotes ?? []),
      jobs: activeJobs(jobs ?? []),
      invoiced: invoicedThisMonth(invoices ?? [], now),
      due: paymentsDue(invoices ?? [], now),
    };
  }, [quotes, invoices, jobs]);

  const upcoming = useMemo(() => {
    const today = startOfDay(new Date());
    const end = addDays(today, 14);
    return eventsFromJobs(jobs ?? [])
      .filter((e) => {
        const d = parseISO(e.date);
        return !isNaN(d.getTime()) && d >= today && d < end;
      })
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(0, 5);
  }, [jobs]);

  const now = new Date();
  const firstName = user?.firstName || user?.fullName?.split(" ")[0] || "";
  const queries = [dash, quotesQ, invoicesQ, jobsQ];
  const isLoading = queries.some((q) => q.isLoading);
  const isError = queries.some((q) => q.isError);

  return (
    <div className="max-w-7xl mx-auto animate-in fade-in-0 duration-300">
      {/* Greeting */}
      <div className="flex items-start justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl md:text-3xl font-extrabold tracking-tight text-foreground" data-testid="text-greeting">
            {greetingFor(now)}{firstName ? `, ${firstName}` : ""}
          </h1>
          <p className="text-sm text-muted-foreground mt-1">Here's what's happening with your business today.</p>
        </div>
        <div className="hidden sm:flex items-center gap-2 rounded-lg border bg-card px-3 h-9 text-sm font-semibold text-foreground shrink-0">
          <Calendar className="w-4 h-4 text-muted-foreground" />
          {format(now, "EEE d MMM")}
        </div>
      </div>

      {isError ? (
        <Card className="border-destructive/30">
          <CardContent className="p-6 flex flex-col sm:flex-row sm:items-center gap-4">
            <AlertCircle className="w-5 h-5 text-destructive shrink-0" />
            <div className="flex-1">
              <p className="font-bold text-foreground">Couldn't load your dashboard</p>
              <p className="text-sm text-muted-foreground">Check your connection and try again.</p>
            </div>
            <Button variant="outline" onClick={() => queries.forEach((q) => q.refetch())} className="gap-2" data-testid="button-retry-dashboard">
              <RotateCw className="w-4 h-4" /> Retry
            </Button>
          </CardContent>
        </Card>
      ) : isLoading || !dash.data ? (
        <DashboardSkeleton />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 flex flex-col gap-6">
            <PipelineHero summary={metrics.pipeline} />

            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <MetricTile icon={Quote} label="Open quotes" value={formatCurrency(metrics.pipeline.total)} sub={`${metrics.pipeline.count} active`} href="/quotes" testId="metric-quotes" />
              <MetricTile icon={Briefcase} label="Active jobs" value={String(metrics.jobs.active)} sub={`${metrics.jobs.inProgress} in progress`} href="/jobs" testId="metric-jobs" />
              <MetricTile icon={FileText} label="Invoiced (MTD)" value={formatCurrency(metrics.invoiced.total)} sub={`${metrics.invoiced.count} invoice${metrics.invoiced.count === 1 ? "" : "s"}`} href="/invoices" testId="metric-invoiced" />
              <MetricTile
                icon={AlertCircle}
                label="Payments due"
                value={formatCurrency(metrics.due.total)}
                sub={metrics.due.overdue > 0 ? `${metrics.due.overdue} overdue` : `${metrics.due.count} awaiting`}
                subClass={metrics.due.overdue > 0 ? "text-destructive font-semibold" : undefined}
                href="/invoices"
                testId="metric-due"
              />
            </div>

            <RecentEnquiries items={dash.data.recentEnquiries} />
          </div>

          <div className="flex flex-col gap-6">
            <QuickActions />
            <UpcomingSchedule events={upcoming} />
          </div>
        </div>
      )}

      {/* Existing widgets kept reachable */}
      {!isLoading && !isError && dash.data && (
        <div className="space-y-6 mt-6">
          <TodaysCallsWidget />
          <AiSummariesSection recentEnquiries={dash.data.recentEnquiries} />
        </div>
      )}
    </div>
  );
}

function DashboardSkeleton() {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6" data-testid="dashboard-loading">
      <div className="lg:col-span-2 flex flex-col gap-6">
        <Skeleton className="h-48 rounded-2xl" />
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-24 rounded-xl" />)}
        </div>
        <Skeleton className="h-64 rounded-2xl" />
      </div>
      <div className="flex flex-col gap-6">
        <Skeleton className="h-64 rounded-2xl" />
        <Skeleton className="h-56 rounded-2xl" />
      </div>
    </div>
  );
}

/* Hero: open-quote pipeline value with honest stage composition (no invented trend). */
function PipelineHero({ summary }: { summary: ReturnType<typeof pipelineSummary> }) {
  return (
    <section className="rounded-2xl bg-sidebar text-sidebar-foreground p-6 md:p-7" data-testid="card-pipeline">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-sm font-semibold text-sidebar-foreground/70">Pipeline value</p>
          <p className="text-4xl md:text-5xl font-extrabold tracking-tight mt-2" data-testid="text-pipeline-value">
            {formatCurrency(summary.total)}
          </p>
          <p className="text-sm text-sidebar-foreground/60 mt-2">
            {summary.count} open quote{summary.count === 1 ? "" : "s"}, incl. VAT
          </p>
        </div>
        <Link href="/quotes" className="text-sm font-semibold text-primary hover:text-primary/80 flex items-center gap-1 shrink-0" data-testid="link-pipeline-quotes">
          Quotes <ChevronRight className="w-4 h-4" />
        </Link>
      </div>

      {summary.total > 0 ? (
        <div className="mt-6">
          <div className="flex h-2 rounded-full overflow-hidden gap-0.5 bg-sidebar-accent" role="img" aria-label="Pipeline value by stage">
            {summary.stages.filter((s) => s.value > 0).map((s) => (
              <div key={s.stage} className={STAGE_BAR[s.stage]} style={{ flexGrow: s.value }} />
            ))}
          </div>
          <dl className="grid grid-cols-3 gap-3 mt-4">
            {summary.stages.map((s) => (
              <div key={s.stage}>
                <dt className="flex items-center gap-1.5 text-xs text-sidebar-foreground/60">
                  <span className={cn("w-2 h-2 rounded-sm", STAGE_BAR[s.stage])} />
                  {PIPELINE_STAGE_LABELS[s.stage]}
                </dt>
                <dd className="text-sm font-bold mt-0.5">{formatCurrency(s.value)} <span className="font-medium text-sidebar-foreground/50">· {s.count}</span></dd>
              </div>
            ))}
          </dl>
        </div>
      ) : (
        <p className="mt-6 text-sm text-sidebar-foreground/60">No open quotes yet. Create one to start building your pipeline.</p>
      )}
    </section>
  );
}

function MetricTile({ icon: Icon, label, value, sub, subClass, href, testId }: {
  icon: LucideIcon; label: string; value: string; sub: string; subClass?: string; href: string; testId: string;
}) {
  return (
    <Link href={href} className="rounded-xl border bg-card p-4 hover:border-primary/40 transition-colors" data-testid={testId}>
      <p className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
        <Icon className="w-3.5 h-3.5" /> {label}
      </p>
      <p className="text-xl md:text-2xl font-extrabold tracking-tight text-foreground mt-2 truncate">{value}</p>
      <p className={cn("text-xs text-muted-foreground mt-1", subClass)}>{sub}</p>
    </Link>
  );
}

function QuickActions() {
  const neutral = "w-full justify-start gap-2";
  return (
    <Card className="rounded-2xl">
      <CardContent className="p-5">
        <h2 className="text-base font-bold text-foreground mb-3">Quick actions</h2>
        <div className="flex flex-col gap-2">
          {/* Enquiries are created from captured details; the assistant's Enquiries mode saves a real enquiry. */}
          <Button className={neutral} onClick={() => openAssistant("enquiries")} data-testid="action-new-enquiry">
            <Plus className="w-4 h-4" /> New enquiry
          </Button>
          <Button asChild variant="outline" className={neutral}>
            <Link href="/quotes/new" data-testid="action-create-quote"><Quote className="w-4 h-4" /> Create quote</Link>
          </Button>
          <Button asChild variant="outline" className={neutral}>
            <Link href="/invoices?new=1" data-testid="action-create-invoice"><FileText className="w-4 h-4" /> Create invoice</Link>
          </Button>
          <Button asChild variant="outline" className={neutral}>
            <Link href="/jobs?new=1" data-testid="action-add-job"><Briefcase className="w-4 h-4" /> Add job</Link>
          </Button>
          <Button variant="outline" className={neutral} onClick={() => openAssistant()} data-testid="action-ask-workrate">
            <Sparkles className="w-4 h-4" /> Ask WorkRate
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function UpcomingSchedule({ events }: { events: ReturnType<typeof eventsFromJobs> }) {
  return (
    <Card className="rounded-2xl">
      <CardContent className="p-5">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-base font-bold text-foreground">Upcoming schedule</h2>
          <Link href="/schedule" className="text-sm font-semibold text-primary hover:text-primary/80 flex items-center gap-1" data-testid="link-schedule">
            Calendar <ChevronRight className="w-4 h-4" />
          </Link>
        </div>
        {events.length === 0 ? (
          <div className="flex flex-col items-center text-center py-6">
            <Calendar className="w-6 h-6 text-muted-foreground mb-2" />
            <p className="text-sm font-semibold text-foreground">Nothing in the next two weeks</p>
            <p className="text-xs text-muted-foreground mt-1">Add survey or install dates on a job to see them here.</p>
          </div>
        ) : (
          <ul className="flex flex-col divide-y">
            {events.map((ev) => {
              const d = parseISO(ev.date);
              const cfg = EVENT_CONFIG[ev.type];
              return (
                <li key={ev.id}>
                  <Link href={`/jobs/${ev.jobId}`} className="flex items-center gap-3 py-3 hover:bg-secondary/50 -mx-2 px-2 rounded-lg transition-colors" data-testid={`schedule-event-${ev.id}`}>
                    <div className={cn("w-11 shrink-0 rounded-lg text-center py-1", isToday(d) ? "bg-primary/15 text-foreground" : "bg-secondary text-foreground")}>
                      <p className="text-[10px] font-bold uppercase text-muted-foreground">{format(d, "EEE")}</p>
                      <p className="text-base font-extrabold leading-tight">{format(d, "d")}</p>
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-foreground truncate">{ev.jobName}</p>
                      <p className="text-xs text-muted-foreground truncate flex items-center gap-1">
                        <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", cfg.dot)} />
                        {cfg.label}{ev.location ? ` · ${ev.location}` : ""}
                      </p>
                    </div>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function RecentEnquiries({ items }: { items: { id: number; customerName: string; status: string; projectType?: string | null; location?: string | null; createdAt: string }[] }) {
  return (
    <Card className="rounded-2xl">
      <CardContent className="p-5">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-base font-bold text-foreground">Recent enquiries</h2>
          <Link href="/enquiries" className="text-sm font-semibold text-primary hover:text-primary/80 flex items-center gap-1" data-testid="link-enquiries">
            View all <ChevronRight className="w-4 h-4" />
          </Link>
        </div>
        {items.length === 0 ? (
          <div className="flex flex-col items-center text-center py-8">
            <div className="w-12 h-12 rounded-full bg-primary/15 text-foreground flex items-center justify-center mb-3">
              <Inbox className="w-5 h-5" />
            </div>
            <p className="text-sm font-semibold text-foreground">No enquiries yet</p>
            <p className="text-xs text-muted-foreground mt-1 mb-4">Add your website widget to start capturing leads.</p>
            <Button asChild size="sm" variant="outline">
              <Link href="/settings/integrations/website-widget" data-testid="link-setup-widget">Set up widget</Link>
            </Button>
          </div>
        ) : (
          <ul className="flex flex-col divide-y">
            {items.map((enq) => {
              const initials = (enq.customerName || "?").split(" ").map((w) => w[0]).slice(0, 2).join("").toUpperCase();
              return (
                <li key={enq.id}>
                  <Link href={`/enquiries/${enq.id}`} className="flex items-center gap-3 py-3 hover:bg-secondary/50 -mx-2 px-2 rounded-lg transition-colors" data-testid={`row-enquiry-${enq.id}`}>
                    <div className="w-9 h-9 rounded-full bg-secondary text-foreground flex items-center justify-center text-xs font-bold shrink-0">{initials}</div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-foreground truncate">{enq.customerName}</p>
                      <p className="text-xs text-muted-foreground truncate">{enq.projectType || "Enquiry"}</p>
                    </div>
                    {enq.location && (
                      <span className="hidden sm:flex items-center gap-1 text-xs text-muted-foreground min-w-0 max-w-40 truncate">
                        <MapPin className="w-3 h-3 shrink-0" /> {enq.location}
                      </span>
                    )}
                    <span className="hidden sm:block text-xs text-muted-foreground shrink-0 w-20 text-right">{formatDate(enq.createdAt)}</span>
                    <StatusBadge status={enq.status} />
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/* ── AI Summaries Section ─────────────────────────────────────────────────── */
function AiSummariesSection({ recentEnquiries }: { recentEnquiries: any[] }) {
  const summarised = recentEnquiries.filter((e) => e.aiSummary && parseSummary(e.aiSummary));
  if (summarised.length === 0) return null;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between pb-2 border-b border-border/60">
        <h2 className="text-xl font-bold tracking-tight flex items-center gap-2">
          <Sparkles className="w-5 h-5 text-primary" /> Latest AI Job Summaries
        </h2>
        <Link href="/enquiries" className="text-sm font-semibold text-primary hover:text-primary/80 transition-colors flex items-center gap-1">
          All leads <ChevronRight className="w-4 h-4" />
        </Link>
      </div>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {summarised.map((enq) => (
          <Link key={enq.id} href={`/enquiries/${enq.id}`}>
            <Card className="border-border/60 shadow-sm hover:shadow-md transition-all cursor-pointer bg-card rounded-2xl overflow-hidden group hover:border-primary/30">
              <div className="px-5 py-4 border-b border-border/60 bg-secondary/30 flex items-start justify-between gap-2">
                <div>
                  <h3 className="font-bold text-sm text-foreground leading-tight">{enq.customerName}</h3>
                  <p className="text-xs text-muted-foreground font-semibold mt-0.5">{enq.projectType || "General Enquiry"}</p>
                </div>
                <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground font-semibold shrink-0 pt-0.5">
                  <Calendar className="w-3 h-3" />
                  {formatDate(enq.createdAt)}
                </div>
              </div>
              <CardContent className="p-5">
                <SummaryCard aiSummary={enq.aiSummary!} />
              </CardContent>
            </Card>
          </Link>
        ))}
      </div>
    </div>
  );
}

/* ── Today's Calls Widget ─────────────────────────────────────────────────── */
function TodaysCallsWidget() {
  const { data: calls } = useListAiCalls();

  const todayCalls = (calls ?? []).filter((c) => {
    const ts = c.callStartedAt ?? c.createdAt;
    return ts ? isToday(parseISO(ts)) : false;
  });

  if (todayCalls.length === 0) return null;

  const statusIcons: Record<string, React.ReactNode> = {
    completed:   <CheckCircle2 className="w-4 h-4 text-green-600" />,
    missed:      <PhoneOff className="w-4 h-4 text-red-500" />,
    transferred: <PhoneForwarded className="w-4 h-4 text-teal-600" />,
    dropped:     <AlertCircle className="w-4 h-4 text-amber-600" />,
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between pb-2 border-b border-border/60">
        <h2 className="text-xl font-bold tracking-tight flex items-center gap-2">
          <Phone className="w-5 h-5 text-primary" /> Today's Calls
        </h2>
        <Link href="/ai-receptionist" className="text-sm font-semibold text-primary hover:text-primary/80 transition-colors flex items-center gap-1">
          View all <ChevronRight className="w-4 h-4" />
        </Link>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
        {todayCalls.slice(0, 6).map((call) => (
          <Link key={call.id} href="/ai-receptionist">
            <div className="bg-card border border-border/60 rounded-2xl p-4 shadow-sm hover:shadow-md hover:border-primary/20 transition-all cursor-pointer group">
              <div className="flex items-start justify-between gap-2 mb-2">
                <div className="flex items-center gap-2 min-w-0">
                  <div className="w-8 h-8 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
                    <Phone className="w-4 h-4 text-primary" />
                  </div>
                  <div className="min-w-0">
                    <div className="font-black text-sm tracking-tight truncate">
                      {call.callerName || call.callerPhone || "Unknown caller"}
                    </div>
                    {call.callerPhone && call.callerName && (
                      <div className="text-xs text-muted-foreground truncate">{call.callerPhone}</div>
                    )}
                  </div>
                </div>
                {statusIcons[call.callStatus] ?? <Phone className="w-4 h-4 text-muted-foreground" />}
              </div>

              {call.aiSummary && (() => {
                try {
                  const s = JSON.parse(call.aiSummary);
                  return s.summary ? (
                    <p className="text-xs text-muted-foreground font-medium line-clamp-2 mb-2 leading-relaxed">{s.summary}</p>
                  ) : null;
                } catch { return null; }
              })()}

              <div className="flex items-center gap-3 flex-wrap">
                {call.durationSeconds != null && (
                  <span className="text-xs text-muted-foreground flex items-center gap-1 font-medium">
                    <Timer className="w-3 h-3" />
                    {Math.floor(call.durationSeconds / 60) > 0
                      ? `${Math.floor(call.durationSeconds / 60)}m ${call.durationSeconds % 60}s`
                      : `${call.durationSeconds}s`}
                  </span>
                )}
                {call.followUpRequired && (
                  <span className="text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded-md">
                    Follow-up
                  </span>
                )}
                {call.surveySuggested && (
                  <span className="text-[10px] font-bold text-violet-700 bg-violet-50 border border-violet-200 px-1.5 py-0.5 rounded-md">
                    Survey
                  </span>
                )}
              </div>
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}
