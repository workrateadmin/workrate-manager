const fieldNames: Record<string, string> = {
  customerName: "Customer name",
  lineItems: "Line items",
  unitPrice: "Unit price",
  vatRate: "VAT rate",
  depositPercent: "Deposit percentage",
  depositFixed: "Deposit amount",
};

/** Show validation failures as validation failures, not as the explanation for every HTTP error. */
export function manualQuoteErrorDescription(error: unknown): string {
  const failure = error as {
    status?: number;
    data?: { error?: unknown; requestId?: unknown };
    headers?: Headers;
  } | null;
  const requestId = failure?.data?.requestId ?? failure?.headers?.get?.("x-request-id");
  const reference = typeof requestId === "string" && /^[\w-]{1,100}$/.test(requestId)
    ? ` Reference: ${requestId}.`
    : "";
  if (failure?.status === 400 || failure?.status === 422) {
    const message = failure.data?.error;
    if (typeof message === "string") {
      // Zod errors arrive as a JSON-encoded issue list. Keep only field paths and
      // messages, never input values or the complete serialized exception.
      try {
        const issues: unknown = JSON.parse(message);
        if (Array.isArray(issues)) {
          const details = issues.slice(0, 3).map((issue) => {
            if (!Array.isArray(issue?.path) || typeof issue?.message !== "string") return "";
            const field = issue.path.map((part: unknown) =>
              typeof part === "number" ? `item ${part + 1}` :
                fieldNames[String(part)] ?? String(part),
            ).join(" / ");
            return `${field || "Quote"}: ${issue.message}`;
          }).filter(Boolean).join("; ");
          if (details) return details + reference;
        }
      } catch {
        if (message.length <= 500 && !/[<>]/.test(message)) return message + reference;
      }
    }
    return "The quote contains invalid details. Check the customer, line items, VAT and deposit amounts." + reference;
  }
  if (failure?.status === 401 || failure?.status === 403) {
    return "Your session may have expired or access was denied. Sign in again before saving." + reference;
  }
  if (failure?.status === 429) return "Too many requests. Wait a moment before trying again." + reference;
  // A failed response can follow a successful insert. Do not encourage duplicate saves.
  return "The server could not confirm that the quote was saved. Check the Quotes list before trying again." + reference;
}
