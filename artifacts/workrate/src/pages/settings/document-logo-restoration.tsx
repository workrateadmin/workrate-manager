import * as React from "react";
import { useMemo, useState } from "react";
import {
  getListInvoicesQueryKey,
  getListQuotesQueryKey,
  useListInvoices,
  useListQuotes,
  usePreviewDocumentLogoRestoration,
  useRestoreDocumentLogoBatch,
  type DocumentLogoRestorationPreview,
} from "@workspace/api-client-react";
import { Button } from "@workspace/memphis-bold/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@workspace/memphis-bold/components/ui/card";
import { Checkbox } from "@workspace/memphis-bold/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@workspace/memphis-bold/components/ui/dialog";
import { Input } from "@workspace/memphis-bold/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@workspace/memphis-bold/components/ui/table";
import { useToast } from "@workspace/memphis-bold/hooks/use-toast";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Search } from "lucide-react";
import { SettingsBreadcrumb } from "@/components/settings-breadcrumb";

const MAX_SELECTION = 500;

type RestorationRow = {
  id: number;
  documentType: "quote" | "invoice";
  reference: string;
  customerName: string;
  status: string;
  createdAt: string;
};

function firstCustomerLine(value?: string | null): string {
  return value?.split(/\r?\n/, 1)[0]?.trim() || "Customer";
}

