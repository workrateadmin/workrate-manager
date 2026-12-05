import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useParams } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useQueryClient } from "@tanstack/react-query";
import { useListJobs, getListJobsQueryKey, useCreateJob } from "@workspace/api-client-react";
import { Briefcase, Plus, Search, MapPin, AlertCircle, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { useToast } from "@/hooks/use-toast";
import { cn, formatCurrency } from "@/lib/utils";
import { JobStatusBadge } from "@/components/job-status";
import { EmptyTab } from "@/components/job-workspace";
import { filterJobs, jobRef, type JobFilter } from "@/lib/job-workspace";
import { displayText } from "@/lib/display-text";
import { JobDetailContent } from "./job-detail";

// Re-exported for existing importers (schedule.tsx).
export { JOB_STATUSES, JobStatusBadge, type JobStatus } from "@/components/job-status";

function useIsDesktop() {
  const query = "(min-width: 1024px)";
  const [match, setMatch] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const mql = window.matchMedia(query);
    const onChange = () => setMatch(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return match;
}

/* ── Page: list + workspace (desktop split, mobile stacked) ─────────────── */
export default function Jobs() {
  const params = useParams<{ id?: string }>();
  const selectedId = params.id ? Number(params.id) : null;
  const isDesktop = useIsDesktop();
  const [newOpen, setNewOpen] = useState(false);
  const [filter, setFilter] = useState<JobFilter>("all");
  const [search, setSearch] = useState("");

  const { data: jobs, isLoading, isError, refetch } = useListJobs({
    query: { queryKey: getListJobsQueryKey(), refetchInterval: 60_000 },
  });

  // Deep link: /jobs?new=1 opens the New Job dialog once.
  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    if (sp.get("new") === "1") {
      setNewOpen(true);
      sp.delete("new");
      const qs = sp.toString();
      window.history.replaceState(null, "", window.location.pathname + (qs ? `?${qs}` : ""));
    }
  }, []);

  const all = jobs ?? [];
  const counts = useMemo(() => ({
    all: all.length,
    active: all.filter((j) => j.status !== "Completed").length,
    completed: all.filter((j) => j.status === "Completed").length,
  }), [all]);
  const visible = useMemo(() => filterJobs(all, filter, search), [all, filter, search]);

  // Mobile: a selected job takes the full screen.
  if (!isDesktop && selectedId) {
    return <JobDetailContent key={selectedId} jobId={selectedId} />;
  }

  const panelId = selectedId ?? visible[0]?.id ?? null;

  return (
    <div className="max-w-7xl mx-auto min-w-0 animate-in fade-in-0 duration-300 motion-reduce:animate-none">
      <div className="flex items-start justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl md:text-3xl font-extrabold tracking-tight text-foreground">Jobs</h1>
          <p className="text-sm text-muted-foreground mt-1">Manage jobs, linked enquiries, quotes, invoices and payments in one place.</p>
        </div>
        <Button onClick={() => setNewOpen(true)} className="gap-1.5 shrink-0" data-testid="button-new-job">
          <Plus className="w-4 h-4" aria-hidden="true" /> <span className="hidden sm:inline">New job</span><span className="sr-only sm:hidden">New job</span>
        </Button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[20rem_1fr] gap-6 items-start">
        {/* List */}
        <aside className="space-y-3 lg:sticky lg:top-6">
          <div className="relative">
            <Search className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
            <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search jobs, customers, places" className="pl-9" aria-label="Search jobs" data-testid="input-search-jobs" />
          </div>
          <Tabs value={filter} onValueChange={(v) => setFilter(v as JobFilter)}>
            <TabsList className="w-full grid grid-cols-3">
              <TabsTrigger value="all" data-testid="filter-all">All ({counts.all})</TabsTrigger>
              <TabsTrigger value="active" data-testid="filter-active">Active ({counts.active})</TabsTrigger>
              <TabsTrigger value="completed" data-testid="filter-completed">Done ({counts.completed})</TabsTrigger>
            </TabsList>
          </Tabs>

          {isLoading ? (
            <div className="space-y-2">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-20 rounded-xl" />)}</div>
          ) : isError ? (
            <EmptyTab icon={AlertCircle} title="Couldn't load jobs" body="Check your connection and try again."
              action={<Button variant="outline" className="gap-1.5" onClick={() => refetch()} data-testid="button-retry-jobs"><RotateCw className="w-4 h-4" /> Retry</Button>} />
          ) : all.length === 0 ? (
            <EmptyTab icon={Briefcase} title="No jobs yet" body="Add a job directly, or win a quote to create one."
              action={<Button className="gap-1.5" onClick={() => setNewOpen(true)}><Plus className="w-4 h-4" /> New job</Button>} />
          ) : visible.length === 0 ? (
            <EmptyTab icon={Search} title="No matching jobs" body="Try a different search or filter."
              action={<Button variant="outline" onClick={() => { setSearch(""); setFilter("all"); }} data-testid="button-clear-job-filters">Clear filters</Button>} />
          ) : (
            <ul className="space-y-2" data-testid="list-jobs">
              {visible.map((job) => {
                const active = isDesktop && job.id === panelId;
                return (
                  <li key={job.id}>
                    <Link
                      href={`/jobs/${job.id}`}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "block min-w-0 rounded-xl border bg-card px-4 py-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        active ? "border-primary bg-primary/10" : "hover:border-primary/40",
                      )}
                      data-testid={`row-job-${job.id}`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <p className="min-w-0 text-sm font-bold text-foreground truncate">
                          {jobRef(job.id)} · {displayText(job.projectType) || displayText(job.customerName, "Job")}
                        </p>
                        <JobStatusBadge status={job.status} />
                      </div>
                      <div className="flex items-center justify-between gap-2 mt-1 text-xs text-muted-foreground">
                        <span className="min-w-0 truncate flex items-center gap-1">
                          {displayText(job.customerName, "Unnamed customer")}{displayText(job.location) && <><MapPin className="w-3 h-3 ml-1 shrink-0" />{displayText(job.location)}</>}
                        </span>
                        {job.totalWithVat > 0 && <span className="font-semibold text-foreground shrink-0">{formatCurrency(job.totalWithVat)}</span>}
                      </div>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </aside>

        {/* Workspace (desktop only; mobile navigates to the job) */}
        {isDesktop && (
          <section className="min-w-0">
            {panelId ? (
              <JobDetailContent key={panelId} jobId={panelId} embedded />
            ) : !isLoading && all.length > 0 ? (
              <EmptyTab icon={Briefcase} title="Select a job" body="Pick a job from the list to see everything linked to it." />
            ) : null}
          </section>
        )}
      </div>

      <NewJobDialog open={newOpen} onOpenChange={setNewOpen} />
    </div>
  );
}

/* ── New Job dialog (standalone job, no enquiry required) ───────────────── */
const newJobSchema = z.object({
  customerName: z.string().trim().min(1, "Customer name is required"),
  customerEmail: z.union([z.literal(""), z.string().trim().email("Enter a valid email")]),
  customerPhone: z.string().trim(),
  location: z.string().trim(),
  projectType: z.string().trim(),
  projectDescription: z.string().trim(),
  notes: z.string().trim(),
});
type NewJobValues = z.infer<typeof newJobSchema>;
const EMPTY: NewJobValues = { customerName: "", customerEmail: "", customerPhone: "", location: "", projectType: "", projectDescription: "", notes: "" };

function NewJobDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const form = useForm<NewJobValues>({ resolver: zodResolver(newJobSchema), defaultValues: EMPTY });

  const createJob = useCreateJob({
    mutation: {
      onSuccess: (job) => {
        queryClient.invalidateQueries({ queryKey: getListJobsQueryKey() });
        toast({ title: "Job created", description: job.customerName });
        form.reset(EMPTY);
        onOpenChange(false);
        navigate(`/jobs/${job.id}`);
      },
      onError: () => toast({ title: "Couldn't create job", description: "Please try again.", variant: "destructive" }),
    },
  });

  const onSubmit = (v: NewJobValues) => {
    const opt = (s: string) => (s ? s : undefined);
    createJob.mutate({
      data: {
        customerName: v.customerName,
        customerEmail: opt(v.customerEmail),
        customerPhone: opt(v.customerPhone),
        location: opt(v.location),
        projectType: opt(v.projectType),
        projectDescription: opt(v.projectDescription),
        notes: opt(v.notes),
      },
    });
  };

  const text = (name: keyof NewJobValues, label: string, placeholder: string, type = "text") => (
    <FormField control={form.control} name={name} render={({ field }) => (
      <FormItem>
        <FormLabel>{label}</FormLabel>
        <FormControl><Input type={type} placeholder={placeholder} {...field} data-testid={`input-job-${name}`} /></FormControl>
        <FormMessage />
      </FormItem>
    )} />
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>New job</DialogTitle>
          <DialogDescription>Add work that didn't come through an enquiry. You can link a quote and invoices later.</DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            {text("customerName", "Customer name", "James Clark")}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {text("customerPhone", "Phone", "07…", "tel")}
              {text("customerEmail", "Email", "name@example.com", "email")}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {text("location", "Site / town", "Watford")}
              {text("projectType", "Job type", "Garage gates")}
            </div>
            <FormField control={form.control} name="projectDescription" render={({ field }) => (
              <FormItem>
                <FormLabel>Description</FormLabel>
                <FormControl><Textarea rows={3} placeholder="Sizes, style, finish…" {...field} data-testid="input-job-projectDescription" /></FormControl>
                <FormMessage />
              </FormItem>
            )} />
            <FormField control={form.control} name="notes" render={({ field }) => (
              <FormItem>
                <FormLabel>Notes</FormLabel>
                <FormControl><Textarea rows={2} placeholder="Access, parking, anything useful" {...field} data-testid="input-job-notes" /></FormControl>
                <FormMessage />
              </FormItem>
            )} />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button type="submit" disabled={createJob.isPending} data-testid="button-create-job">
                {createJob.isPending ? "Creating…" : "Create job"}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
