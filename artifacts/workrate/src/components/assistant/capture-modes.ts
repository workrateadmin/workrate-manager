/** UI-only section selector state. It does not change what is sent to WorkRate. */
export type CaptureMode = "quotes" | "enquiries" | "invoices";
export const CAPTURE_MODES: CaptureMode[] = ["quotes", "enquiries", "invoices"];

export const MODE_LABEL: Record<CaptureMode, string> = { quotes: "Quotes", enquiries: "Enquiries", invoices: "Invoices" };
export const MODE_PLACEHOLDER: Record<CaptureMode, string> = {
  quotes: "For example: James Clark, Watford. Pair of garage gates, 2.6m wide x 1.8m high.",
  enquiries: "For example: New enquiry from Sarah Lee, St Albans. Wants a side gate quoted next week.",
  invoices: "For example: Job finished at 12 High Street. Fitted gates, ready to invoice.",
};

/** Swipe / arrow step between modes, clamped at the ends. */
export function stepMode(mode: CaptureMode, delta: number): CaptureMode {
  const i = CAPTURE_MODES.indexOf(mode) + delta;
  return CAPTURE_MODES[Math.max(0, Math.min(CAPTURE_MODES.length - 1, i))];
}

/** Horizontal swipe only: ignores short moves and mostly-vertical scrolls. */
export function swipeDirection(dx: number, dy: number): -1 | 0 | 1 {
  if (Math.abs(dx) < 32 || Math.abs(dx) < Math.abs(dy) * 1.5) return 0;
  return dx < 0 ? 1 : -1;
}
