import type { AssistantAction } from "@/lib/assistant-api";
import { safeInternalHref } from "./assistant-state";

export const FIELD_LABELS: Record<string, string> = {
  customerName: "Customer", customerEmail: "Email", customerPhone: "Phone", location: "Location",
  projectType: "Project", projectDescription: "Description of work", description: "Description",
  notes: "Notes", note: "Note", category: "Category", assumptions: "Pricing and assumptions", termsAndConditions: "Terms",
  vatRate: "VAT (%)", depositType: "Deposit", depositPercent: "Deposit (%)", depositFixed: "Deposit (£)",
  budget: "Budget", timescale: "Timescale", amount: "Amount (£)", kind: "Cost type", workDate: "Work date",
  invoiceNumber: "Invoice reference", dueDate: "Due date", totalWithVat: "Total (£)",
  total: "Total (£)", paid: "Paid (£)", unpaid: "Unpaid (£)", outstanding: "Outstanding (£)",
  invoiceCount: "Invoices", totalInvoiced: "Invoiced (£)", totalPaid: "Paid (£)", totalOutstanding: "Outstanding (£)",
  customerDetails: "Customer", issuedTotal: "Issued (£)", unpaidTotal: "Unpaid (£)", paidTotal: "Paid (£)", count: "Invoices",
  siteSurveyDate: "Site survey", installationStartDate: "Installation starts", installationEndDate: "Installation ends", installDate: "Installation",
};
export function publicReply(value: unknown): string {
  if (typeof value !== "string") return "";
  const plain = value.split(/\n\s*[\[{]/)[0].trim();
  if (/[{}]|```|\b[a-z]+_[a-z_]+\b|\b(?:succeeded|failed|tool|payload|JSON)\b/i.test(plain)) return "";
  return plain;
}
export function quoteAction(action: AssistantAction): boolean {
  return action.tool === "create_draft_quote" || action.tool === "update_draft_quote";
}
function persistedQuote(action: AssistantAction): Record<string, unknown> | undefined {
  if (action.status !== "succeeded" || !quoteAction(action)) return undefined;
  const text = action.result?.text;
  if (!text) return undefined;
  const start = text.search(/\n\s*[\[{]/);
  if (start < 0) return undefined;
  try {
    const value: unknown = JSON.parse(text.slice(start).trim());
    return value && typeof value === "object" && !Array.isArray(value) &&
      typeof (value as Record<string, unknown>).projectDescription === "string"
      ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}
export function actionPresentation(action: AssistantAction, history: AssistantAction[] = []) {
  const href = safeInternalHref(action.result?.href);
  const prior = history.filter(a => a.status === "succeeded" && a.result?.href === href);
  const stored = persistedQuote(action);
  const persistedId = stored && Number.isInteger(stored.id) && Number(stored.id) > 0 ? Number(stored.id) : null;
  const persistedHref = persistedId ? `/quotes/manual/${persistedId}` : null;
  const confirmed = !!persistedId && href === persistedHref;
  const fields = (confirmed ? stored : Object.assign({}, ...prior.map(a => a.input), action.input)) as Record<string, unknown>;
  const source = (action as AssistantAction & { sourceText?: string }).sourceText ?? "";
  const description = [fields.projectDescription, fields.notes, confirmed ? "" : source].filter(v => typeof v === "string").join("\n");
  const kind = action.tool.includes("invoice") ? "Invoice" : action.tool.includes("enquiry") ? "Enquiry"
    : action.tool.includes("quote") ? "Quote" : action.tool.includes("job") ? "Job" : "Information";
  const jobCostAction = action.tool === "add_job_cost" || action.tool === "update_job_cost";
  const draft = kind === "Quote" && quoteAction(action);
  const title = action.status === "pending" ? jobCostAction ? "Review job cost" : `Review ${kind.toLowerCase()}`
    : action.status === "failed" ? jobCostAction ? "Job cost not updated" : "Not saved"
    : action.status === "cancelled" ? jobCostAction ? "Job cost change cancelled" : "Dismissed"
    : action.status === "approved" ? jobCostAction ? "I’m updating the job cost" : "Saving"
    : draft ? confirmed ? "Draft quote saved" : action.status === "succeeded" ? "Quote not confirmed" : "Quote details"
    : jobCostAction && action.status === "succeeded"
      ? action.tool === "add_job_cost" ? "I’ve added the job cost" : "I’ve updated the job cost"
    : action.tool.startsWith("create_") || action.tool.startsWith("update_") || action.tool.startsWith("add_") ? `${kind} saved`
    : action.tool === "draft_payment_reminder" ? "Reminder ready to review" : `${kind} details`;
  const items = Array.isArray(fields.lineItems) ? fields.lineItems as Array<Record<string, unknown>> : [];
  const pricingRequired = draft && (confirmed
    ? items.some(i => !(Number(i.unitPrice) > 0))
    : action.status === "pending" && items.some(i => !(Number(i.unitPrice) > 0)));
  const checks = [
    fields.customerName ? "Customer details captured" : "",
    confirmed
      ? /\d+(?:\.\d+)?\s*(?:mm|cm|m\b|metres?|meters?|feet|ft|inches?)/i.test(description) ? "Measurements saved" : ""
      : action.status === "pending" && (Array.isArray(fields.measurements) && fields.measurements.length || /\d\s*(?:mm|cm|m\b|metres?|feet|ft|inches?)/i.test(description)) ? "Measurements captured" : "",
    confirmed && description.trim() ? "Specification saved" : action.status === "pending" && description.trim() ? "Specification captured" : "",
    confirmed && fields.brandingIdentity && typeof fields.brandingIdentity === "object"
      && ((fields.brandingIdentity as Record<string, unknown>).name || (fields.brandingIdentity as Record<string, unknown>).logoUrl)
      ? "Company branding applied" : "",
  ].filter(Boolean);
  return {
    title, kind, fields, href: draft && !confirmed ? null : href,
    message: draft && action.status === "succeeded" && !confirmed
      ? "We couldn’t confirm that a quote was saved. Check Quotes before trying again." : "",
    pricingRequired, checks: /^(?:create_|update_|add_)/.test(action.tool) ? checks : [],
    customer: typeof fields.customerName === "string" ? fields.customerName : "",
    summary: [fields.projectType, fields.location].filter(v => typeof v === "string" && v.trim()).join(" · "),
  };
}

/** Approved field names only: internal identifiers and execution metadata never become labels. */
export function publicFields(input: Record<string, unknown>): Array<[string, string]> {
  return Object.entries(input).flatMap(([key, value]) =>
    FIELD_LABELS[key] && (typeof value === "string" || typeof value === "number") && String(value).trim()
      ? [[FIELD_LABELS[key], String(value)] as [string, string]] : []);
}

export function resultFields(text: string | undefined): Array<[string, string]> {
  if (!text) return [];
  const start = text.search(/\n\s*[\[{]/);
  if (start < 0) return [];
  try {
    const value: unknown = JSON.parse(text.slice(start).trim());
    const visit = (item: unknown): Array<[string, string]> => {
      if (!item || typeof item !== "object") return [];
      if (Array.isArray(item)) return item.slice(0, 25).flatMap(visit);
      return [...publicFields(item as Record<string, unknown>),
        ...Object.values(item).filter(v => v && typeof v === "object").flatMap(visit)];
    };
    return visit(value);
  } catch { return []; }
}
