import { useListInvoices, useListJobs, getListInvoicesQueryKey, getListJobsQueryKey } from "@workspace/api-client-react";
import { quotePaymentAuthority, type LinkedQuote, paymentState } from "@/lib/linked-records";

export function useQuotePaymentAuthority(quote?: LinkedQuote | null) {
  const jobs = useListJobs({ query: { queryKey: getListJobsQueryKey(), enabled: !!quote } });
  const invoices = useListInvoices({ query: { queryKey: getListInvoicesQueryKey(), enabled: !!quote } });
  const authority = quotePaymentAuthority(quote ?? { id: 0, enquiryId: null }, jobs.data ?? [], invoices.data ?? []);
  const ready = jobs.isSuccess && invoices.isSuccess;
  return {
    ...authority,
    blocked: !ready || authority.ambiguous,
    status: authority.invoice ? paymentState([authority.invoice]) : undefined,
  };
}

/** Only server-authorized conflict responses may redirect an already-open dialog. */
export function invoiceFromDepositConflict(error: unknown): number | undefined {
  const failure = error as { status?: number; data?: { invoiceId?: unknown } } | null;
  const id = failure?.data?.invoiceId;
  return failure?.status === 409 && typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}
