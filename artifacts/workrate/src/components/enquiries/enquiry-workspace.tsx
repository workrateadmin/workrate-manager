import { useListEnquiries, getListEnquiriesQueryKey } from "@workspace/api-client-react";
import { Link, useSearch } from "wouter";
import { useMemo, useState } from "react";
import { Search, Inbox, Kanban, AlertCircle, RotateCw, MousePointerClick, ImageIcon } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { displayText } from "@/lib/display-text";
import { INBOX_FILTERS, filterEnquiries, relativeTime, statusLabel, parseFilterParam, type InboxFilter } from "@/lib/enquiry-inbox";
import { EnquiryDetailPanel } from "./enquiry-detail-panel";
import { PipelineView } from "./enquiry-pipeline";

const STATUS_PILL: Record<string, string> = {
  new_enquiry: "bg-teal-50 text-teal-700 border-teal-200",
  reviewing: "bg-amber-50 text-amber-700 border-amber-200",
  survey_required: "bg-amber-50 text-amber-700 border-amber-200",
  quote_sent: "bg-violet-50 text-violet-700 border-violet-200",
  won: "bg-emerald-50 text-emerald-700 border-emerald-200",
  lost: "bg-red-50 text-red-700 border-red-200",
};

export function StatusPill({ status }: { status: string }) {
  return (
    <span className={cn("inline-flex px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider border", STATUS_PILL[status] ?? "bg-gray-50 text-gray-700 border-gray-200")}>
      {statusLabel(status)}
    </span>
  );
}

