export const state = {
  quote: {} as Record<string, unknown>,
  enquiry: null as null | Record<string, unknown>,
  updates: [] as Record<string, unknown>[],
  sends: [] as Record<string, any>[],
  logs: [] as Record<string, any>[],
  pdfs: [] as Record<string, any>[],
  providerError: null as null | { name: string; message: string },
  pdfFailure: false,
};

export const quotesTable = { id: {} };
export const enquiriesTable = { id: {} };
export const db = {
  select: () => ({
    from: (table: unknown) => ({
      where: () => ({
        limit: async () => table === quotesTable ? [state.quote] : state.enquiry ? [state.enquiry] : [],
      }),
    }),
  }),
  update: () => ({
    set: (values: Record<string, unknown>) => ({
      where: async () => { state.updates.push(values); },
    }),
  }),
};
export class Resend {
  constructor(_testKey: string) {}
  emails = {
    send: async (payload: Record<string, any>) => {
      state.sends.push(payload);
      return { data: state.providerError ? null : { id: "synthetic-message-id" }, error: state.providerError };
    },
  };
}
export const logger = {
  warn: (data: Record<string, unknown>) => { state.logs.push(data); },
};
export async function renderQuotePdf(input: Record<string, unknown>) {
  state.pdfs.push(input);
  if (state.pdfFailure) throw new Error("Sensitive PDF input must never be logged");
  return Buffer.from("synthetic-pdf");
}
export const renderInvoicePdf = renderQuotePdf;