function formatDate(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? "Date unavailable"
    : parsed.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

export default function DocumentLogoRestorationPage() {
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [search, setSearch] = useState("");
  const [preview, setPreview] = useState<DocumentLogoRestorationPreview | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const quotes = useListQuotes();
  const invoices = useListInvoices();
  const createPreview = usePreviewDocumentLogoRestoration({
    mutation: {
      onError: () => toast({
        title: "Could not prepare the preview",
        description: "Check that your company logo is saved, then try again.",
        variant: "destructive",
      }),
    },
  });
  const restoreBatch = useRestoreDocumentLogoBatch({
    mutation: {
      onSuccess: async (result) => {
        setPreviewOpen(false);
        setPreview(null);
        setSelectedIds(new Set());
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: getListQuotesQueryKey() }),
          queryClient.invalidateQueries({ queryKey: getListInvoicesQueryKey() }),
          queryClient.invalidateQueries({
            predicate: ({ queryKey }) => {
              const key = queryKey[0];
              return typeof key === "string"
                && (/^\/api\/quotes(?:\/|$)/.test(key)
                  || /^\/api\/invoices(?:\/|$)/.test(key)
                  || /^\/api\/enquiries\/\d+\/quote(?:\/|$)/.test(key));
            },
          }),
        ]);
        toast({
          title: "Saved document PDFs will use your logo",
          description: `${result.restoredCount} updated; ${result.unchangedCount} already used this logo. Earlier sent or downloaded copies stay unchanged.`,
        });
      },
      onError: () => toast({
        title: "Restoration was not applied",
        description: "The documents or saved logo changed after preview. Review the selection again.",
        variant: "destructive",
      }),
    },
  });

  const rows = useMemo<RestorationRow[]>(() => {
    const quoteRows = (quotes.data ?? []).map((quote) => ({
      id: quote.id,
      documentType: "quote" as const,
      reference: quote.enquiryId == null ? `QUOTE-${quote.id}` : `ENQ-${quote.enquiryId}`,
      customerName: quote.customerName || "Customer",
      status: quote.proposalStatus || quote.status,
      createdAt: quote.createdAt,
    }));
    const invoiceRows = (invoices.data ?? []).map((invoice) => ({
      id: invoice.id,
      documentType: "invoice" as const,
      reference: invoice.invoiceNumber?.trim() || `INV-${invoice.id}`,
      customerName: firstCustomerLine(invoice.customerDetails),
      status: invoice.status,
      createdAt: invoice.createdAt,
    }));
    return [...quoteRows, ...invoiceRows]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }, [quotes.data, invoices.data]);

  const normalizedSearch = search.trim().toLowerCase();
  const visibleRows = rows.filter((row) =>
    `${row.reference} ${row.customerName} ${row.documentType} ${row.status}`
      .toLowerCase()
      .includes(normalizedSearch));
  const allVisibleSelected = visibleRows.length > 0
    && visibleRows.every((row) => selectedIds.has(row.id));
  const isLoading = quotes.isLoading || invoices.isLoading;
  const hasError = quotes.isError || invoices.isError;
  const selectionOverLimit = selectedIds.size > MAX_SELECTION;

  function toggleOne(id: number, checked: boolean) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function toggleVisible(checked: boolean) {
    setSelectedIds((current) => {
      const next = new Set(current);
      visibleRows.forEach((row) => checked ? next.add(row.id) : next.delete(row.id));
      return next;
    });
  }

  async function reviewSelection() {
    if (selectedIds.size < 1 || selectionOverLimit) return;
    const result = await createPreview.mutateAsync({
      data: { documentIds: [...selectedIds].sort((a, b) => a - b) },
    });
    setPreview(result);
    setPreviewOpen(true);
  }

  return (
    <div className="space-y-6">
      <SettingsBreadcrumb items={[
        { label: "Settings", href: "/settings" },
        { label: "Business", href: "/settings/business" },
        { label: "Restore document logos" },
      ]} />
      <div>
        <h1 className="text-2xl font-bold">Restore company logo on saved documents</h1>
        <p className="mt-2 max-w-3xl text-sm text-muted-foreground">
          Select saved quotations and invoices, review each affected customer and record, then confirm once.
          This changes future PDFs and the logo on active customer proposal pages; sent or downloaded copies remain unchanged.
        </p>
      </div>

      <Card>
        <CardHeader className="gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>Saved quotations and invoices</CardTitle>
            <p className="mt-1 text-sm text-muted-foreground">
              {rows.length} documents available. Select up to {MAX_SELECTION} per restoration.
            </p>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                className="pl-9"
                placeholder="Search customer or record"
                aria-label="Search saved documents"
              />
            </div>
            <Button
              onClick={reviewSelection}
              disabled={selectedIds.size === 0 || selectionOverLimit || createPreview.isPending}
            >
              {createPreview.isPending ? "Preparing preview…" : `Review ${selectedIds.size} selected`}
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {selectionOverLimit && (
            <p className="mb-3 text-sm text-destructive" role="alert">
              Select no more than {MAX_SELECTION} documents at a time.
            </p>
          )}
          {hasError && (
            <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm" role="alert">
              <AlertCircle className="h-4 w-4 shrink-0 text-destructive" />
              Could not load saved documents. Refresh this page and try again.
            </div>
          )}
          {isLoading ? (
            <p className="py-8 text-center text-sm text-muted-foreground">Loading saved documents…</p>
          ) : !hasError && rows.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">No saved quotations or invoices were found.</p>
          ) : !hasError ? (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-12">
                      <Checkbox
                        checked={allVisibleSelected}
                        onCheckedChange={(checked) => toggleVisible(checked === true)}
                        aria-label="Select all visible documents"
                      />
                    </TableHead>
                    <TableHead>Record</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Date</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleRows.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell>
                        <Checkbox
                          checked={selectedIds.has(row.id)}
                          onCheckedChange={(checked) => toggleOne(row.id, checked === true)}
                          aria-label={`Select ${row.documentType} ${row.reference} for ${row.customerName}`}
                        />
                      </TableCell>
                      <TableCell>
                        <span className="font-medium">{row.reference}</span>
                        <span className="ml-2 text-xs text-muted-foreground">
                          {row.documentType === "quote" ? "Quotation" : "Invoice"}
                        </span>
                      </TableCell>
                      <TableCell>{row.customerName}</TableCell>
                      <TableCell className="capitalize">{row.status.replaceAll("_", " ")}</TableCell>
                      <TableCell>{formatDate(row.createdAt)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {visibleRows.length === 0 && (
                <p className="py-8 text-center text-sm text-muted-foreground">No documents match this search.</p>
              )}
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Dialog
        open={previewOpen}
        onOpenChange={(open) => {
          if (!restoreBatch.isPending) setPreviewOpen(open);
        }}
      >
        <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Confirm logo restoration</DialogTitle>
            <DialogDescription>
              Review the exact saved documents below. The logo will change on future PDFs and any active customer proposal page; earlier sent or downloaded copies will not change.
            </DialogDescription>
          </DialogHeader>
          {preview && (
            <>
              <div className="flex items-center gap-4 rounded-xl border border-border bg-card p-4">
                <img
                  src={preview.logoUrl}
                  alt={`${preview.companyName} logo`}
                  className="h-14 w-24 rounded border border-border bg-background object-contain p-1"
                />
                <div>
                  <p className="font-semibold">{preview.companyName}</p>
                  <p className="text-sm text-muted-foreground">Verified saved company logo</p>
                </div>
              </div>
              <div className="max-h-80 overflow-auto rounded-lg border border-border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Record</TableHead>
                      <TableHead>Customer</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Logo action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {preview.documents.map((document) => (
                      <TableRow key={document.id}>
                        <TableCell>
                          <span className="font-medium">{document.reference}</span>
                          <span className="ml-2 text-xs text-muted-foreground">
                            {document.documentType === "quote" ? "Quotation" : "Invoice"}
                          </span>
                        </TableCell>
                        <TableCell>{document.customerName}</TableCell>
                        <TableCell className="capitalize">{document.status.replaceAll("_", " ")}</TableCell>
                        <TableCell>{document.alreadyRestored ? "Already current" : "Restore logo"}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              <p className="text-sm text-muted-foreground">
                This records an auditable logo restoration. It does not change numbers, dates, amounts, VAT,
                terms, acceptance status, saved branding snapshots or the previously issued PDF copies.
              </p>
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => setPreviewOpen(false)}
                  disabled={restoreBatch.isPending}
                >
                  Cancel
                </Button>
                <Button
                  onClick={() => restoreBatch.mutate({
                    data: { previewId: preview.previewId, confirmed: true },
                  })}
                  disabled={restoreBatch.isPending}
                >
                  {restoreBatch.isPending ? "Restoring…" : "Confirm restoration"}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
