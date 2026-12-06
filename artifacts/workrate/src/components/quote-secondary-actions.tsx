import React, { useEffect, useState, type ReactNode } from "react";
import { MoreHorizontal } from "lucide-react";

/** One mobile overflow, normal inline actions on desktop; no duplicated controls. */
export function QuoteSecondaryActions({ children }: { children: ReactNode }) {
  const [desktop, setDesktop] = useState(() => typeof window !== "undefined" && window.matchMedia("(min-width: 640px)").matches);
  useEffect(() => {
    const media = window.matchMedia("(min-width: 640px)");
    const update = () => setDesktop(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return <details open={desktop || undefined} className="group w-full min-w-0 sm:w-auto sm:flex-1" data-testid="quote-secondary-actions">
    <summary className="flex min-h-11 cursor-pointer list-none items-center justify-center gap-2 rounded-md border border-border px-3 text-sm font-medium sm:hidden">
      <MoreHorizontal className="size-4" />More actions
    </summary>
    <div className="hidden min-w-0 flex-col gap-2 pt-2 group-open:flex sm:flex sm:flex-row sm:flex-wrap sm:items-center sm:pt-0 [&_button]:min-h-11 [&_a]:min-h-11">
      {children}
    </div>
  </details>;
}
