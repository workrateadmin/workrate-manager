import { useListQuotes, getListQuotesQueryKey } from "@workspace/api-client-react";
import type { QuoteListItem } from "@workspace/api-client-react";
import { Link } from "wouter";
import { useMemo, useState } from "react";
import { ArrowUpRight, FileText, Plus, Search } from "lucide-react";
import { Badge } from "@workspace/memphis-bold/components/ui/badge";
import { Button } from "@workspace/memphis-bold/components/ui/button";
import { Card, CardContent } from "@workspace/memphis-bold/components/ui/card";
import { Input } from "@workspace/memphis-bold/components/ui/input";
import { Skeleton } from "@workspace/memphis-bold/components/ui/skeleton";
import { formatCurrency, formatDate } from "@/lib/utils";

const FILTERS = [
  { value: "all", label: "All quotes" },
  { value: "draft", label: "Draft" },
  { value: "sent", label: "Sent" },
  { value: "accepted", label: "Accepted" },
  { value: "closed", label: "Closed" },
];

const PIPELINE_LABEL: Record<string, string> = {
  reviewing: "Reviewing",
  survey_required: "Survey required",
  quote_sent: "Quote sent",
  won: "Won",
  lost: "Lost",
};

function proposalLabel(status: string) {
  return ({
    draft: "Draft",
    sent: "Sent",
    viewed: "Viewed",
    accepted: "Accepted",
    declined: "Declined",
    deposit_awaiting_payment: "Deposit due",
    deposit_paid: "Deposit paid",
  } as Record<string, string>)[status] ?? status.replace(/_/g, " ");
}

function matchesFilter(quote: QuoteListItem, filter: string) {
  if (filter === "all") return true;
  if (filter === "closed") return quote.pipelineStatus === "won" || quote.pipelineStatus === "lost";
  if (filter === "accepted") return quote.proposalStatus === "accepted" || quote.proposalStatus === "deposit_paid" || quote.pipelineStatus === "won";
  if (filter === "sent") return quote.proposalStatus === "sent" || quote.proposalStatus === "viewed" || quote.pipelineStatus === "quote_sent";
  return quote.proposalStatus === "draft" || quote.status === "draft";
}

