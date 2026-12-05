import { cn } from "@/lib/utils";

export const JOB_STATUSES = [
  "Survey Required",
  "Survey Booked",
  "Installation Scheduled",
  "In Progress",
  "Completed",
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

const STATUS_STYLES: Record<string, { bg: string; text: string; border: string }> = {
  "Survey Required":        { bg: "bg-amber-50",   text: "text-amber-700",   border: "border-amber-200" },
  "Survey Booked":          { bg: "bg-teal-50",    text: "text-teal-700",    border: "border-teal-200" },
  "Installation Scheduled": { bg: "bg-cyan-50",    text: "text-cyan-700",    border: "border-cyan-200" },
  "In Progress":            { bg: "bg-indigo-50",  text: "text-indigo-700",  border: "border-indigo-200" },
  "Completed":              { bg: "bg-green-50",   text: "text-green-700",   border: "border-green-200" },
};

export function JobStatusBadge({ status }: { status: string }) {
  const s = STATUS_STYLES[status] ?? { bg: "bg-gray-50", text: "text-gray-600", border: "border-gray-200" };
  return (
    <span className={cn("px-2.5 py-1 rounded-md text-[11px] font-bold uppercase tracking-widest border shadow-sm whitespace-nowrap", s.bg, s.text, s.border)}>
      <span className="sr-only">Job status: </span>{status}
    </span>
  );
}
