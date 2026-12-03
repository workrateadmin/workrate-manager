import type { quotesTable } from "@workspace/db";

type StoredQuote = typeof quotesTable.$inferSelect;
export type ManualQuoteDetails = {
  customerName: string | null;
  customerPhone: string | null;
  projectType: string | null;
  location: string | null;
  termsAndConditions: string | null;
};

function snapshotObject(snapshot: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(snapshot ?? "null");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * Manual-only details live inside the existing JSON branding snapshot, not in
 * columns absent from the production quotes table. Keep customer_details as
 * readable text for the existing PDF, email and public-proposal consumers.
 */
export function readManualQuoteDetails(quote: Pick<StoredQuote, "brandingSnapshot" | "customerDetails">): ManualQuoteDetails {
  const stored = snapshotObject(quote.brandingSnapshot).manualQuoteDetails;
  const details = stored && typeof stored === "object" ? stored as Record<string, unknown> : {};
  const text = (key: string) => typeof details[key] === "string" ? details[key] as string : null;
  return {
    customerName: text("customerName") ?? quote.customerDetails?.split("\n")[0] ?? null,
    customerPhone: text("customerPhone"),
    projectType: text("projectType"),
    location: text("location"),
    termsAndConditions: text("termsAndConditions"),
  };
}

export function storeManualQuoteDetails(snapshot: string | null, details: ManualQuoteDetails): string {
  const value = snapshotObject(snapshot);
  const previous = value.manualQuoteDetails;
  return JSON.stringify({ ...value, manualQuoteDetails: {
    ...(previous && typeof previous === "object" && !Array.isArray(previous) ? previous : {}),
    ...details,
  } });
}

export function hydrateManualQuote<T extends Pick<StoredQuote, "brandingSnapshot" | "customerDetails">>(quote: T): T & ManualQuoteDetails {
  return { ...quote, ...readManualQuoteDetails(quote) };
}

export function hasBrandingSnapshot(snapshot: string | null): boolean {
  return Object.keys(snapshotObject(snapshot)).some((key) => key !== "manualQuoteDetails");
}
