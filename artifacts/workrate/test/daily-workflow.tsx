/**
 * Dev-only browser fixture. Open /test/daily-workflow.html in the Vite server.
 * This is not an application entry point and is not emitted by production builds.
 * All fetch requests are intercepted; unknown requests fail rather than accessing live APIs.
 * Reopen the fixture URL to reset the in-memory data.
 */
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Route, Switch, Link } from "wouter";
import { EnquiryWorkspace } from "../src/components/enquiries/enquiry-workspace";
import EnquiryDetail from "../src/pages/enquiry-detail";
import QuoteEditor from "../src/pages/quote-editor";
import ManualQuoteEditor from "../src/pages/manual-quote-editor";
import InvoiceEditor from "../src/pages/invoice-editor";
import Quotes from "../src/pages/quotes";
import Invoices from "../src/pages/invoices";
import JobDetail from "../src/pages/job-detail";
import { Toaster } from "../src/components/ui/toaster";
import "../src/index.css";

if (!import.meta.env.DEV) throw new Error("The workflow fixture is development-only");

const createdAt = "2026-12-05T08:42:00Z";
const enquiries = [
  { id: 1, customerName: "Fixture Alex", projectType: "Garage gates", location: "Watford", customerPhone: "02000000000", customerEmail: "fixture@example.test",
    description: "Pair of timber garage gates.\nApprox. 2.6m wide × 1.8m high.\nPainted white.\nFrameless and brace style.",
    status: "new_enquiry", createdAt, updatedAt: createdAt, attachmentCount: 1, budget: "£2,000", timescale: "Next month", channel: "website" },
  { id: 2, customerName: "Fixture Sam", projectType: "Fitted wardrobes", location: "St Albans", customerPhone: "02000000001", customerEmail: "sam@example.test",
    description: "Wardrobes.\n2400 mm W × 2100 mm H.", status: "quote_sent", createdAt, updatedAt: createdAt, attachmentCount: 0, channel: "website" },
  { id: 3, customerName: "Fixture Robin", projectType: "Kitchen", location: "London", description: "Kitchen fit.", status: "reviewing", createdAt, updatedAt: createdAt, attachmentCount: 0 },
];
const quote = (id: number, enquiryId: number | null) => ({
  id, enquiryId, customerName: enquiryId ? "Fixture Sam" : "Fixture Morgan", customerDetails: "Fixture customer\nFixture address",
  customerEmail: "fixture@example.test", emailRecipient: "fixture@example.test", projectType: "Fitted wardrobes", location: "St Albans",
  projectDescription: "Wardrobes.\n2400 mm W × 2100 mm H.", materialsAllowance: 100, labourAllowance: 900,
  estimatedTotal: 1000, vatRate: 20, vatAmount: 200, totalWithVat: 1200, lineItems: [{ description: "Wardrobes", quantity: 1, unitPrice: 1000, lineTotal: 1000 }],
  depositType: "none", depositAmount: 0, depositPaidAmount: 0, remainingBalance: 1200,
  status: "accepted", proposalStatus: "accepted", pipelineStatus: "won", notes: "", assumptions: "", createdAt, updatedAt: createdAt,
});
const quotes = [quote(11, 2), quote(12, null)];
const jobs: { id: number; enquiryId: number | null; quoteId: number; customerName: string; projectType: string; status: string }[] = [
  { id: 21, enquiryId: 2, quoteId: 11, customerName: "Fixture Sam", projectType: "Fitted wardrobes", status: "In Progress" },
];
const invoices = [{ ...quote(31, null), jobId: 21, status: "sent", invoiceNumber: "INV-FIXTURE-31", invoiceDate: "2026-12-01", dueDate: "2026-12-02" }];
const photo = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120"><rect width="160" height="120" fill="#e5e7eb"/><path d="M20 100V20h120v80M80 20v80" stroke="#475569" stroke-width="6"/></svg>')}`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const missing = () => json({ error: "Fixture record not found" }, 404);

