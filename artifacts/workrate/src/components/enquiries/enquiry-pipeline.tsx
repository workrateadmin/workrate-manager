import { useUpdateEnquiry, useDeleteEnquiry } from "@workspace/api-client-react";
import { Card, CardContent } from "@/components/ui/card";
import { Link } from "wouter";
import { useState } from "react";
import { formatDate } from "@/lib/utils";
import { displayText } from "@/lib/display-text";
import { Skeleton } from "@/components/ui/skeleton";
import {
  MapPin,
  Hammer,
  PoundSterling,
  Phone,
  Mail,
  ImageIcon,
  ChevronRight,
  ArrowRight,
  Trash2,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";

// ── Status configuration ──────────────────────────────────────────────────────
const PIPELINE_COLUMNS = [
  { status: "new_enquiry",     label: "New Enquiry",     color: "bg-teal-500",   light: "bg-teal-50 border-teal-200",   text: "text-teal-700",   dot: "bg-teal-500" },
  { status: "reviewing",       label: "Reviewing",       color: "bg-amber-500",  light: "bg-amber-50 border-amber-200", text: "text-amber-700",  dot: "bg-amber-500" },
  { status: "survey_required", label: "Survey Required", color: "bg-orange-500", light: "bg-orange-50 border-orange-200", text: "text-orange-700", dot: "bg-orange-500" },
  { status: "quote_sent",      label: "Quote Sent",      color: "bg-violet-500", light: "bg-violet-50 border-violet-200", text: "text-violet-700", dot: "bg-violet-500" },
  { status: "won",             label: "Won",             color: "bg-emerald-500",light: "bg-emerald-50 border-emerald-200", text: "text-emerald-700", dot: "bg-emerald-500" },
  { status: "lost",            label: "Lost",            color: "bg-red-400",    light: "bg-red-50 border-red-200",     text: "text-red-700",    dot: "bg-red-400" },
] as const;

type PipelineStatus = typeof PIPELINE_COLUMNS[number]["status"];
// ── Pipeline / Kanban view ────────────────────────────────────────────────────
export function PipelineView({
  enquiries,
  isLoading,
}: {
  enquiries: any[] | undefined;
  isLoading: boolean;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const updateEnquiry = useUpdateEnquiry({
    mutation: {
      onSuccess: () => {
        toast({ title: "Lead moved" });
        queryClient.invalidateQueries({ queryKey: ["/api/enquiries"] });
      },
      onError: () => {
        toast({ title: "Failed to update status", variant: "destructive" });
      },
    },
  });

  const deleteEnquiry = useDeleteEnquiry({
    mutation: {
      onSuccess: () => {
        toast({ title: "Enquiry deleted" });
        queryClient.invalidateQueries({ queryKey: ["/api/enquiries"] });
      },
      onError: () => {
        toast({ title: "Failed to delete enquiry", variant: "destructive" });
      },
    },
  });

  const grouped = PIPELINE_COLUMNS.reduce(
    (acc, col) => {
      acc[col.status] = (enquiries ?? []).filter((e) => e.status === col.status);
      return acc;
    },
    {} as Record<PipelineStatus, any[]>
  );

  const totalActive = (enquiries ?? []).filter(
    (e) => e.status !== "lost" && e.status !== "won"
  ).length;

  return (
    <div>
      {/* Pipeline stats strip */}
      <div className="flex items-center gap-6 mb-4 px-1">
        <p className="text-sm font-semibold text-muted-foreground">
          <span className="text-foreground font-bold">{totalActive}</span> active{" "}
          {totalActive === 1 ? "lead" : "leads"} in pipeline
        </p>
        <div className="flex gap-1.5">
          {PIPELINE_COLUMNS.filter((c) => c.status !== "lost").map((col) => {
            const count = grouped[col.status]?.length ?? 0;
            return count > 0 ? (
              <span
                key={col.status}
                className={`text-xs font-bold px-2 py-0.5 rounded-full border ${col.light} ${col.text}`}
              >
                {count} {col.label}
              </span>
            ) : null;
          })}
        </div>
      </div>

      {/* Kanban board */}
      <div className="overflow-x-auto pb-6 -mx-4 px-4 sm:-mx-6 sm:px-6 md:-mx-8 md:px-8">
        <div className="flex gap-3 min-w-max">
          {PIPELINE_COLUMNS.map((col) => {
            const cards = grouped[col.status] ?? [];
            return (
              <div key={col.status} className="w-[280px] shrink-0 flex flex-col">
                {/* Column header */}
                <div className={`flex items-center justify-between px-3 py-2.5 rounded-t-xl border-b-2 mb-0 ${col.light} border-current`}>
                  <div className="flex items-center gap-2">
                    <div className={`w-2.5 h-2.5 rounded-full ${col.dot}`} />
                    <span className={`text-xs font-bold uppercase tracking-widest ${col.text}`}>
                      {col.label}
                    </span>
                  </div>
                  <span className={`text-xs font-black px-2 py-0.5 rounded-full ${col.light} ${col.text} border ${col.light}`}>
                    {cards.length}
                  </span>
                </div>

                {/* Cards */}
                <div className="flex flex-col gap-2 pt-2 min-h-[120px]">
                  {isLoading ? (
                    <>
                      <Skeleton className="h-32 rounded-xl" />
                      <Skeleton className="h-24 rounded-xl" />
                    </>
                  ) : cards.length === 0 ? (
                    <div className="flex-1 border-2 border-dashed border-border/40 rounded-xl flex items-center justify-center py-8">
                      <p className="text-xs font-semibold text-muted-foreground/60">No leads</p>
                    </div>
                  ) : (
                    cards.map((enq) => (
                      <PipelineCard
                        key={enq.id}
                        enquiry={enq}
                        columns={PIPELINE_COLUMNS}
                        onMove={(toStatus) =>
                          updateEnquiry.mutate({ id: enq.id, data: { status: toStatus } })
                        }
                        isPending={updateEnquiry.isPending}
                        onDelete={() => deleteEnquiry.mutate({ id: enq.id })}
                        isDeleting={deleteEnquiry.isPending}
                      />
                    ))
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ── Pipeline card ─────────────────────────────────────────────────────────────
function PipelineCard({
  enquiry: enq,
  columns,
  onMove,
  isPending,
  onDelete,
  isDeleting,
}: {
  enquiry: any;
  columns: typeof PIPELINE_COLUMNS;
  onMove: (status: string) => void;
  isPending: boolean;
  onDelete?: () => void;
  isDeleting?: boolean;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const photoCount = enq.attachmentCount ?? 0;

  const col = columns.find((c) => c.status === enq.status);
  const nextColumns = columns.filter((c) => c.status !== enq.status);

  return (
    <div className="relative group">
      <Link href={`/enquiries/${enq.id}`}>
        <Card className="border-border/60 shadow-sm hover:shadow-md transition-all cursor-pointer bg-card rounded-xl overflow-hidden group-hover:border-primary/30">
          {/* Status stripe */}
          <div className={`h-1 w-full ${col?.color ?? "bg-gray-300"}`} />
          <CardContent className="p-4 space-y-3">
            {/* Channel / TEST badges */}
            {((enq as any).channel === "whatsapp" || enq.isTest) && (
              <div className="flex items-center gap-1.5 mb-1">
                {(enq as any).channel === "whatsapp" && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[9px] font-black tracking-widest uppercase rounded bg-[#25D366]/10 text-[#128C7E] border border-[#25D366]/25">
                    <svg viewBox="0 0 24 24" className="w-2.5 h-2.5 fill-current shrink-0">
                      <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/>
                    </svg>
                    WhatsApp
                  </span>
                )}
                {enq.isTest && (
                  <span className="inline-flex w-fit items-center px-1.5 py-0.5 text-[9px] font-black tracking-widest uppercase rounded bg-orange-100 text-orange-700 border border-orange-200">
                    TEST
                  </span>
                )}
              </div>
            )}

            {/* Name + date */}
            <div className="flex items-start justify-between gap-2">
              <h3 className="font-bold text-sm leading-tight text-foreground line-clamp-1">
                {displayText(enq.customerName, "Unnamed customer")}
              </h3>
              <span className="text-[10px] text-muted-foreground font-semibold whitespace-nowrap shrink-0 pt-0.5">
                {formatDate(enq.createdAt)}
              </span>
            </div>

            {/* Project type */}
            {displayText(enq.projectType) && (
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground font-semibold">
                <Hammer className="w-3 h-3 shrink-0" />
                <span className="truncate">{displayText(enq.projectType)}</span>
              </div>
            )}

            {/* Location */}
            {displayText(enq.location) && (
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground font-medium">
                <MapPin className="w-3 h-3 shrink-0" />
                <span className="truncate">{displayText(enq.location)}</span>
              </div>
            )}

            {/* Budget + photos */}
            <div className="flex items-center justify-between pt-1 border-t border-border/40">
              {enq.budget ? (
                <div className="flex items-center gap-1 text-xs font-bold text-foreground">
                  <PoundSterling className="w-3 h-3" />
                  {enq.budget}
                </div>
              ) : (
                <span className="text-[10px] text-muted-foreground/60 font-medium">No budget</span>
              )}
              <div className="flex items-center gap-2">
                {photoCount > 0 && (
                  <span className="flex items-center gap-0.5 text-[10px] text-muted-foreground font-semibold">
                    <ImageIcon className="w-3 h-3" />
                    {photoCount}
                  </span>
                )}
                <ChevronRight className="w-3.5 h-3.5 text-muted-foreground/40 group-hover:text-primary transition-colors" />
              </div>
            </div>

            {/* Contact mini-row */}
            {(enq.customerEmail || enq.customerPhone) && (
              <div className="flex items-center gap-3 pt-1 border-t border-border/40">
                {enq.customerEmail && (
                  <span className="flex items-center gap-1 text-[10px] text-muted-foreground font-medium truncate">
                    <Mail className="w-2.5 h-2.5 shrink-0" />
                    <span className="truncate">{enq.customerEmail}</span>
                  </span>
                )}
                {enq.customerPhone && (
                  <span className="flex items-center gap-1 text-[10px] text-muted-foreground font-medium shrink-0">
                    <Phone className="w-2.5 h-2.5" />
                    {enq.customerPhone}
                  </span>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      </Link>

      {/* Quick-move button */}
      <div className="absolute top-2.5 right-2.5 z-10">
        <div className="relative">
          <button
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setMenuOpen((v) => !v);
            }}
            disabled={isPending}
            className="opacity-0 group-hover:opacity-100 transition-opacity bg-background border border-border/60 rounded-md px-1.5 py-0.5 text-[10px] font-bold text-muted-foreground hover:text-foreground hover:border-primary/40 shadow-sm"
            title="Move to stage"
          >
            Move
          </button>

          {menuOpen && (
            <>
              <div className="fixed inset-0 z-20" onClick={() => { setMenuOpen(false); setConfirmDelete(false); }} />
              <div className="absolute top-full right-0 mt-1 z-30 bg-card border border-border/60 rounded-xl shadow-xl py-1 w-48 overflow-hidden animate-in fade-in-0 zoom-in-95 duration-150">
                <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest px-3 py-2 border-b border-border/40">
                  Move to
                </p>
                {nextColumns.map((c) => (
                  <button
                    key={c.status}
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onMove(c.status);
                      setMenuOpen(false);
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 text-sm font-semibold hover:bg-secondary transition-colors text-left"
                  >
                    <div className={`w-2 h-2 rounded-full ${c.dot} shrink-0`} />
                    {c.label}
                    <ArrowRight className="w-3 h-3 ml-auto text-muted-foreground/50" />
                  </button>
                ))}
                {onDelete && (
                  <>
                    <div className="border-t border-border/40 my-1" />
                    {confirmDelete ? (
                      <div className="px-3 py-2">
                        <p className="text-xs font-bold text-destructive mb-2">Delete this lead?</p>
                        <div className="flex gap-2">
                          <button
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              onDelete();
                              setMenuOpen(false);
                              setConfirmDelete(false);
                            }}
                            disabled={isDeleting}
                            className="flex-1 bg-destructive text-destructive-foreground text-xs font-bold py-1 rounded-md hover:bg-destructive/90 transition-colors"
                          >
                            Delete
                          </button>
                          <button
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              setConfirmDelete(false);
                            }}
                            className="flex-1 bg-secondary text-xs font-bold py-1 rounded-md hover:bg-secondary/80 transition-colors"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setConfirmDelete(true);
                        }}
                        className="w-full flex items-center gap-2.5 px-3 py-2 text-sm font-semibold text-destructive hover:bg-destructive/10 transition-colors text-left"
                      >
                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                        Delete
                      </button>
                    )}
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
