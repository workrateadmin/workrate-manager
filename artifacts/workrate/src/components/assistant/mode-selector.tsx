import { useRef } from "react";
import { cn } from "@/lib/utils";
import { MODE_LABEL, CAPTURE_MODES, stepMode, swipeDirection, type CaptureMode } from "./capture-modes";

/** Camera-style swipeable selector: tap, swipe, or arrow keys. */
export function ModeSelector({ mode, onChange, disabled }: { mode: CaptureMode; onChange: (m: CaptureMode) => void; disabled?: boolean }) {
  const start = useRef<{ x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});

  const move = (delta: number) => {
    const next = stepMode(mode, delta);
    if (next !== mode) { onChange(next); refs.current[next]?.focus(); }
  };

  return (
    <div
      role="radiogroup"
      aria-label="Section"
      className="flex min-w-0 flex-1 touch-pan-y select-none items-center justify-between gap-0 overflow-x-auto min-[361px]:justify-center min-[361px]:gap-0.5"
      onPointerDown={(e) => { start.current = { x: e.clientX, y: e.clientY }; suppressClick.current = false; }}
      onPointerUp={(e) => {
        const s0 = start.current;
        start.current = null;
        if (!s0 || disabled) return;
        const dir = swipeDirection(e.clientX - s0.x, e.clientY - s0.y);
        if (dir !== 0) {
          // The browser fires a click after pointerup; swallow it so the swipe result sticks.
          suppressClick.current = true;
          window.setTimeout(() => { suppressClick.current = false; }, 400);
          move(dir);
        }
      }}
      onPointerCancel={() => { start.current = null; }}
      onClickCapture={(e) => {
        if (suppressClick.current) { suppressClick.current = false; e.preventDefault(); e.stopPropagation(); }
      }}
      data-testid="selector-capture-mode"
    >
      {CAPTURE_MODES.map((m) => {
        const active = m === mode;
        return (
          <button
            key={m}
            ref={(el) => { refs.current[m] = el; }}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            disabled={disabled}
            onClick={() => onChange(m)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight") { e.preventDefault(); move(1); }
              if (e.key === "ArrowLeft") { e.preventDefault(); move(-1); }
            }}
            className={cn(
              "min-h-11 shrink-0 rounded-full px-1 text-xs font-semibold tracking-tight min-[361px]:px-1.5 min-[361px]:tracking-normal transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:px-3",
              active ? "bg-primary/15 text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
            data-testid={`button-mode-${m}`}
          >
            {MODE_LABEL[m]}
          </button>
        );
      })}
    </div>
  );
}