window.fetch = async (input, options) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.origin);
  const method = options?.method ?? "GET";
  const p = url.pathname;
  if (method === "POST" && p === "/api/quotes/12/convert-to-invoice") {
    let invoice = invoices.find(i => i.jobId === 22);
    if (!invoice) {
      jobs.push({ id: 22, enquiryId: null, quoteId: 12, customerName: "Fixture Morgan", projectType: "Fitted wardrobes", status: "Survey Required" });
      invoice = { ...quote(32, null), jobId: 22, status: "draft", invoiceNumber: "INV-FIXTURE-32", invoiceDate: "2026-12-05", dueDate: "2027-01-05" };
      invoices.push(invoice);
    }
    return json(invoice);
  }
  if (method !== "GET") return json({ error: `Fixture deliberately blocks ${method} ${p}` }, 405);
  if (p === "/api/enquiries") return json(enquiries);
  if (p === "/api/quotes") return json(quotes);
  if (p === "/api/jobs") return json(jobs);
  if (p === "/api/invoices") return json(invoices);
  if (p === "/api/company") return json({ id: 1, name: "Fixture Trade Business", vatRegistered: true, documentMode: "default" });
  const enq = p.match(/^\/api\/enquiries\/(\d+)(.*)$/);
  if (enq) {
    const id = Number(enq[1]);
    if (!enq[2]) return enquiries.some(e => e.id === id) ? json(enquiries.find(e => e.id === id)) : missing();
    if (enq[2] === "/quote") return quotes.some(q => q.enquiryId === id) ? json(quotes.find(q => q.enquiryId === id)) : missing();
    if (enq[2] === "/attachments") return json(id === 1 ? [{ id: 1, filename: "Fixture gates.svg", mimetype: "image/svg+xml", url: photo, uploadedAt: createdAt }] : []);
    if (enq[2] === "/messages") return json([{ id: 1, role: "customer", content: "Please keep the measurements as supplied: 2.6m × 1.8m.", createdAt }]);
    if (["/calls", "/concept-visuals"].includes(enq[2])) return json([]);
    if (enq[2] === "/timeline") return json({ events: [{ id: "enquiry-created", category: "enquiry", eventType: "enquiry_created", title: "Enquiry received", occurredAt: createdAt }], hasMore: false, nextOffset: null });
  }
  const job = p.match(/^\/api\/jobs\/(\d+)(.*)$/);
  if (job) {
    if (!job[2]) {
      const data = jobs.find(j => j.id === Number(job[1]));
      return data ? json({ ...data, materialsAllowance: 100, labourAllowance: 900, totalWithVat: 1200 }) : missing();
    }
    if (job[2] === "/evidence-summary") return json(null);
    if (job[2] === "/production-documents") return json([]);
    if (job[2] === "/intelligence") return json({ components: [], invoiceLines: [] });
    if (job[2] === "/timeline") return json({ events: [], hasMore: false, nextOffset: null });
  }
  const document = p.match(/^\/api\/(quotes|invoices)\/(\d+)$/);
  if (document) {
    const data = (document[1] === "quotes" ? quotes : invoices).find(q => q.id === Number(document[2]));
    return data ? json(data) : missing();
  }
  console.error(`UNHANDLED FIXTURE REQUEST: ${method} ${p}`);
  return json({ error: `No fixture for ${p}` }, 501);
};

history.replaceState(null, "", "/enquiries");
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <div className="bg-sidebar text-sidebar-foreground p-3 text-sm">Isolated browser fixture — synthetic records only, no live API access.</div>
    <nav className="flex flex-wrap gap-4 px-4 py-3 border-b bg-card text-sm font-semibold">
      <Link href="/enquiries">Enquiries</Link><Link href="/quotes">Quotes</Link><Link href="/quotes/manual/12">Manual quote</Link><Link href="/invoices">Invoices</Link>
    </nav>
    <main className="p-4 sm:p-6 max-w-7xl mx-auto">
      <Switch>
        <Route path="/enquiries"><EnquiryWorkspace /></Route>
        <Route path="/enquiries/:id"><EnquiryDetail /></Route>
        <Route path="/quotes/manual/:id"><ManualQuoteEditor /></Route>
        <Route path="/quotes/:id"><QuoteEditor /></Route>
        <Route path="/quotes"><Quotes /></Route>
        <Route path="/invoices/:id"><InvoiceEditor /></Route>
        <Route path="/invoices"><Invoices /></Route>
        <Route path="/jobs/:id"><JobDetail /></Route>
        <Route><p>Navigation reached this explicitly linked fixture route. <Link href="/enquiries">Back to enquiries</Link></p></Route>
      </Switch>
    </main><Toaster />
  </QueryClientProvider>,
);