export default function QuotesPage() {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const { data, isLoading, isError, refetch } = useListQuotes({
    query: { queryKey: getListQuotesQueryKey() },
  });
  const quotes = data ?? [];
  const visibleQuotes = useMemo(() => quotes.filter((quote) => {
    const needle = search.trim().toLowerCase();
    const searchMatches = !needle || [
      quote.customerName,
      quote.customerEmail,
      quote.customerPhone,
      quote.projectType,
      quote.location,
      quote.projectDescription,
    ].some((value) => (value ?? "").toLowerCase().includes(needle));
    return searchMatches && matchesFilter(quote, filter);
  }), [quotes, search, filter]);

  const counts = {
    all: quotes.length,
    draft: quotes.filter((quote) => quote.proposalStatus === "draft" || quote.status === "draft").length,
    sent: quotes.filter((quote) => quote.proposalStatus === "sent" || quote.proposalStatus === "viewed" || quote.pipelineStatus === "quote_sent").length,
    accepted: quotes.filter((quote) => ["accepted", "deposit_paid"].includes(quote.proposalStatus) || quote.pipelineStatus === "won").length,
  };

  return (
    <main className="mx-auto max-w-6xl space-y-6 pb-16">
      <header className="flex flex-col gap-4 border-b border-border pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="mb-2 text-sm font-semibold text-muted-foreground">Sales pipeline</p>
          <h1 className="text-3xl font-bold">Quotes</h1>
          <p className="mt-2 max-w-2xl text-muted-foreground">Create quotes manually or start from an enquiry, then track delivery, acceptance and conversion to a job.</p>
        </div>
        <Button asChild><Link href="/quotes/new"><Plus className="mr-2 size-4" />New Quote</Link></Button>
      </header>

      <section className="grid grid-cols-2 gap-3 sm:grid-cols-4" aria-label="Quote totals">
        {[
          { label: "All quotes", value: counts.all },
          { label: "Drafts", value: counts.draft },
          { label: "Sent or viewed", value: counts.sent },
          { label: "Accepted", value: counts.accepted },
        ].map((stat) => (
          <Card key={stat.label}>
            <CardContent className="p-4">
              <p className="text-2xl font-bold" data-testid={`count-${stat.label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`}>{isLoading ? "—" : stat.value}</p>
              <p className="text-sm text-muted-foreground">{stat.label}</p>
            </CardContent>
          </Card>
        ))}
      </section>

      <div className="flex flex-col gap-3 sm:flex-row">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input data-testid="input-search-quotes" className="pl-9" type="search" placeholder="Search customer, project or location" value={search} onChange={(event) => setSearch(event.target.value)} />
        </div>
        <div className="flex flex-wrap gap-2" aria-label="Filter quotes">
          {FILTERS.map((item) => (
            <Button
              key={item.value}
              type="button"
              variant={filter === item.value ? "secondary" : "outline"}
              size="sm"
              aria-pressed={filter === item.value}
              data-testid={`filter-quotes-${item.value}`}
              onClick={() => setFilter(item.value)}
            >
              {item.label}
            </Button>
          ))}
        </div>
      </div>

      {isLoading ? (
        <div className="space-y-3" aria-label="Loading quotes">
          {[0, 1, 2].map((item) => <Skeleton key={item} className="h-28 w-full" />)}
        </div>
      ) : isError ? (
        <Card>
          <CardContent className="space-y-3 p-8 text-center">
            <h2 className="text-lg font-semibold">Quotes could not be loaded</h2>
            <p className="text-muted-foreground">Check your connection and try again.</p>
            <Button variant="outline" onClick={() => refetch()}>Retry</Button>
          </CardContent>
        </Card>
      ) : visibleQuotes.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 p-10 text-center">
            <FileText className="size-8 text-muted-foreground" />
            <h2 className="text-lg font-semibold">{search || filter !== "all" ? "No matching quotes" : "No quotes yet"}</h2>
            <p className="max-w-md text-sm text-muted-foreground">
              {search || filter !== "all"
                ? "Try a different search or filter. Enquiry quotes and manual quotes appear together here."
                : "Create a manual quote or progress an enquiry to the quoting stage. Both workflows are tracked here."}
            </p>
            {!search && filter === "all" && <Button asChild><Link href="/quotes/new"><Plus className="mr-2 size-4" />Create manual quote</Link></Button>}
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {visibleQuotes.map((quote) => {
            const isEnquiry = quote.enquiryId !== null;
            const href = isEnquiry ? `/enquiries/${quote.enquiryId}` : `/quotes/manual/${quote.id}`;
            const source = isEnquiry ? "Enquiry quote" : "Manual quote";
            return (
              <Card key={`${source}-${quote.id}`} className="transition-shadow hover:shadow-md">
                <CardContent className="flex flex-col gap-4 p-4 sm:flex-row sm:items-center sm:p-5">
                  <div className="flex size-10 shrink-0 items-center justify-center border border-border bg-secondary">
                    <FileText className="size-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="truncate font-semibold" data-testid={`text-customer-${quote.id}`}>{quote.customerName}</h2>
                      <Badge variant={quote.proposalStatus === "accepted" || quote.proposalStatus === "deposit_paid" ? "default" : quote.proposalStatus === "declined" || quote.pipelineStatus === "lost" ? "destructive" : "secondary"}>
                        {proposalLabel(quote.proposalStatus)}
                      </Badge>
                      <Badge variant="outline">{source}</Badge>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-sm text-muted-foreground">
                      {quote.projectType && <span>{quote.projectType}</span>}
                      {quote.location && <span>{quote.location}</span>}
                      {quote.enquiryId !== null && <span>{PIPELINE_LABEL[quote.pipelineStatus] ?? quote.pipelineStatus}</span>}
                      <span>Updated {formatDate(quote.updatedAt)}</span>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-4 sm:justify-end">
                    <div className="text-right">
                      <p className="font-bold" data-testid={`text-total-${quote.id}`}>{formatCurrency(Number(quote.totalWithVat) || 0)}</p>
                      <p className="text-xs text-muted-foreground">Including VAT</p>
                    </div>
                    <Button asChild variant="outline" size="sm">
                      <Link href={href} data-testid={`link-open-quote-${quote.id}`}>
                        {isEnquiry ? "Open enquiry quote" : "Edit quote"}<ArrowUpRight className="ml-2 size-4" />
                      </Link>
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </main>
  );
}
