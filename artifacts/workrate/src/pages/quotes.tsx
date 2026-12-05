/**
 * /quotes — list quotes from enquiries and quotes created manually.
 */
import { useListQuotes, getListQuotesQueryKey } from "@workspace/api-client-react";
import type { QuoteListItem } from "@workspace/api-client-react";
import { Link, useSearch } from "wouter";
import { awaitingResponse } from "@/lib/attention-filters";
import { displayText } from "@/lib/display-text";
import { useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { cn, formatDate } from "@/lib/utils";
import {
  FileText, Search, ChevronRight, Clock, ExternalLink, Plus,
} from "lucide-react";

const PIPELINE_LABEL: Record<string, string> = {
  reviewing: "Reviewing",
  survey_required: "Survey Required",
  quote_sent: "Quote Sent",
  won: "Won",
  lost: "Lost",
};

const PROPOSAL_LABEL: Record<string, string> = {
  draft: "Draft",
  sent: "Quote Sent",
  viewed: "Quote Sent",
  accepted: "Won",
  deposit_awaiting_payment: "Won",
  deposit_paid: "Won",
  declined: "Lost",
};

const FILTERS = [
  { value: "all", label: "All" },
  { value: "awaiting", label: "Awaiting response" },
  { value: "active", label: "In Progress" },
  { value: "sent", label: "Quote Sent" },
  { value: "won", label: "Won" },
  { value: "lost", label: "Lost" },
];

function quoteStatus(quote: QuoteListItem) {
  if (quote.enquiryId !== null) {
    return PIPELINE_LABEL[quote.pipelineStatus] ?? PROPOSAL_LABEL[quote.proposalStatus] ?? quote.pipelineStatus;
  }
  return PROPOSAL_LABEL[quote.proposalStatus] ?? PIPELINE_LABEL[quote.pipelineStatus] ?? quote.pipelineStatus;
}

function statusVariant(quote: QuoteListItem): "default" | "secondary" | "destructive" | "outline" {
  const status = quoteStatus(quote);
  if (status === "Won") return "default";
  if (status === "Quote Sent") return "secondary";
  if (status === "Lost") return "destructive";
  return "outline";
}

function matchesFilter(quote: QuoteListItem, filter: string) {
  if (filter === "awaiting") return awaitingResponse(quote);
  const status = quoteStatus(quote);
  if (filter === "all") return true;
  if (filter === "active") return ["Reviewing", "Survey Required", "Draft"].includes(status);
  if (filter === "sent") return status === "Quote Sent";
  if (filter === "won") return status === "Won";
  if (filter === "lost") return status === "Lost";
  return true;
}

export default function QuotesPage() {
  const [search, setSearch] = useState("");
  const searchParams = useSearch();
  const filter = new URLSearchParams(searchParams).get("filter") ?? "all";
  const setFilter = (value: string) => {
    const params = new URLSearchParams(searchParams);
    params.set("filter", value);
    window.history.pushState(null, "", `${window.location.pathname}?${params}`);
  };
  const { data: quotes = [], isLoading, isError, refetch } = useListQuotes({
    query: { queryKey: getListQuotesQueryKey() },
  });

  const filtered = quotes.filter((quote) => {
    const matchSearch =
      !search ||
      quote.customerName.toLowerCase().includes(search.toLowerCase()) ||
      (quote.projectType ?? "").toLowerCase().includes(search.toLowerCase()) ||
      (quote.location ?? "").toLowerCase().includes(search.toLowerCase());

    return matchSearch && matchesFilter(quote, filter);
  });

  const counts = {
    active: quotes.filter((quote) => ["Reviewing", "Survey Required", "Draft"].includes(quoteStatus(quote))).length,
    sent: quotes.filter((quote) => quoteStatus(quote) === "Quote Sent").length,
    won: quotes.filter((quote) => quoteStatus(quote) === "Won").length,
    lost: quotes.filter((quote) => quoteStatus(quote) === "Lost").length,
  };

  return (
    <div className="max-w-4xl mx-auto space-y-8 pb-16 animate-in fade-in-0 duration-500">
      <div className="border-b border-border pb-8 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-3xl font-black tracking-tight mb-2">Quotes</h1>
          <p className="text-muted-foreground font-medium">
            Create quotes manually or start from an enquiry. Open an enquiry to view or edit its quote.
          </p>
        </div>
        <div className="flex gap-2 shrink-0">
          <Link href="/quotes/new">
            <Button className="font-bold gap-1.5">
              <Plus className="w-4 h-4" />
              New Quote
            </Button>
          </Link>
          <Link href="/enquiries">
            <Button variant="outline" className="font-semibold gap-2">
              <ExternalLink className="w-4 h-4" />
              All Enquiries
            </Button>
          </Link>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          { label: "In Progress", count: counts.active },
          { label: "Quote Sent", count: counts.sent },
          { label: "Won", count: counts.won },
          { label: "Lost", count: counts.lost },
        ].map(({ label, count }) => (
          <Card key={label}>
            <CardContent className="p-4">
              <p className="text-2xl font-black">{isLoading || isError ? "—" : count}</p>
              <p className="text-xs text-muted-foreground font-semibold mt-0.5">{label}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground/50" />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search by customer or project…"
            className="pl-9 field-input"
          />
        </div>
        <div className="flex gap-1.5 flex-wrap">
          {FILTERS.map((item) => (
            <button
              key={item.value}
              onClick={() => setFilter(item.value)}
              className={cn(
                "px-4 py-2 rounded-full text-sm font-bold transition-all border",
                filter === item.value
                  ? "bg-foreground text-background border-foreground shadow-sm"
                  : "bg-card text-muted-foreground border-border hover:border-foreground/30 hover:text-foreground",
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {isError ? <div role="alert" className="p-6 rounded-xl border">Quotes could not be loaded. <Button variant="outline" onClick={() => refetch()}>Retry</Button></div> : isLoading ? (
        <div className="space-y-3">
          {[...Array(5)].map((_, index) => (
            <Skeleton key={index} className="h-24 w-full" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="text-center py-16 border border-dashed border-border rounded-xl bg-secondary/20">
          <FileText className="w-10 h-10 text-muted-foreground/40 mx-auto mb-3" />
          <p className="font-bold text-foreground">{search ? "No quotes found" : "No quotes yet"}</p>
          <p className="text-sm text-muted-foreground mt-1">
            {search
              ? "Try a different search term."
              : "Create a manual quote or move an enquiry into the quoting pipeline."}
          </p>
          {!search && (
            <Link href="/quotes/new">
              <Button variant="outline" size="sm" className="mt-4 font-semibold">
                <Plus className="w-3.5 h-3.5 mr-1.5" />
                New Quote
              </Button>
            </Link>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {filtered.map((quote) => (
            <QuoteRow key={quote.id} quote={quote} />
          ))}
        </div>
      )}
    </div>
  );
}

function QuoteRow({ quote }: { quote: QuoteListItem }) {
  const isManual = quote.enquiryId == null;
  const href = isManual ? `/quotes/manual/${quote.id}` : `/quotes/${quote.enquiryId}`;

  return (
    <Card className="transition-all hover:shadow-md">
      <CardContent className="p-5 flex items-center gap-4 min-w-0">
        <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
          <FileText className="w-5 h-5 text-primary" />
        </div>

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap mb-1">
            <span className="font-bold text-foreground truncate">{displayText(quote.customerName, "Unnamed customer")}</span>
            <Badge variant={statusVariant(quote)}>{quoteStatus(quote)}</Badge>
          </div>
          <div className="flex items-center gap-3 text-xs text-muted-foreground flex-wrap">
            {displayText(quote.projectType) && <span className="font-medium">{displayText(quote.projectType)}</span>}
            {displayText(quote.location) && <span>{displayText(quote.location)}</span>}
            {isManual && <span>Manual quote</span>}
            <span className="flex items-center gap-1">
              <Clock className="w-3 h-3" />
              {formatDate(quote.createdAt)}
            </span>
          </div>
        </div>

        <div className="shrink-0">
          <Link href={href}>
            <Button size="sm" className="font-bold gap-1.5">
              <FileText className="w-3.5 h-3.5" />
              {isManual ? "Edit Quote" : "View Quote"}
              <ChevronRight className="w-3 h-3" />
            </Button>
          </Link>
        </div>
      </CardContent>
    </Card>
  );
}
