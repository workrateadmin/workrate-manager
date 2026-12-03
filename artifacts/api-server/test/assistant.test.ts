import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import express from "express";
import { once } from "node:events";
import type { Server } from "node:http";
import { getTableColumns, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  configureTestDatabase, db, companiesTable, enquiriesTable, jobsTable, quotesTable,
  jobLabourEntriesTable, jobMaterialUsagesTable, jobOtherDirectCostsTable,
  plannedTurns, observedContexts, calls, financeAuditEventsTable,
} from "./assistant-postgres-context";
import { mergeMeasurements, mayAutosave, parseTool, type SessionState, type Action } from "../src/services/assistant/contracts";
import { executeTool } from "../src/services/assistant/tools";
import { assertActionTarget } from "../src/services/assistant/sessions";
import assistantRouter from "../src/routes/assistant";
import { hasBrandingSnapshot } from "../src/lib/manual-quote-storage";

test("tool schemas deny unrestricted/risky operations and invalid prices/fields", () => {
  for (const name of ["delete_record", "execute_sql", "send_quote", "mark_paid", "change_invoice", "move_job", "submit_hmrc"]) {
    assert.throws(() => parseTool(name, {}), /not supported/);
  }
  assert.throws(() => parseTool("add_job_cost", { id: 1, kind: "materials", description: "Boards", amount: -1 }));
  assert.throws(() => parseTool("update_draft_quote", { id: 1, status: "sent" }));
  assert.throws(() => parseTool("create_draft_quote", { customerName: "", lineItems: [] }));
  assert.throws(() => parseTool("update_draft_quote", { id: 1, lineItems: [{ description: "", quantity: 1, unitPrice: 5 }] }));
  assert.throws(() => parseTool("update_draft_quote", { id: 1, lineItems: [{ description: "Work", quantity: "1", unitPrice: 5 }] }));
});
test("measurements preserve units and corrections replace a prior value, never guesses", () => {
  let measurements = mergeMeasurements([], [{ label: "Width", value: 2400, unit: "mm", source: "2400 mm" }], "Width is 2400 mm");
  measurements = mergeMeasurements(measurements, [{ label: "Width", value: 2460, unit: "mm", source: "2460 mm" }], "Actually 2460 mm");
  assert.equal(measurements.length, 1); assert.equal(measurements[0].value, 2460);
  measurements = mergeMeasurements(measurements, [{ label: "Width", value: 2470, unit: "mm", source: "2470" }], "Actually make the width 2470");
  assert.equal(measurements[0].value, 2470); assert.equal(measurements[0].unit, "mm");
  for (const [value, unit, source] of [[3, "cm", "3 centimetres"], [2.4, "m", "2.4 metres"], [6, "ft", "6 feet"], [8, "in", "8 inches"]] as const) {
    assert.equal(mergeMeasurements([], [{ label: "Size", value, unit, source }], source)[0].unit, unit);
  }
  assert.throws(() => mergeMeasurements([], [{ label: "Width", value: 3000, unit: "mm", source: "2400 mm" }], "2400 mm"));
  assert.throws(() => mergeMeasurements([], [{ label: "Width", value: 2400, unit: "mm", source: "2400 mm" }], "About eight feet"));
  assert.throws(() => mergeMeasurements(measurements, [{ label: "Width", value: 10, unit: "mm", source: '10"' }], 'Change it to 10"'));
});
test("capture permission is narrow and ambiguous context never authorizes a write", () => {
  assert.equal(mayAutosave({ capture: false }, { tool: "create_draft_quote", input: {} }), false);
  assert.equal(mayAutosave({ capture: true, activeQuoteId: 4 }, { tool: "create_draft_quote", input: {} }), false);
  assert.equal(mayAutosave({ capture: true, activeQuoteId: 4 }, { tool: "update_draft_quote", input: { id: 5 } }), false);
  assert.equal(mayAutosave({ capture: true, activeQuoteId: 4 }, { tool: "add_job_cost", input: { id: 4 } }), false);
  const state: SessionState = { id: "test", messages: [], actions: [], capture: false, requests: [], transcriptions: {} };
  const action: Action = { id: "test", tool: "add_job_note", title: "Note", input: { id: 7, note: "Test" }, status: "pending" };
  assert.throws(() => assertActionTarget(state, action, "Add this to that job", { type: "page" }, null), /will not guess/);
  assert.doesNotThrow(() => assertActionTarget(state, action, "Add a note to job 7", { type: "page" }, null));
});