export function EnquiryWorkspace({ selectedId }: { selectedId?: number }) {
  const [view, setView] = useState<"inbox" | "pipeline">("inbox");
  const searchString = useSearch();
  const params = new URLSearchParams(searchString);
  const filter = parseFilterParam(params.get("filter"));
  const search = params.get("q") ?? "";
  const updateSearch = (key: string, value: string) => {
    const next = new URLSearchParams(searchString);
    if (value) next.set(key, value);
    else next.delete(key);
    window.history.replaceState(null, "", `${window.location.pathname}${next.size ? `?${next}` : ""}`);
  };
  const setFilter = (value: InboxFilter) => updateSearch("filter", value);
  const setSearch = (value: string) => updateSearch("q", value);
  const listQ = useListEnquiries(undefined, { query: { queryKey: getListEnquiriesQueryKey() } });

  const rows = useMemo(() => filterEnquiries(listQ.data ?? [], filter, search), [listQ.data, filter, search]);
  const hasSelection = !!selectedId && selectedId > 0;

  if (view === "pipeline" && !hasSelection) {
    const pipelineRows = filterEnquiries(listQ.data ?? [], "all", search);
    return (
      <div className="space-y-5 animate-in fade-in-0 duration-300">
        <Toolbar view={view} setView={setView} search={search} setSearch={setSearch} />
        {listQ.isError ? <ListError onRetry={() => listQ.refetch()} /> : <PipelineView enquiries={pipelineRows} isLoading={listQ.isLoading} />}
      </div>
    );
  }

  return (
    <div className="lg:grid lg:grid-cols-3 lg:gap-6 animate-in fade-in-0 duration-300">
      {/* Inbox */}
      <aside
        className={cn(
          "lg:col-span-1 lg:sticky lg:top-4 lg:self-start lg:max-h-screen lg:flex lg:flex-col min-w-0",
          hasSelection && "hidden lg:flex",
        )}
        data-testid="panel-enquiry-inbox"
      >
        <div className="space-y-3 pb-3">
          <Toolbar view={view} setView={setView} search={search} setSearch={setSearch} compact />
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter enquiries">
            {INBOX_FILTERS.map((f) => (
              <button
                key={f.value}
                onClick={() => setFilter(f.value)}
                data-testid={`filter-${f.value}`}
                className={cn(
                  "px-3.5 min-h-11 rounded-full text-xs font-bold whitespace-nowrap transition-colors border",
                  filter === f.value ? "bg-foreground text-background border-foreground" : "bg-card text-foreground/70 border-border/60 hover:bg-secondary",
                )}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <div className="rounded-2xl border border-border/60 bg-card overflow-hidden lg:overflow-y-auto lg:flex-1">
          {listQ.isLoading ? (
            <div className="divide-y divide-border/60">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="p-4 space-y-2"><Skeleton className="h-4 w-1/2" /><Skeleton className="h-3 w-2/3" /><Skeleton className="h-3 w-1/3" /></div>
              ))}
            </div>
          ) : listQ.isError ? (
            <div className="p-4"><ListError onRetry={() => listQ.refetch()} /></div>
          ) : rows.length === 0 ? (
            <div className="text-center px-6 py-14">
              <div className="w-12 h-12 mx-auto rounded-full bg-secondary flex items-center justify-center mb-3"><Inbox className="w-6 h-6 text-muted-foreground/60" /></div>
              <p className="font-bold">{(listQ.data?.length ?? 0) === 0 ? "No enquiries yet" : "No matching enquiries"}</p>
              <p className="text-sm text-muted-foreground mt-1">
                {(listQ.data?.length ?? 0) === 0 ? "New enquiries from your widget, phone and WhatsApp land here." : "Try another filter or search term."}
              </p>
              {(filter !== "all" || search) && (
                <Button variant="outline" size="sm" className="mt-4 rounded-lg font-bold" onClick={() => window.history.replaceState(null, "", window.location.pathname)} data-testid="button-clear-filters">
                  Clear filters
                </Button>
              )}
            </div>
          ) : (
            <ul className="divide-y divide-border/60">
              {rows.map((e) => {
                const active = e.id === selectedId;
                return (
                  <li key={e.id}>
                    <Link
                      href={`/enquiries/${e.id}${searchString ? `?${searchString}` : ""}`}
                      data-testid={`row-enquiry-${e.id}`}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "block px-4 py-3.5 min-h-16 border-l-4 transition-colors",
                        active ? "bg-primary/10 border-l-primary" : "border-l-transparent hover:bg-secondary/60",
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <p className="font-bold text-sm text-foreground truncate">{displayText(e.customerName, "Unnamed customer")}</p>
                        <StatusPill status={e.status} />
                      </div>
                      <p className="text-sm font-medium text-foreground/80 truncate mt-0.5">{displayText(e.projectType, "General enquiry")}</p>
                      <p className="text-xs font-medium text-muted-foreground truncate mt-0.5 flex items-center gap-1.5">
                        <span className="truncate">{[displayText(e.location), relativeTime(e.createdAt)].filter(Boolean).join(" · ")}</span>
                        {e.attachmentCount > 0 && (
                          <span className="inline-flex items-center gap-0.5 shrink-0"><ImageIcon className="w-3 h-3" />{e.attachmentCount}</span>
                        )}
                        {(e as any).isTest && <span className="shrink-0 text-[9px] font-black uppercase tracking-widest text-orange-700">Test</span>}
                      </p>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>

      {/* Detail */}
      <section className={cn("lg:col-span-2 min-w-0", !hasSelection && "hidden lg:block")} data-testid="panel-enquiry-detail">
        {hasSelection ? (
          <EnquiryDetailPanel key={selectedId} id={selectedId!} showBack />
        ) : (
          <div className="h-full min-h-96 rounded-2xl border border-dashed border-border/60 bg-secondary/20 flex flex-col items-center justify-center text-center p-8">
            <MousePointerClick className="w-8 h-8 text-muted-foreground/50 mb-3" />
            <p className="font-bold text-lg">Select an enquiry</p>
            <p className="text-sm text-muted-foreground mt-1 max-w-xs">Choose an enquiry from the inbox to see what the customer needs and the next step.</p>
          </div>
        )}
      </section>
    </div>
  );
}

function Toolbar({ view, setView, search, setSearch, compact = false }: {
  view: "inbox" | "pipeline"; setView: (v: "inbox" | "pipeline") => void;
  search: string; setSearch: (v: string) => void; compact?: boolean;
}) {
  return (
    <div className={cn("flex items-center gap-2", !compact && "border-b border-border/60 pb-5")}>
      <div className={cn("relative flex-1", !compact && "max-w-md")}>
        <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search enquiries…"
          aria-label="Search enquiries"
          className="pl-10 h-11 bg-card border-border/60 rounded-full font-medium"
          data-testid="input-search-enquiries"
        />
      </div>
      <div className="hidden md:flex bg-secondary/80 p-1 rounded-full border border-border/40 shrink-0">
        {([["inbox", Inbox, "Inbox"], ["pipeline", Kanban, "Pipeline"]] as const).map(([v, Icon, label]) => (
          <button
            key={v}
            onClick={() => setView(v)}
            title={`${label} view`}
            data-testid={`button-view-${v}`}
            className={cn(
              "flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold transition-colors",
              view === v ? "bg-background shadow-sm text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Icon className="w-3.5 h-3.5" />
            <span className={cn(compact && "sr-only xl:not-sr-only")}>{label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function ListError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-col items-center text-center gap-3 py-8" data-testid="error-enquiries">
      <AlertCircle className="w-6 h-6 text-destructive" />
      <p className="text-sm font-semibold">Couldn't load enquiries.</p>
      <Button variant="outline" size="sm" onClick={onRetry} className="rounded-lg font-bold"><RotateCw className="w-3.5 h-3.5 mr-1.5" /> Retry</Button>
    </div>
  );
}
