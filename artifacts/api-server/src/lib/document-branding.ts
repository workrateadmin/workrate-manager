/**
 * Issued documents retain their invoice-compatible company snapshot.
 * Manual quote metadata alone is not a company branding snapshot.
 */
export function resolveDocumentBranding<T extends object>(
  company: T,
  snapshot?: string | null,
): T {
  if (snapshot) {
    try {
      const parsed = JSON.parse(snapshot);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)
        && Object.keys(parsed).some((key) => key !== "manualQuoteDetails")) {
        return parsed as T;
      }
    } catch {
      // Invalid or metadata-only snapshots use the existing company settings.
    }
  }
  return company;
}