const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { Pool } = createRequire(path.resolve(apiDir, "../../lib/db/package.json"))("pg");

test("persistent assistant lifecycle on isolated PostgreSQL uses the production quote schema", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "assistant-schema-"));
  const data = path.join(directory, "data");
  let started = false;
  let pool: InstanceType<typeof Pool> | undefined;
  let server: Server | undefined;
  const command = (program: string, args: string[]) => {
    const result = spawnSync(program, args, { encoding: "utf8" });
    assert.equal(result.status, 0, `${program}: ${result.stderr || result.stdout}`);
  };
  try {
    command("initdb", ["-D", data, "--auth=trust", "--no-instructions"]);
    command("pg_ctl", ["-D", data, "-l", path.join(directory, "postgres.log"), "-o", `-F -h '' -k ${directory} -p 55494`, "-w", "start"]);
    started = true;
    pool = new Pool({ host: directory, port: 55494, user: userInfo().username, database: "postgres" });
    configureTestDatabase(pool);
    const dialect = new PgDialect();
    for (const [name, table] of Object.entries({
      companies: companiesTable, enquiries: enquiriesTable, jobs: jobsTable,
      job_labour_entries: jobLabourEntriesTable, job_material_usages: jobMaterialUsagesTable,
      job_other_direct_costs: jobOtherDirectCostsTable,
      finance_audit_events: financeAuditEventsTable,
    })) {
      const columns = Object.values(getTableColumns(table)).map(column => {
        const defaultSql = column.default !== undefined ? ` DEFAULT ${dialect.sqlToQuery(sql`${column.default}`.inlineParams()).sql}` : "";
        return `"${column.name}" ${column.getSQLType()}${defaultSql}${column.primary ? " PRIMARY KEY" : ""}`;
      });
      await pool.query(`CREATE TABLE "${name}" (${columns.join(", ")})`);
    }
    const quoteFixture = await readFile(path.join(apiDir, "test/fixtures/quotes-production-schema.sql"), "utf8");
    await pool.query(quoteFixture.replace("CREATE TABLE jobs (id integer PRIMARY KEY);", ""));
    await pool.query(await readFile(path.resolve(apiDir, "../../scripts/sql/workrate-assistant.sql"), "utf8"));
    await pool.query(await readFile(path.resolve(apiDir, "../../scripts/sql/workrate-assistant.sql"), "utf8")); // migration is replayable
    await db.insert(companiesTable).values([
      { ownerUserId: "owner-a", name: "Synthetic A" }, { ownerUserId: "owner-b", name: "Synthetic B" }, { ownerUserId: "unpaid", name: "Unpaid Synthetic" },
    ]);
    const app = express(); app.use(express.json()); app.use("/api/assistant", assistantRouter);
    app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).json({ error: err.message }); });
    server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const request = async (url: string, method = "GET", body?: unknown, owner = "owner-a") => {
      const res = await fetch(`http://127.0.0.1:${address.port}/api/assistant${url}`, {
        method, headers: { "content-type": "application/json", ...(owner ? { "x-test-owner": owner } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: await res.json() };
    };
    const createId = randomUUID();
    const created = await request("/sessions", "POST", { requestId: createId });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.id as string;
    const turn = async (text: string, tool: string | null, input?: Record<string, unknown>, context: Record<string, unknown> = { type: "page", page: "/dashboard" }, requestId = randomUUID()) => {
      plannedTurns.push({ reply: tool ? "Here are the details." : "Which record do you mean?", tool, input });
      return request(`/sessions/${id}/messages`, "POST", { requestId, text, context });
    };
    const approve = (actionId: string, input?: Record<string, unknown>) => request(`/sessions/${id}/actions/${actionId}`, "POST", { decision: "approve", input });
    const quoteInput = {
      customerName: "Synthetic Customer", projectDescription: "Wardrobes",
      lineItems: [{ description: "Wardrobes", quantity: 1, unit: "item", unitPrice: 900 }], vatRate: 20, depositType: "none",
    };
    let quoteId = 0; let enquiryId = 0; let jobId = 0;
    await t.test("authentication, owner-scoped session access and idempotent creation", async () => {
      assert.equal((await request("/sessions", "GET", undefined, "")).status, 401);
      assert.equal((await request(`/sessions/${id}`, "GET", undefined, "owner-b")).status, 404);
      assert.equal((await request("/sessions", "POST", { requestId: createId })).body.id, id);
      assert.equal((await request("/sessions")).body.length, 1);
    });
    await t.test("a draft enquiry is a proposal until approved and retry creates only one", async () => {
      const res = await turn("Create an enquiry for Synthetic Customer", "create_enquiry", { customerName: "Synthetic Customer", location: "Test Town", description: "Wardrobes" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(Number((await pool.query("select count(*) from enquiries")).rows[0].count), 0);
      const action = res.body.actions.at(-1);
      const results = await Promise.all([approve(action.id), approve(action.id)]);
      assert.equal(results[0].status, 200);
      const rows = (await pool.query("select * from enquiries")).rows;
      assert.equal(rows.length, 1); enquiryId = rows[0].id;
      assert.equal(rows[0].owner_user_id, "owner-a");
    });
    await t.test("manual quote uses existing columns, requires approval and reopens in editor format", async () => {
      const res = await turn("Create a quote for Synthetic Customer", "create_draft_quote", quoteInput);
      const action = res.body.actions.at(-1);
      assert.equal(Number((await pool.query("select count(*) from quotes")).rows[0].count), 0);
      const approved = await approve(action.id);
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      const [row] = (await pool.query("select * from quotes")).rows;
      quoteId = row.id; assert.equal(row.enquiry_id, null);
      assert.equal(row.total_with_vat, "1080.00");
      assert.equal(JSON.parse(row.line_items)[0].description, "Wardrobes");
      assert.equal(approved.body.actions.at(-1).result.href, `/quotes/manual/${quoteId}`);
      assert.equal(JSON.parse(row.branding_snapshot).manualQuoteDetails.customerName, quoteInput.customerName);
    });
    await t.test("draft capture updates the same quote, corrects measurements and deduplicates reconnects", async () => {
      assert.equal((await request(`/sessions/${id}/capture`, "PATCH", { enabled: true, quoteId })).status, 200);
      const first = await turn("Width 2400 mm", "update_draft_quote", { id: quoteId, measurements: [{ label: "Width", value: 2400, unit: "mm", source: "2400 mm" }] });
      assert.equal(first.status, 200, JSON.stringify(first.body)); assert.equal(first.body.activeQuoteId, quoteId);
      const requestId = randomUUID();
      const second = await turn("Actually width 2460 mm", "update_draft_quote", { id: quoteId, measurements: [{ label: "Width", value: 2460, unit: "mm", source: "2460 mm" }] }, { type: "page" }, requestId);
      assert.equal(second.status, 200, JSON.stringify(second.body));
      const before = calls.plan;
      const retry = await request(`/sessions/${id}/messages`, "POST", { requestId, text: "Actually width 2460 mm", context: { type: "page" } });
      assert.equal(retry.status, 200); assert.equal(calls.plan, before);
      const rows = (await pool.query("select * from quotes")).rows;
      assert.equal(rows.length, 1); assert.ok(rows[0].notes.includes("2460 mm")); assert.ok(!rows[0].notes.includes("2400 mm"));
      assert.equal(JSON.parse(rows[0].branding_snapshot).manualQuoteDetails.assistantMeasurements[0].value, 2460);
      assert.equal(hasBrandingSnapshot(rows[0].branding_snapshot), false, "capture metadata must not masquerade as issued branding");
      await request(`/sessions/${id}/capture`, "PATCH", { enabled: false });
    });
    await t.test("current quote context supplies persisted data and edited items require approval", async () => {
      const res = await turn("Change the wardrobes price to 1000", "update_draft_quote", { id: quoteId, lineItems: [{ description: "Wardrobes", quantity: 1, unit: "item", unitPrice: 1000 }] }, { type: "quote", id: quoteId, page: `/quotes/manual/${quoteId}` });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal((observedContexts.at(-1) as any).record.id, quoteId);
      assert.equal((await pool.query("select total_with_vat from quotes where id=$1", [quoteId])).rows[0].total_with_vat, "1080.00");
      await approve(res.body.actions.at(-1).id);
      assert.equal((await pool.query("select total_with_vat from quotes where id=$1", [quoteId])).rows[0].total_with_vat, "1200.00");
    });
    await t.test("unrelated owners cannot read or modify business records through any tool", async () => {
      const [foreign] = await db.insert(quotesTable).values({ ownerUserId: "owner-b", documentType: "quote", customerDetails: "Foreign Customer" }).returning();
      for (const tool of ["read_quote", "update_draft_quote"]) {
        await assert.rejects(db.transaction(tx => executeTool(tx, "owner-a", tool, { id: foreign.id, ...(tool === "update_draft_quote" ? { notes: "Forbidden" } : {}) })), /not found/);
      }
      await assert.rejects(db.transaction(tx => executeTool(tx, "owner-b", "read_enquiry", { id: enquiryId })), /not found/);
      const search = await db.transaction(tx => executeTool(tx, "owner-a", "search_customers", { query: "Foreign" }));
      assert.deepEqual((search.data as any).quotes, []);
    });
    await t.test("accepted quotes, stale approvals and ambiguous targets are rejected without changes", async () => {
      const proposal = await turn(`Update quote ${quoteId} notes`, "update_draft_quote", { id: quoteId, notes: "Stale value" });
      await pool.query("update quotes set notes='Newer editor value', updated_at=now() + interval '1 second' where id=$1", [quoteId]);
      const rejected = await approve(proposal.body.actions.at(-1).id);
      assert.equal(rejected.body.actions.at(-1).status, "failed");
      assert.equal((await pool.query("select notes from quotes where id=$1", [quoteId])).rows[0].notes, "Newer editor value");
      await pool.query("update quotes set status='accepted', proposal_status='accepted', accepted_at=now() where id=$1", [quoteId]);
      await assert.rejects(db.transaction(tx => executeTool(tx, "owner-a", "update_draft_quote", { id: quoteId, notes: "Bad" })), /unsent draft/);
      assert.equal((await request(`/sessions/${id}/capture`, "PATCH", { enabled: true, quoteId })).status, 409);
      await pool.query("update quotes set status='draft', proposal_status='draft', accepted_at=null where id=$1", [quoteId]);
      const ambiguous = await turn("Change that quote", "update_draft_quote", { id: quoteId, notes: "Wrong target" });
      assert.equal(ambiguous.status, 400); assert.match(ambiguous.body.error, /will not guess/);
    });
    await t.test("enquiry-generated legacy drafts keep their quote type, layout data and correct links", async () => {
      const customerDetails = "Linked Customer\nSynthetic address\nSynthetic contact";
      const [linked] = await db.insert(quotesTable).values({ enquiryId, documentType: "quote", customerDetails, estimatedTotal: "500", vatAmount: "100", totalWithVat: "600", materialsAllowance: "300", labourAllowance: "200" }).returning();
      const res = await turn("Update the notes", "update_draft_quote", { id: linked.id, notes: "Survey notes" }, { type: "enquiry", id: enquiryId, page: `/quotes/${enquiryId}` });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const approved = await approve(res.body.actions.at(-1).id);
      assert.equal(approved.body.actions.at(-1).result.href, `/quotes/${enquiryId}`);
      const row = (await pool.query("select * from quotes where id=$1", [linked.id])).rows[0];
      assert.equal(row.line_items, null); assert.equal(row.total_with_vat, "600.00");
      assert.equal(row.materials_allowance, "300.00");
      assert.equal(row.customer_details, customerDetails);
    });
    await t.test("job notes and costs need explicit approval and retain tenant scope", async () => {
      const [job] = await db.insert(jobsTable).values({ ownerUserId: "owner-a", customerName: "Synthetic Customer", enquiryId, notes: "Existing note" }).returning(); jobId = job.id;
      const note = await turn("Add a job note", "add_job_note", { id: jobId, note: "Measurements checked" }, { type: "job", id: jobId });
      assert.equal(note.status, 200, JSON.stringify(note.body));
      assert.equal((await pool.query("select notes from jobs where id=$1", [jobId])).rows[0].notes, "Existing note");
      await approve(note.body.actions.at(-1).id);
      const cost = await turn(`Add £340 materials to job ${jobId}`, "add_job_cost", { id: jobId, kind: "materials", description: "Boards", amount: 340 }, { type: "job", id: jobId });
      assert.equal((await pool.query("select count(*) from job_material_usages")).rows[0].count, "0");
      await Promise.all([approve(cost.body.actions.at(-1).id), approve(cost.body.actions.at(-1).id)]);
      const rows = (await pool.query("select * from job_material_usages")).rows;
      assert.equal(rows.length, 1); assert.equal(rows[0].actual_cost, "340.00"); assert.equal(rows[0].owner_user_id, "owner-a");
      await assert.rejects(db.transaction(tx => executeTool(tx, "owner-b", "add_job_note", { id: jobId, note: "Forbidden" })), /not found/);
    });
    await t.test("read-only invoice, reminder, schedule and summary tools have no side effects", async () => {
      const [invoice] = await db.insert(quotesTable).values({ ownerUserId: "owner-a", documentType: "invoice", customerDetails: "Synthetic Customer", status: "sent", invoiceNumber: "INV-TEST", totalWithVat: "500" }).returning();
      for (const [tool, args] of [["read_unpaid_invoices", {}], ["draft_payment_reminder", { id: invoice.id }], ["read_schedule", {}], ["business_summary", {}]] as const) {
        const result = await db.transaction(tx => executeTool(tx, "owner-a", tool, args));
        assert.ok(result.text);
      }
      assert.equal((await pool.query("select status from quotes where id=$1", [invoice.id])).rows[0].status, "sent");
      await assert.rejects(db.transaction(tx => executeTool(tx, "owner-b", "draft_payment_reminder", { id: invoice.id })), /not found/);
    });
    await t.test("recorded speech is only transcribed, replayable and reviewed before saving", async () => {
      const requestId = randomUUID();
      const before = Number((await pool.query("select count(*) from quotes")).rows[0].count);
      for (let n = 0; n < 2; n++) {
        const data = new FormData(); data.append("requestId", requestId); data.append("audio", new Blob(["synthetic-audio"], { type: "audio/webm" }), "test.webm");
        const res = await fetch(`http://127.0.0.1:${address.port}/api/assistant/sessions/${id}/transcribe`, { method: "POST", headers: { "x-test-owner": "owner-a" }, body: data });
        assert.equal(res.status, 200, await res.clone().text()); assert.equal((await res.json()).text, "Change width to 2460 mm");
      }
      assert.equal(calls.audio, 1);
      assert.equal(Number((await pool.query("select count(*) from quotes")).rows[0].count), before);
      const reopened = await request(`/sessions/${id}`);
      assert.ok(reopened.body.messages.some((m: { content: string }) => m.content.includes("Voice transcript saved for review")));
    });
    await t.test("a failed model action still preserves captured text for resuming after signal loss", async () => {
      const res = await turn("Keep these survey details safely", "send_quote", { id: quoteId });
      assert.equal(res.status, 400);
      const reopened = await request(`/sessions/${id}`);
      assert.ok(reopened.body.messages.some((m: { content: string }) => m.content === "Keep these survey details safely"));
      assert.ok(reopened.body.messages.some((m: { content: string }) => m.content.includes("Not applied:")));
    });
    await t.test("audit log records decisions/outcomes without transcripts or credentials", async () => {
      const rows = (await pool.query("select * from assistant_actions where action <> 'provider_request'")).rows;
      assert.ok(rows.some((r: any) => r.approval === "approved" && r.outcome === "succeeded"));
      assert.ok(rows.some((r: any) => r.approval === "capture_opt_in"));
      assert.ok(rows.some((r: any) => r.outcome === "failed"));
      assert.ok(!Object.hasOwn(rows[0], "input"));
    });
    await t.test("a new capture session immediately creates one saved manual draft, not one per retry", async () => {
      const fresh = await request("/sessions", "POST", { requestId: randomUUID() });
      const sessionId = fresh.body.id;
      await request(`/sessions/${sessionId}/capture`, "PATCH", { enabled: true });
      const requestId = randomUUID();
      plannedTurns.push({ reply: "Saving your draft.", tool: "create_draft_quote", input: quoteInput });
      const body = { requestId, text: "Start a quote for Synthetic Customer, wardrobes, £900, VAT 20%", context: { type: "page" } };
      const before = Number((await pool.query("select count(*) from quotes")).rows[0].count);
      const created = await request(`/sessions/${sessionId}/messages`, "POST", body);
      assert.equal(created.status, 200, JSON.stringify(created.body));
      assert.ok(created.body.activeQuoteId);
      assert.equal(created.body.actions.at(-1).status, "succeeded");
      const replay = await request(`/sessions/${sessionId}/messages`, "POST", body);
      assert.equal(replay.body.activeQuoteId, created.body.activeQuoteId);
      assert.equal(Number((await pool.query("select count(*) from quotes")).rows[0].count), before + 1);
    });
    await t.test("cancellation and edited approval cannot bypass schemas or change targets", async () => {
      const proposal = await turn(`Add note to job ${jobId}`, "add_job_note", { id: jobId, note: "A proposed note" });
      const action = proposal.body.actions.at(-1);
      const invalid = await approve(action.id, { id: jobId, note: "", arbitrarySql: "not allowed" });
      assert.equal(invalid.status, 400); assert.ok(invalid.body.reference);
      const retargeted = await approve(action.id, { id: jobId + 999, note: "Wrong target" });
      assert.equal(retargeted.status, 400);
      const cancelled = await request(`/sessions/${id}/actions/${action.id}`, "POST", { decision: "cancel" });
      assert.equal(cancelled.body.actions.at(-1).status, "cancelled");
      assert.ok(!(await pool.query("select notes from jobs where id=$1", [jobId])).rows[0].notes.includes("A proposed note"));
    });
    await t.test("capture Save modes prepare quote, enquiry and invoice proposals without legacy autosaving", async () => {
      for (const mode of ["quotes", "enquiries", "invoices"] as const) {
        const fresh = await request("/sessions", "POST", { requestId: randomUUID() });
        const sid = fresh.body.id;
        await request(`/sessions/${sid}/capture`, "PATCH", { enabled: true });
        const before = (await pool.query("select (select count(*) from quotes)::int as quotes, (select count(*) from enquiries)::int as enquiries")).rows[0];
        const tool = mode === "quotes" ? "create_draft_quote" : mode === "enquiries" ? "create_enquiry" : "create_draft_invoice";
        const input = mode === "enquiries" ? { customerName: "Capture Customer", description: "Gates, 2.6m wide" }
          : { ...quoteInput, ...(mode === "invoices" ? { depositType: "percentage", depositPercent: 25, invoiceDate: "2026-12-03", dueDate: "2026-12-17" } : {}) };
        plannedTurns.push({ reply: "Review these details before saving.", tool, input });
        const payload = { requestId: randomUUID(), text: "Capture Customer, gates 2.6m wide, £900, VAT20%, 25% deposit", context: { type: "page" }, saveMode: mode };
        const proposed = await request(`/sessions/${sid}/messages`, "POST", payload);
        assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
        assert.equal((observedContexts.at(-1) as { saveMode?: string }).saveMode, mode);
        assert.equal(proposed.body.capture, false);
        const action = proposed.body.actions.at(-1);
        assert.equal(action.status, "pending");
        assert.deepEqual((await pool.query("select (select count(*) from quotes)::int as quotes, (select count(*) from enquiries)::int as enquiries")).rows[0], before);
        const saved = await request(`/sessions/${sid}/actions/${action.id}`, "POST", { decision: "approve" });
        assert.equal(saved.body.actions.at(-1).status, "succeeded", JSON.stringify(saved.body));
        if (mode === "invoices") {
          const href = saved.body.actions.at(-1).result.href;
          assert.match(href, /^\/invoices\/\d+$/);
          const invoiceId = Number(href.split("/").at(-1));
          const row = (await pool.query("select * from quotes where id=$1", [invoiceId])).rows[0];
          assert.equal(row.document_type, "invoice"); assert.equal(row.enquiry_id, null);
          assert.equal(row.owner_user_id, "owner-a"); assert.equal(row.status, "draft");
          assert.equal(row.total_with_vat, "1080.00"); assert.equal(row.deposit_amount, "270.00");
          assert.equal(row.remaining_balance, "810.00"); assert.match(row.invoice_number, /^INV-/);
          assert.equal(row.due_date, "2026-12-17"); assert.equal(row.email_sent_at, null); assert.equal(row.paid_at, null);
          plannedTurns.push({ reply: "Review the note change.", tool: "update_draft_invoice", input: { id: invoiceId, notes: "Keep the white finish" } });
          const updateProposal = await request(`/sessions/${sid}/messages`, "POST", {
            requestId: randomUUID(), text: "Keep the white finish", saveMode: "invoices", context: { type: "invoice", id: invoiceId },
          });
          assert.equal(updateProposal.status, 200, JSON.stringify(updateProposal.body));
          assert.equal((await pool.query("select notes from quotes where id=$1", [invoiceId])).rows[0].notes, row.notes);
          const updateAction = updateProposal.body.actions.at(-1);
          const updated = await request(`/sessions/${sid}/actions/${updateAction.id}`, "POST", { decision: "approve" });
          assert.equal(updated.body.actions.at(-1).status, "succeeded", JSON.stringify(updated.body));
          const reopened = (await db.transaction(tx => executeTool(tx, "owner-a", "read_invoice", { id: invoiceId }))).data as Record<string, unknown>;
          assert.equal(reopened.notes, "Keep the white finish");
          const unchanged = (await pool.query("select * from quotes where id=$1", [invoiceId])).rows[0];
          assert.equal(unchanged.total_with_vat, row.total_with_vat);
          assert.equal(unchanged.customer_details, row.customer_details);
          const repriced = await db.transaction(tx => executeTool(tx, "owner-a", "update_draft_invoice", { id: invoiceId, lineItems: [{ description: "Gates", quantity: 2, unitPrice: 600 }] }));
          assert.equal(repriced.recordId, invoiceId);
          const priced = (await pool.query("select * from quotes where id=$1", [invoiceId])).rows[0];
          assert.equal(priced.total_with_vat, "1440.00"); assert.equal(priced.deposit_amount, "360.00"); assert.equal(priced.remaining_balance, "1080.00");
          await db.transaction(tx => executeTool(tx, "owner-a", "update_draft_invoice", { id: invoiceId, depositPercent: 1.005 }));
          const rounded = (await pool.query("select deposit_percent, deposit_amount from quotes where id=$1", [invoiceId])).rows[0];
          assert.equal(rounded.deposit_percent, "1.01"); assert.equal(rounded.deposit_amount, "14.54");
          await assert.rejects(db.transaction(tx => executeTool(tx, "owner-b", "read_invoice", { id: invoiceId })), /not found/);
          await assert.rejects(db.transaction(tx => executeTool(tx, "owner-b", "update_draft_invoice", { id: invoiceId, notes: "Foreign" })), /not found/);
          for (const patch of [{ status: "sent" }, { paid_at: new Date() }, { deposit_paid_amount: 5 }, { email_sent_at: new Date() }]) {
            const [key, value] = Object.entries(patch)[0];
            await pool.query(`update quotes set ${key}=$1 where id=$2`, [value, invoiceId]);
            await assert.rejects(db.transaction(tx => executeTool(tx, "owner-a", "update_draft_invoice", { id: invoiceId, notes: "Forbidden" })), /unsent, unpaid draft invoices/);
            await pool.query(`update quotes set ${key}=$1 where id=$2`, [key === "status" ? "draft" : null, invoiceId]);
          }
        }
        const count = (await pool.query("select (select count(*) from quotes)::int as quotes, (select count(*) from enquiries)::int as enquiries")).rows[0];
        assert.equal((await request(`/sessions/${sid}/messages`, "POST", payload)).status, 200);
        await request(`/sessions/${sid}/actions/${action.id}`, "POST", { decision: "approve" });
        assert.deepEqual((await pool.query("select (select count(*) from quotes)::int as quotes, (select count(*) from enquiries)::int as enquiries")).rows[0], count);
      }
    });
    await t.test("Save destination is enforced server-side and existing targets cannot become duplicate drafts", async () => {
      const fresh = await request("/sessions", "POST", { requestId: randomUUID() });
      const sid = fresh.body.id;
      const invoice = (await pool.query("select id from quotes where document_type='invoice' and owner_user_id='owner-a' and status='draft' order by id desc limit 1")).rows[0];
      for (const [mode, tool, input, context] of [
        ["invoices", "create_draft_quote", quoteInput, { type: "page" }],
        ["quotes", "add_job_note", { id: jobId, note: "Wrong destination" }, { type: "job", id: jobId }],
        ["invoices", "create_draft_invoice", quoteInput, { type: "invoice", id: invoice.id }],
      ] as const) {
        plannedTurns.push({ reply: "Review", tool, input });
        const response = await request(`/sessions/${sid}/messages`, "POST", { requestId: randomUUID(), text: "Save this note", saveMode: mode, context });
        assert.equal(response.status, 400, JSON.stringify(response.body));
      }
      assert.throws(() => parseTool("create_draft_invoice", { ...quoteInput, depositType: "fixed", depositFixed: 20 }));
      assert.throws(() => parseTool("create_draft_invoice", { ...quoteInput, dueDate: "2026-02-30" }));
      assert.throws(() => parseTool("update_draft_invoice", { id: invoice.id, status: "sent" }));
    });
    await t.test("provider attempts fail closed for unpaid users and the atomic daily safety limit", async () => {
      const unpaid = await request("/sessions", "POST", { requestId: randomUUID() }, "unpaid");
      const before = calls.plan;
      const denied = await request(`/sessions/${unpaid.body.id}/messages`, "POST", { requestId: randomUUID(), text: "Hello", context: { type: "page" } }, "unpaid");
      assert.equal(denied.status, 402); assert.equal(calls.plan, before);
      await pool.query(`insert into assistant_actions (id, session_id, owner_user_id, action, approval, outcome, request_id)
        select 'quota-' || n, $1, 'owner-a', 'provider_request', 'requested', 'reserved', 'quota-' || n from generate_series(1, 100) n`, [id]);
      const limited = await request(`/sessions/${id}/messages`, "POST", { requestId: randomUUID(), text: "Hello", context: { type: "page" } });
      assert.equal(limited.status, 429); assert.equal(calls.plan, before);
    });
    await t.test("missing assistant schema returns a safe availability error, not a raw database exception", async () => {
      await pool.query("alter table assistant_sessions rename to assistant_sessions_unavailable");
      try {
        const unavailable = await request("/sessions");
        assert.equal(unavailable.status, 503); assert.ok(unavailable.body.reference);
        assert.match(unavailable.body.error, /database setup/);
        assert.ok(!JSON.stringify(unavailable.body).includes("select"));
      } finally { await pool.query("alter table assistant_sessions_unavailable rename to assistant_sessions"); }
    });
  } finally {
    if (server) await new Promise<void>((resolve, reject) => server!.close(err => err ? reject(err) : resolve()));
    await pool?.end();
    if (started) spawnSync("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
    await rm(directory, { recursive: true, force: true });
  }
});
