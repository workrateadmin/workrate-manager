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
import { eq, getTableColumns, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  assistantSessionsTable, aiCallsTable, conceptVisualsTable,
  enquiryAttachmentsTable, enquiryMessagesTable, calendarEventsTable,
} from "@workspace/db";
import {
  configureTestDatabase, db, companiesTable, enquiriesTable, jobsTable, quotesTable,
  jobLabourEntriesTable, jobMaterialUsagesTable, jobOtherDirectCostsTable,
  plannedTurns, observedContexts, calls, financeAuditEventsTable,
  setGeneratedQuoteData, setTranscribedText,
} from "./assistant-postgres-context";
import { AssistantError, mergeMeasurements, mayAutosave, parseTool, type SessionState, type Action } from "../src/services/assistant/contracts";
import { executeTool } from "../src/services/assistant/tools";
import { relativeDateRange } from "../src/services/assistant/record-search";
import { asksForChange, resolveSelection, type RecordOption } from "../src/services/assistant/memory";
import { planTurn as realPlanTurn } from "../src/services/assistant/provider";
import {
  assertActionTarget, reserveRealtimeCall, activateRealtimeCall, processRealtimeTurn, finishRealtimeCall,
  markRealtimeCallEnding, heartbeatRealtimeCall, recoverRealtimeCall, failRealtimeCallStart,
  VOICE_STARTING_STALE_MS, VOICE_ENDING_STALE_MS, VOICE_ACTIVE_LEASE_STALE_MS,
} from "../src/services/assistant/sessions";
import { buildRealtimeSessionConfig, buildRealtimeSessionUpdate, createRealtimeCall, parseRealtimeSdpOffer } from "../src/services/assistant/realtime";
import assistantRouter from "../src/routes/assistant";
import manualQuotesRouter from "../src/routes/manual-quotes";
import quotesRouter from "../src/routes/quotes";
import { hasBrandingSnapshot } from "../src/lib/manual-quote-storage";
import lifecycleRouter from "../src/routes/quote-lifecycle";
import invoicesRouter from "../src/routes/invoices";
import jobsRouter from "../src/routes/jobs";
import calendarRouter from "../src/routes/calendar";
import { createManualQuoteDraft } from "../src/lib/manual-quote-draft";
import { findOwnedJob, loadManualJobTimelinePageFromDatabase } from "../src/lib/timeline";

test("tool schemas deny unrestricted/risky operations and invalid prices/fields", () => {
  for (const name of ["delete_record", "execute_sql", "send_quote", "mark_paid", "change_invoice", "move_job", "submit_hmrc"]) {
    assert.throws(() => parseTool(name, {}), /not supported/);
  }
  assert.throws(() => parseTool("add_job_cost", { id: 1, kind: "materials", description: "Boards", amount: -1 }));
  assert.throws(() => parseTool("update_job_cost", { id: 1, costId: 2, kind: "materials", category: "Travel" }), /Categories can only be changed for direct costs/);
  assert.doesNotThrow(() => parseTool("update_job_cost", { id: 1, costId: 2, kind: "direct", category: "Travel" }));
  assert.throws(() => parseTool("update_draft_quote", { id: 1, status: "sent" }));
  assert.throws(() => parseTool("create_draft_quote", { customerName: "", lineItems: [] }));
  assert.throws(() => parseTool("update_draft_quote", { id: 1, lineItems: [{ description: "", quantity: 1, unitPrice: 5 }] }));
  assert.throws(() => parseTool("update_draft_quote", { id: 1, lineItems: [{ description: "Work", quantity: "1", unitPrice: 5 }] }));
});
test("relative search windows use Europe/London calendar dates", () => {
  const afterLondonMidnight = new Date("2026-03-29T23:30:00.000Z");
  assert.deepEqual(relativeDateRange("today", afterLondonMidnight), { from: "2026-03-30", to: "2026-03-30" });
  assert.deepEqual(relativeDateRange("last_week", afterLondonMidnight), { from: "2026-03-23", to: "2026-03-29" });
  assert.deepEqual(relativeDateRange("next_month", afterLondonMidnight), { from: "2026-04-01", to: "2026-04-30" });
  assert.throws(() => parseTool("search_records", { recordTypes: ["job"], dateWindow: "tomorrow" }), /dateField/);
  assert.doesNotThrow(() => parseTool("search_records", {
    recordTypes: ["job"], dateField: "scheduledAt", dateWindow: "tomorrow",
  }));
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
  const conflicting: SessionState = {
    ...state, messages: [{ id: "current-turn", role: "user", content: "Add a note to that Job" }],
    selectedRecord: { type: "job", id: 8, label: "Another Job", confirmed: true, selectedAtRequestId: "previous-turn" },
  };
  assert.throws(() => assertActionTarget(conflicting, { ...action, input: { id: 8, note: "Wrong Job" } },
    "Add a note to that Job", { type: "job", id: 7 }, { id: 7 }), /will not guess/);
  conflicting.selectedRecord!.selectedAtRequestId = "current-turn";
  assert.doesNotThrow(() => assertActionTarget(conflicting, { ...action, input: { id: 8, note: "Explicit choice" } },
    "Use the second Job", { type: "job", id: 7 }, { id: 7 }));

  const costAction: Action = {
    id: "cost-edit", tool: "update_job_cost", title: "Correct cost",
    input: { id: 7, costId: 42, kind: "direct", amount: 45 }, status: "pending",
  };
  const costRead: Action = {
    id: "cost-read", tool: "read_job_costs", title: "Read Job costs",
    input: { id: 7 }, status: "succeeded",
    result: { text: "Synthetic cost list", data: { jobId: 7, items: [{ id: 42, kind: "direct", editable: true }] } },
  };
  assert.throws(() => assertActionTarget(state, costAction, "Change the delivery cost", { type: "page" }, null),
    /Read this Job's recorded costs/);
  assert.doesNotThrow(() => assertActionTarget({ ...state, actions: [costRead] }, costAction,
    "Change the delivery cost", { type: "page" }, null));
  assert.throws(() => assertActionTarget({
    ...state,
    actions: [{ ...costRead, result: { text: "Protected cost", data: { jobId: 7, items: [{ id: 42, kind: "direct", editable: false }] } } }],
  }, costAction, "Change the delivery cost", { type: "page" }, null), /not editable here/);
});
test("Phase 1.1: natural selection phrases resolve the intended record or offer named choices", () => {
  const now = new Date("2026-12-24T10:00:00Z");
  const list: RecordOption[] = [
    { type: "enquiry", id: 11, customerName: "Ollie Reed", project: "Fitted Wardrobe", location: "Leeds", createdAt: "2026-12-23T09:00:00Z", quoted: true, label: "Ollie Reed · E-11 · Fitted Wardrobe" },
    { type: "enquiry", id: 12, customerName: "Ollie Reed", project: "Garden Gates", location: "York", createdAt: "2026-12-10T09:00:00Z", quoted: false, label: "Ollie Reed · E-12 · Garden Gates" },
    { type: "enquiry", id: 13, customerName: "Ollie Reed", project: "Alcove Shelves", location: "Hull", createdAt: "2026-11-01T09:00:00Z", quoted: false, label: "Ollie Reed · E-13 · Alcove Shelves" },
  ];
  const pick = (text: string, options = list) => {
    const result = resolveSelection(text, options, "", now);
    return result?.kind === "one" ? result.option.id : result?.kind === "many" ? result.options.map(o => o.id) : undefined;
  };
  assert.equal(pick("The latest one"), 11);
  assert.equal(pick("The oldest one"), 13);
  assert.equal(pick("The second one"), 12);
  assert.equal(pick("The first one please"), 11);
  assert.deepEqual(pick("The last one"), [13, 11], "Ask when bottom of list and most recent differ");
  assert.equal(pick("The wardrobe job"), 11);
  assert.equal(pick("The wardrobe one"), 11);
  assert.equal(pick("Add a note to the gates job saying bring the hinges"), 12);
  assert.equal(pick("The one in York"), 12);
  assert.equal(pick("The one from yesterday"), 11);
  assert.equal(pick("The one we've already quoted for"), 11);
  assert.deepEqual(pick("The one we haven't quoted"), [12, 13]);
  assert.equal(pick("The kitchen one"), undefined, "Unlisted project is a new request");
  assert.equal(pick("Show me the latest enquiry"), undefined, "A new search is not a selection");
  assert.equal(pick("Has the customer from my latest enquiry paid their deposit?"), undefined);
  assert.equal(pick("Latest invoices"), undefined);
  assert.equal(pick("Add £20 for gates"), undefined, "A command is not a choice");
  assert.equal(pick("Add a note: order the second one"), undefined, "Dictated words are not a choice");
  assert.equal(pick("Yes", [{ ...list[0], matchQuality: "fuzzy" }]), undefined, "A bare yes needs a confirmation question");
  assert.equal(asksForChange("Find Ollie's job and add a note"), true);
  assert.equal(asksForChange("Has Ollie paid?"), false);
  assert.equal(asksForChange("What's the latest update on Ollie?"), false);
  assert.equal(asksForChange("Check Claire Henderson's enquiry"), false);
});
test("Realtime voice keeps provider credentials server-side and exposes one controlled action bridge", async () => {
  const update = buildRealtimeSessionUpdate() as any;
  const sessionConfig = buildRealtimeSessionConfig() as any;
  assert.equal(sessionConfig.type, "realtime");
  assert.equal(sessionConfig.model, "gpt-realtime-2.1");
  assert.equal(update.session.tool_choice, "auto");
  assert.deepEqual(update.session.output_modalities, ["audio"]);
  assert.equal(update.session.audio.input.turn_detection.type, "semantic_vad");
  assert.equal(update.session.audio.input.turn_detection.eagerness, "low");
  assert.equal(update.session.audio.input.turn_detection.interrupt_response, true);
  assert.deepEqual(update.session.audio.input.noise_reduction, { type: "near_field" });
  assert.equal(update.session.audio.output.voice, "ballad");
  const pushToTalkConfig = buildRealtimeSessionConfig({
    voiceInputMode: "push_to_talk",
    microphonePlacement: "far_field",
    realtimeVoice: "cedar",
  }) as any;
  assert.deepEqual(pushToTalkConfig.audio.input.noise_reduction, { type: "far_field" });
  assert.equal(pushToTalkConfig.audio.input.turn_detection, null);
  assert.equal(pushToTalkConfig.audio.output.voice, "cedar");
  assert.equal(buildRealtimeSessionConfig({
    voiceInputMode: "hands_free",
    microphonePlacement: "near_field",
    realtimeVoice: "marin",
  }).audio.output.voice, "marin");
  assert.match(sessionConfig.instructions, /British English with recognizably southern English pronunciation/);
  assert.match(sessionConfig.instructions, /ordinary conversation directly without calling a tool/i);
  assert.match(sessionConfig.instructions, /Use the WorkRate tool only for current business information or requested business actions/i);
  assert.match(sessionConfig.instructions, /A write tool only prepares an approval proposal/i);
  assert.match(sessionConfig.instructions, /Silently discard empty, noise-only, and meaningless audio/i);
  assert.match(sessionConfig.instructions, /ambiguous hands-free audio/);
  assert.match(sessionConfig.instructions, /Speak as I\/me\/my/);
  assert.match(sessionConfig.instructions, /Never describe WorkRate as a separate person or actor/);
  assert.equal(update.session.tools.length, 1);
  assert.equal(update.session.tools[0].name, "submit_workrate_turn");
  assert.equal(Object.hasOwn(update.session.tools[0], "strict"), false);
  assert.deepEqual(update.session.tools[0].parameters, {
    type: "object",
    properties: { text: { type: "string", minLength: 1, maxLength: 12000 } },
    required: ["text"],
    additionalProperties: false,
  });

  const sdpOffer = "v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";
  assert.equal(parseRealtimeSdpOffer(sdpOffer), sdpOffer);
  let requestUrl = "";
  let receivedRequest: Request | undefined;
  let receivedForm: FormData | undefined;
  const result = await createRealtimeCall(sdpOffer, async (input, init) => {
    requestUrl = String(input);
    assert.equal(new Headers(init?.headers).has("content-type"), false, "multipart Content-Type must be generated by fetch");
    receivedRequest = new Request(requestUrl, init);
    receivedForm = await receivedRequest.formData();
    return new Response("synthetic-answer-sdp", {
      status: 201, headers: { location: "https://api.openai.com/v1/realtime/calls/synthetic-call" },
    });
  }, "synthetic-server-key");
  assert.equal(result.callId, "synthetic-call");
  assert.equal(result.answerSdp, "synthetic-answer-sdp");
  assert.equal(new URL(requestUrl).pathname, "/v1/realtime/calls");
  assert.equal(new URL(requestUrl).search, "");
  assert.equal(receivedRequest?.method, "POST");
  assert.equal(receivedRequest?.headers.get("authorization"), "Bearer synthetic-server-key");
  assert.equal(receivedRequest?.headers.get("accept"), "application/sdp");
  assert.match(receivedRequest?.headers.get("content-type") ?? "", /^multipart\/form-data; boundary=/);
  assert.ok(receivedForm);
  const sdp = receivedForm.get("sdp");
  const session = receivedForm.get("session");
  assert.equal(typeof sdp, "string");
  assert.equal(sdp, sdpOffer);
  assert.equal(typeof session, "string");
  const serializedSession = JSON.parse(session);
  assert.equal(serializedSession.type, "realtime");
  assert.equal(serializedSession.model, "gpt-realtime-2.1");
  assert.equal(serializedSession.audio.output.voice, "ballad");
  assert.match(serializedSession.instructions, /British English with recognizably southern English pronunciation/);
  assert.match(serializedSession.instructions, /If greeted, reply in first person/);
  assert.equal(serializedSession.tools[0].name, "submit_workrate_turn");
  assert.equal(Object.hasOwn(serializedSession.tools[0], "strict"), false);
  assert.deepEqual(serializedSession.tools[0].parameters, {
    type: "object",
    properties: { text: { type: "string", minLength: 1, maxLength: 12000 } },
    required: ["text"],
    additionalProperties: false,
  });
  assert.equal(JSON.stringify(result).includes("synthetic-server-key"), false);
});

test("Realtime SDP validation rejects invalid offers before calling the provider", async () => {
  let fetchCalls = 0;
  for (const invalidOffer of [undefined, null, 42, "", "v=1\r\n", " \r\nv=0\r\n", "x".repeat(200_001)]) {
    await assert.rejects(
      createRealtimeCall(invalidOffer, async () => {
        fetchCalls += 1;
        return new Response();
      }, "synthetic-server-key"),
      (error: unknown) => error instanceof AssistantError && error.status === 400,
    );
  }
  assert.equal(fetchCalls, 0);
});

test("Realtime provider failures become safe 502s with sanitized diagnostics", async () => {
  const sdpOffer = "v=0\r\no=- private-offer-data\r\n";
  let receivedRequest: Request | undefined;
  let receivedForm: FormData | undefined;
  let thrown: unknown;
  try {
    await createRealtimeCall(sdpOffer, async (input, init) => {
      receivedRequest = new Request(input, init);
      receivedForm = await receivedRequest.formData();
      return Response.json({
        error: {
          type: "invalid_request_error",
          code: "invalid_sdp",
          message: "Rejected key sk-proj-123456789abcdef; Authorization: Bearer do-not-log; " + sdpOffer,
        },
      }, { status: 400 });
    }, "synthetic-server-key");
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof AssistantError);
  assert.equal(thrown.status, 502);
  assert.equal(thrown.message, "OpenAI Realtime could not start the voice session. Try again or continue by text.");
  assert.deepEqual(thrown.providerDiagnostics, {
    upstreamHttpStatus: 400,
    openaiErrorType: "invalid_request_error",
    openaiErrorCode: "invalid_sdp",
    openaiErrorMessage: "Rejected key [REDACTED]; Authorization: Bearer [REDACTED]; [SDP REDACTED]",
  });
  assert.equal(JSON.stringify(thrown.providerDiagnostics).includes("do-not-log"), false);
  assert.equal(JSON.stringify(thrown.providerDiagnostics).includes("raw-sdp"), false);
  assert.equal(JSON.stringify(thrown.providerDiagnostics).includes("private-offer-data"), false);
  assert.equal(receivedForm?.get("sdp"), sdpOffer);
  assert.equal(receivedRequest?.headers.get("authorization"), "Bearer synthetic-server-key");
});

// Snapshots keep only registered company-logo references; external URLs are intentionally dropped.
const syntheticLogoUrl = "/api/company-logos/00000000-0000-4000-8000-000000000001";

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
      ai_calls: aiCallsTable,
      enquiry_messages: enquiryMessagesTable,
      enquiry_attachments: enquiryAttachmentsTable,
      concept_visuals: conceptVisualsTable,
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
    await pool.query(await readFile(path.resolve(apiDir, "../../lib/db/drizzle/0026_calendar_events.sql"), "utf8"));
    await pool.query(await readFile(path.resolve(apiDir, "../../lib/db/drizzle/0027_assistant_voice_preferences.sql"), "utf8"));
    await pool.query(await readFile(path.resolve(apiDir, "../../lib/db/drizzle/0028_company_logo_ownership_and_restoration.sql"), "utf8"));
    await pool.query(await readFile(path.resolve(apiDir, "../../lib/db/drizzle/0029_document_logo_restoration_previews.sql"), "utf8"));
    await db.insert(companiesTable).values([
      { ownerUserId: "owner-a", name: "Synthetic A", address: "1 Test Road", email: "office@example.test", phone: "020 0000 0000",
        logoUrl: syntheticLogoUrl, documentMode: "custom", brandColourPrimary: "#123456",
        brandColourSecondary: "#abcdef", companyRegNumber: "12345678", vatNumber: "GB123456789" },
      { ownerUserId: "owner-b", name: "Synthetic B" }, { ownerUserId: "unpaid", name: "Unpaid Synthetic" },
    ]);
    const app = express(); app.use(express.json()); app.use("/api/assistant", assistantRouter); app.use("/api/quotes", manualQuotesRouter); app.use("/api", quotesRouter); app.use("/api", lifecycleRouter); app.use("/api", invoicesRouter); app.use("/api", jobsRouter); app.use("/api", calendarRouter);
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
    const apiRequest = async (url: string, method = "GET", body?: unknown, owner = "owner-a") => {
      const res = await fetch(`http://127.0.0.1:${address.port}/api${url}`, {
        method, headers: { "content-type": "application/json", "x-test-owner": owner },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: await res.json() };
    };
    const readQuoteThroughEditorApi = async (quoteId: number) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/quotes/${quoteId}`, {
        headers: { "x-test-owner": "owner-a" },
      });
      return { status: response.status, body: await response.json() };
    };
    const createId = randomUUID();
    const created = await request("/sessions", "POST", { requestId: createId });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.id as string;
    const rejectedSdp = await request(`/sessions/${id}/realtime`, "POST", {
      requestId: randomUUID(),
      offerSdp: "not-an-sdp-offer",
      context: { type: "page", page: "/assistant" },
    });
    assert.equal(rejectedSdp.status, 400);
    assert.equal(rejectedSdp.body.error, "The browser did not provide a valid SDP offer. Restart voice and try again.");
    const turn = async (text: string, tool: string | null, input?: Record<string, unknown>, context: Record<string, unknown> = { type: "page", page: "/dashboard" }, requestId = randomUUID(), reply?: string) => {
      plannedTurns.push({ reply: reply ?? (tool ? "Here are the details." : "Which record do you mean?"), tool, input });
      return request(`/sessions/${id}/messages`, "POST", { requestId, text, context });
    };
    const approve = (actionId: string, input?: Record<string, unknown>) => request(`/sessions/${id}/actions/${actionId}`, "POST", { decision: "approve", input });
    const quoteInput = {
      customerName: "Synthetic Customer", projectDescription: "Wardrobes",
      lineItems: [{ description: "Wardrobes", quantity: 1, unit: "item", unitPrice: 900 }], vatRate: 20, depositType: "none",
    };
    let quoteId = 0; let enquiryId = 0; let jobId = 0;
    await t.test("voice reply preference defaults off and persists per authenticated owner", async () => {
      const initial = await request("/preferences/voice");
      assert.equal(initial.status, 200);
      assert.equal(initial.body.voiceRepliesEnabled, false);
      const enabled = await request("/preferences/voice", "PATCH", {
        voiceRepliesEnabled: true,
      });
      assert.equal(enabled.body.voiceRepliesEnabled, true);
      assert.deepEqual((await request("/preferences/voice")).body, enabled.body);
      const otherOwnerPreference = await request("/preferences/voice", "GET", undefined, "owner-b");
      assert.equal(otherOwnerPreference.body.voiceRepliesEnabled, false);
      const disabled = await request("/preferences/voice", "PATCH", { voiceRepliesEnabled: false });
      assert.equal(disabled.body.voiceRepliesEnabled, false);
    });
    await t.test("authentication, owner-scoped session access and idempotent creation", async () => {
      assert.equal((await request("/sessions", "GET", undefined, "")).status, 401);
      assert.equal((await request(`/sessions/${id}`, "GET", undefined, "owner-b")).status, 404);
      assert.equal((await request("/sessions", "POST", { requestId: createId })).body.id, id);
      assert.equal((await request("/sessions")).body.length, 1);
    });
    await t.test("a draft enquiry is a proposal until approved and retry creates only one", async () => {
      const res = await turn("Create an enquiry for Synthetic Customer", "create_enquiry", { customerName: "Synthetic Customer", location: "Test Town", description: "Wardrobes" });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.match(res.body.actions.at(-1).preview, /Synthetic Customer: Wardrobes, in Test Town/);
      assert.equal(Number((await pool.query("select count(*) from enquiries")).rows[0].count), 0);
      const action = res.body.actions.at(-1);
      const results = await Promise.all([approve(action.id), approve(action.id)]);
      assert.equal(results[0].status, 200);
      assert.match(results[0].body.actions.at(-1).result.text, /^I've created an enquiry for Synthetic Customer\./);
      const rows = (await pool.query("select * from enquiries")).rows;
      assert.equal(rows.length, 1); enquiryId = rows[0].id;
      assert.equal(rows[0].owner_user_id, "owner-a");
    });
    await t.test("manual quote uses existing columns, requires approval and reopens in editor format", async () => {
      const res = await turn("Create a quote for Synthetic Customer", "create_draft_quote", quoteInput);
      const action = res.body.actions.at(-1);
      assert.match(action.preview, /Synthetic Customer/);
      assert.match(action.preview, /Wardrobes/);
      assert.match(action.preview, /£900\.00/);
      assert.match(action.preview, /VAT 20%/);
      assert.equal(Number((await pool.query("select count(*) from quotes")).rows[0].count), 0);
      const approved = await approve(action.id);
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      const [row] = (await pool.query("select * from quotes")).rows;
      quoteId = row.id; assert.equal(row.enquiry_id, null);
      assert.equal(row.total_with_vat, "1080.00");
      assert.equal(JSON.parse(row.line_items)[0].description, "Wardrobes");
      assert.equal(approved.body.actions.at(-1).result.href, `/quotes/manual/${quoteId}`);
      assert.equal(approved.body.selectedRecord.type, "quote");
      assert.equal(approved.body.selectedRecord.id, quoteId);
      assert.match(approved.body.actions.at(-1).result.text, /^I've saved a draft quote for Synthetic Customer\./);
      const branding = JSON.parse(row.branding_snapshot);
      assert.equal(branding.manualQuoteDetails.customerName, quoteInput.customerName);
      assert.equal(branding.name, "Synthetic A");
      assert.equal(branding.logoUrl, syntheticLogoUrl);
      assert.equal(branding.brandColourPrimary, "#123456");
      assert.equal(JSON.parse(approved.body.actions.at(-1).result.text.split("\n\n").at(-1)).brandingIdentity.name, "Synthetic A");
    });
    await t.test("draft capture updates the same quote, corrects measurements and deduplicates reconnects", async () => {
      assert.equal((await request(`/sessions/${id}/capture`, "PATCH", { enabled: true, quoteId })).status, 200);
      const first = await turn("Width 2400 mm", "update_draft_quote", { id: quoteId, measurements: [{ label: "Width", value: 2400, unit: "mm", source: "2400 mm" }] });
      assert.equal(first.status, 200, JSON.stringify(first.body)); assert.equal(first.body.activeQuoteId, quoteId);
      assert.match(first.body.messages.at(-1).content, /^I've saved the draft quote\./);
      const requestId = randomUUID();
      const second = await turn("Actually width 2460 mm", "update_draft_quote", { id: quoteId, measurements: [{ label: "Width", value: 2460, unit: "mm", source: "2460 mm" }] }, { type: "page" }, requestId);
      assert.equal(second.status, 200, JSON.stringify(second.body));
      const before = calls.plan;
      const retry = await request(`/sessions/${id}/messages`, "POST", { requestId, text: "Actually width 2460 mm", context: { type: "page" } });
      assert.equal(retry.status, 200); assert.equal(calls.plan, before);
      const rows = (await pool.query("select * from quotes")).rows;
      assert.equal(rows.length, 1); assert.ok(rows[0].notes.includes("2460 mm")); assert.ok(!rows[0].notes.includes("2400 mm"));
      assert.equal(JSON.parse(rows[0].branding_snapshot).manualQuoteDetails.assistantMeasurements[0].value, 2460);
      assert.equal(hasBrandingSnapshot(rows[0].branding_snapshot), true, "captured details must coexist with the shared company branding snapshot");
      assert.equal(JSON.parse(rows[0].branding_snapshot).logoUrl, syntheticLogoUrl);
      await request(`/sessions/${id}/capture`, "PATCH", { enabled: false });
    });
    await t.test("current quote context supplies persisted data and edited items require approval", async () => {
      const res = await turn("Change the wardrobes price to 1000", "update_draft_quote", { id: quoteId, lineItems: [{ description: "Wardrobes", quantity: 1, unit: "item", unitPrice: 1000 }] }, { type: "quote", id: quoteId, page: `/quotes/manual/${quoteId}` });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.match(res.body.actions.at(-1).preview, /Synthetic Customer's draft quote/);
      assert.match(res.body.actions.at(-1).preview, /Wardrobes: 1 item × £1000\.00/);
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
      const contextual = await turn("Change that quote", "update_draft_quote", { id: quoteId, notes: "Wrong target" });
      assert.equal(contextual.status, 200);
      assert.equal(contextual.body.actions.at(-1).status, "pending");
      assert.equal((await pool.query("select notes from quotes where id=$1", [quoteId])).rows[0].notes, "Newer editor value");
    });
    await t.test("enquiry-generated quote creation uses the shared quote draft insert and company identity", async () => {
      const [enquiry] = await db.insert(enquiriesTable).values({
        ownerUserId: "owner-a", customerName: "Enquiry Branding Customer", projectType: "Gate replacement",
        location: "Test Village", description: "Replace one garden gate",
      }).returning();
      setGeneratedQuoteData({
        projectDescription: "Replace one garden gate",
        materialsAllowance: 400, labourAllowance: 250, notes: "Synthetic enquiry notes", assumptions: "",
      });
      const previousApiKey = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = "test-only-no-network";
      try {
        const generated = await apiRequest(`/enquiries/${enquiry.id}/quote`, "POST");
        assert.equal(generated.status, 201, JSON.stringify(generated.body));
        const id = generated.body.id as number;
        const [row] = (await pool!.query("SELECT * FROM quotes WHERE id=$1", [id])).rows;
        assert.equal(row.enquiry_id, enquiry.id);
        assert.equal(row.project_description, "Replace one garden gate");
        const branding = JSON.parse(row.branding_snapshot);
        assert.equal(branding.name, "Synthetic A");
        assert.equal(branding.logoUrl, syntheticLogoUrl);
        assert.equal(branding.vatNumber, "GB123456789");
        const reopened = await apiRequest(`/enquiries/${enquiry.id}/quote`);
        assert.equal(reopened.status, 200);
        assert.equal(reopened.body.id, id);
        assert.equal(reopened.body.projectDescription, row.project_description);
      } finally {
        if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = previousApiKey;
      }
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
      assert.match((await request(`/sessions/${id}`)).body.actions.at(-1).result.text, /^I've added the note to Synthetic Customer's Job J-\d+\./);
      const cost = await turn(`Add £340 materials to job ${jobId}`, "add_job_cost", { id: jobId, kind: "materials", description: "Boards", amount: 340 }, { type: "job", id: jobId });
      assert.equal((await pool.query("select count(*) from job_material_usages")).rows[0].count, "0");
      const costAction = cost.body.actions.at(-1);
      const costApprovals = await Promise.all([approve(costAction.id), approve(costAction.id)]);
      const rows = (await pool.query("select * from job_material_usages")).rows;
      assert.equal(rows.length, 1); assert.equal(rows[0].actual_cost, "340.00"); assert.equal(rows[0].owner_user_id, "owner-a");
      const costResult = JSON.parse(costApprovals[0].body.actions.at(-1).result.text.split("\n\n").at(-1));
      const correction = await turn("Actually make that £360", "update_job_cost", {
        id: jobId, costId: costResult.items[0].id, kind: "materials", amount: 360,
      }, { type: "job", id: jobId });
      assert.equal(correction.status, 200, JSON.stringify(correction.body));
      assert.equal((await pool.query("select actual_cost from job_material_usages where id=$1", [costResult.items[0].id])).rows[0].actual_cost, "340.00");
      await Promise.all([approve(correction.body.actions.at(-1).id), approve(correction.body.actions.at(-1).id)]);
      const corrected = await pool.query("select actual_cost from job_material_usages where job_id=$1", [jobId]);
      assert.equal(corrected.rows.length, 1);
      assert.equal(corrected.rows[0].actual_cost, "360.00");

      const [companyA] = await db.select({ id: companiesTable.id }).from(companiesTable)
        .where(eq(companiesTable.ownerUserId, "owner-a")).limit(1);
      const [costEditingJob] = await db.insert(jobsTable).values({
        ownerUserId: "owner-a", customerName: "Synthetic Cost Editor", projectType: "Kitchen",
      }).returning();
      const [firstManualDirect, secondManualDirect] = await db.insert(jobOtherDirectCostsTable).values([
        {
          jobId: costEditingJob.id, companyId: companyA.id, ownerUserId: "owner-a", description: "Delivery", category: "Transport",
          actualCost: "20.00", sourceType: "manual", confirmationState: "confirmed",
          confirmedByUserId: "owner-a", createdByUserId: "owner-a", updatedByUserId: "owner-a",
        },
        {
          jobId: costEditingJob.id, companyId: companyA.id, ownerUserId: "owner-a", description: "Delivery", category: "Transport",
          actualCost: "35.00", sourceType: "manual", confirmationState: "confirmed",
          confirmedByUserId: "owner-a", createdByUserId: "owner-a", updatedByUserId: "owner-a",
        },
      ]).returning();
      const costList = await db.transaction(tx => executeTool(tx, "owner-a", "read_job_costs", { id: costEditingJob.id }));
      const listedCosts = (costList.data as { items: Array<{ id: number; kind: string; editable: boolean }> }).items;
      assert.ok(listedCosts.some(item => item.id === secondManualDirect.id && item.kind === "direct" && item.editable));
      assert.match(costList.text, new RegExp(`Cost #${secondManualDirect.id} \\(direct\\): Delivery, £35\\.00`));
      plannedTurns.push(
        { reply: "Reading the recorded costs.", tool: "read_job_costs", input: { id: costEditingJob.id } },
        { reply: "Preparing the correction.", tool: "update_job_cost", input: {
          id: costEditingJob.id, costId: secondManualDirect.id, kind: "direct",
          description: "Parking", amount: 42.5, category: "Travel",
        } },
      );
      const directProposal = await request(`/sessions/${id}/messages`, "POST", {
        requestId: randomUUID(), text: "Change the £35 Delivery cost to Parking for £42.50 and category Travel",
        context: { type: "job", id: costEditingJob.id, page: `/jobs/${costEditingJob.id}` },
      });
      assert.equal(directProposal.status, 200, JSON.stringify(directProposal.body));
      const proposedDirect = directProposal.body.actions.at(-1);
      assert.equal(proposedDirect.status, "pending");
      assert.match(directProposal.body.messages.at(-1).content, /I've prepared this change for your approval:.*Nothing has changed yet/);
      assert.match(proposedDirect.preview, new RegExp(`Synthetic Cost Editor's Job J-${costEditingJob.id}`));
      assert.match(proposedDirect.preview, new RegExp(`cost #${secondManualDirect.id}`));
      assert.match(proposedDirect.preview, /Delivery to Parking; amount £35\.00 to £42\.50; category Transport to Travel/);
      assert.equal((await pool.query("select actual_cost, description, category from job_other_direct_costs where id=$1", [secondManualDirect.id])).rows[0].actual_cost, "35.00",
        "a proposed correction does not edit the cost before approval");
      const directApproved = await approve(proposedDirect.id);
      assert.equal(directApproved.body.actions.at(-1).status, "succeeded");
      assert.match(directApproved.body.actions.at(-1).result.text, /I've updated cost #\d+ on Synthetic Cost Editor's Job J-\d+/);
      const [updatedDirect] = (await pool.query(
        "select description, actual_cost, category from job_other_direct_costs where id=$1", [secondManualDirect.id],
      )).rows;
      assert.deepEqual(updatedDirect, { description: "Parking", actual_cost: "42.50", category: "Travel" });
      assert.equal((await pool.query("select actual_cost, category from job_other_direct_costs where id=$1", [firstManualDirect.id])).rows[0].actual_cost, "20.00",
        "the similarly named first cost remains unchanged");
      const [directAudit] = (await pool.query(
        "select before_data, after_data from finance_audit_events where entity_id=$1 and action='corrected_confirmed'", [secondManualDirect.id],
      )).rows;
      assert.equal(directAudit.before_data.category, "Transport");
      assert.equal(directAudit.after_data.category, "Travel");
      assert.equal(directAudit.before_data.actualCost, "35.00");
      assert.equal(directAudit.after_data.actualCost, "42.50");

      const [manualLabour] = await db.insert(jobLabourEntriesTable).values({
        jobId: costEditingJob.id, companyId: companyA.id, ownerUserId: "owner-a", entryType: "Fitting labour",
        actualCost: "250.00", actualHours: "10.00", hourlyCost: "25.0000", sourceType: "manual",
        confirmationState: "confirmed", confirmedByUserId: "owner-a",
        createdByUserId: "owner-a", updatedByUserId: "owner-a",
      }).returning();
      plannedTurns.push(
        { reply: "Reading the recorded costs.", tool: "read_job_costs", input: { id: costEditingJob.id } },
        { reply: "Preparing the correction.", tool: "update_job_cost", input: {
          id: costEditingJob.id, costId: manualLabour.id, kind: "labour", description: "Installation labour", amount: 275,
        } },
      );
      const labourProposal = await request(`/sessions/${id}/messages`, "POST", {
        requestId: randomUUID(), text: "Correct the existing Fitting labour cost to Installation labour at £275",
        context: { type: "job", id: costEditingJob.id, page: `/jobs/${costEditingJob.id}` },
      });
      assert.equal(labourProposal.body.actions.at(-1).status, "pending");
      assert.match(labourProposal.body.actions.at(-1).preview, new RegExp(`cost #${manualLabour.id}`));
      const labourApproved = await approve(labourProposal.body.actions.at(-1).id);
      assert.equal(labourApproved.body.actions.at(-1).status, "succeeded");
      assert.match(labourApproved.body.actions.at(-1).result.text, /I've updated cost #\d+/);
      const [updatedLabour] = (await pool.query(
        "select entry_type, actual_cost from job_labour_entries where id=$1", [manualLabour.id],
      )).rows;
      assert.deepEqual(updatedLabour, { entry_type: "Installation labour", actual_cost: "275.00" });

      const [evidenceLinkedCost] = await db.insert(jobOtherDirectCostsTable).values({
        jobId: costEditingJob.id, companyId: companyA.id, ownerUserId: "owner-a", description: "Receipt-backed timber",
        category: "Materials", actualCost: "90.00", sourceType: "receipt", sourceReceiptId: 999,
        confirmationState: "confirmed", confirmedByUserId: "owner-a",
        createdByUserId: "owner-a", updatedByUserId: "owner-a",
      }).returning();
      const protectedCostList = await db.transaction(tx => executeTool(tx, "owner-a", "read_job_costs", { id: costEditingJob.id }));
      const protectedItem = (protectedCostList.data as { items: Array<{ id: number; editable: boolean; hasReceipt: boolean }> }).items
        .find(item => item.id === evidenceLinkedCost.id);
      assert.ok(protectedItem);
      assert.equal(protectedItem.editable, false);
      assert.equal(protectedItem.hasReceipt, true);
      await assert.rejects(db.transaction(tx => executeTool(tx, "owner-a", "update_job_cost", {
        id: costEditingJob.id, costId: evidenceLinkedCost.id, kind: "direct", amount: 100,
      })), /linked to financial evidence/);
      assert.equal((await pool.query("select actual_cost from job_other_direct_costs where id=$1", [evidenceLinkedCost.id])).rows[0].actual_cost, "90.00");

      await assert.rejects(db.transaction(tx => executeTool(tx, "owner-b", "update_job_cost", {
        id: jobId, costId: costResult.items[0].id, kind: "materials", amount: 500,
      })), /not found/);
      await pool.query("UPDATE jobs SET final_amount_charged='500.00' WHERE id=$1", [jobId]);
      const profitability = await db.transaction(tx => executeTool(tx, "owner-a", "read_job_profitability", { id: jobId }));
      assert.match(profitability.text, /£140\.00 gross profit/);
      const insights = await db.transaction(tx => executeTool(tx, "owner-a", "read_business_insights", {}));
      assert.match(insights.text, /£360\.00/);
      const supplierHistory = await db.transaction(tx => executeTool(tx, "owner-a", "read_supplier_price_history", { query: "Boards" }));
      assert.match(supplierHistory.text, /historic confirmed cost records/);
      await pool.query("UPDATE jobs SET final_amount_charged=NULL WHERE id=$1", [jobId]);
      await assert.rejects(db.transaction(tx => executeTool(tx, "owner-b", "add_job_note", { id: jobId, note: "Forbidden" })), /not found/);
    });
    await t.test("calendar create, retry, update, reschedule, Job linking and tenant isolation", async () => {
      const eventCountBeforeClarification = Number((await pool.query("SELECT count(*) FROM calendar_events")).rows[0].count);
      const actionCountBeforeClarification = (await request(`/sessions/${id}`)).body.actions.length;
      plannedTurns.push({ reply: "What time should I book that for?", tool: null });
      const ambiguous = await request(`/sessions/${id}/messages`, "POST", {
        requestId: randomUUID(), text: "Book James in Tuesday", context: { type: "page", page: "/schedule" },
      });
      assert.equal(ambiguous.status, 200);
      assert.equal(ambiguous.body.actions.length, actionCountBeforeClarification);
      assert.match(ambiguous.body.messages.at(-1).content, /What time/);
      assert.equal(Number((await pool.query("SELECT count(*) FROM calendar_events")).rows[0].count), eventCountBeforeClarification);

      const start = new Date(Date.now() + 24 * 60 * 60_000);
      start.setMinutes(0, 0, 0);
      const end = new Date(start.getTime() + 60 * 60_000);
      const rescheduledStart = new Date(start.getTime() + 48 * 60 * 60_000);
      const rescheduledEnd = new Date(end.getTime() + 48 * 60 * 60_000);
      const input = {
        customerName: "Synthetic Customer", title: "Garage Gates fitting", eventType: "installation",
        startsAt: start.toISOString(), endsAt: end.toISOString(), jobId, location: "Watford",
        notes: "Bring the hinges", idempotencyKey: randomUUID(),
      };
      const [first, retry] = await Promise.all([
        apiRequest("/calendar/events", "POST", input),
        apiRequest("/calendar/events", "POST", input),
      ]);
      assert.ok([200, 201].includes(first.status), JSON.stringify(first.body));
      assert.equal(retry.body.id, first.body.id);
      assert.equal(first.body.jobId, jobId);
      assert.equal(first.body.location, "Watford");
      const conflicting = await apiRequest("/calendar/events", "POST", { ...input, title: "Different event" });
      assert.equal(conflicting.status, 409);
      const moved = await apiRequest(`/calendar/events/${first.body.id}`, "PATCH", {
        startsAt: rescheduledStart.toISOString(), endsAt: rescheduledEnd.toISOString(), notes: "Bring the new hinges",
      });
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
      assert.equal(new Date(moved.body.startsAt).getTime(), rescheduledStart.getTime());
      assert.equal(moved.body.jobId, jobId);
      const completed = await apiRequest(`/calendar/events/${first.body.id}`, "PATCH", { status: "completed" });
      assert.equal(completed.body.status, "completed");
      assert.equal((await apiRequest(`/calendar/events/${first.body.id}`, "GET", undefined, "owner-b")).status, 404);
      const query = new URLSearchParams({
        from: new Date(rescheduledStart.getTime() - 60 * 60_000).toISOString(),
        to: new Date(rescheduledEnd.getTime() + 60 * 60_000).toISOString(),
      });
      const ownedEvents = await apiRequest(`/calendar/events?${query}`, "GET", undefined, "owner-a");
      const foreignEvents = await apiRequest(`/calendar/events?${query}`, "GET", undefined, "owner-b");
      assert.ok(ownedEvents.body.some((event: { id: number }) => event.id === first.body.id));
      assert.ok(!foreignEvents.body.some((event: { id: number }) => event.id === first.body.id));
    });
    await t.test("voice turns retain the starting Job, require approval and deduplicate tool retries", async () => {
      await request("/preferences/voice", "PATCH", { voiceRepliesEnabled: true });
      const createdVoiceSession = await request("/sessions", "POST", { requestId: randomUUID() });
      const voiceSessionId = createdVoiceSession.body.id as string;
      const context = { type: "job" as const, id: jobId, page: `/jobs/${jobId}` };
      const requestId = randomUUID();
      await reserveRealtimeCall("owner-a", voiceSessionId, requestId, context, { inputMode: "push_to_talk" });
      await activateRealtimeCall("owner-a", voiceSessionId, requestId, "synthetic-call-id");
      const routeTurnId = randomUUID();
      const plansBeforeRouteTurn = calls.plan;
      plannedTurns.push({ reply: "This synthetic Job is active.", tool: null });
      const routeTurn = await request(`/sessions/${voiceSessionId}/realtime/turns`, "POST", {
        callId: "synthetic-call-id", toolCallId: "route-turn-1", turnId: routeTurnId,
        text: "Tell me about this job.", context,
      });
      const routeRetry = await request(`/sessions/${voiceSessionId}/realtime/turns`, "POST", {
        callId: "synthetic-call-id", toolCallId: "route-turn-retry", turnId: routeTurnId,
        text: "Tell me about this job.", context,
      });
      assert.equal(routeTurn.status, 200, JSON.stringify(routeTurn.body));
      assert.equal(routeRetry.status, 200, JSON.stringify(routeRetry.body));
      assert.equal(calls.plan, plansBeforeRouteTurn + 1, "stable turn IDs deduplicate route retries with new provider call IDs");
      assert.doesNotMatch(routeRetry.body.reply, /already being processed|already submitted/i);
      const proposalTurnId = randomUUID();
      plannedTurns.push({ reply: "The Garage Gates job has £360 recorded costs.", tool: null });
      const firstTurn = await processRealtimeTurn("owner-a", voiceSessionId, {
        callId: "synthetic-call-id", toolCallId: "read-costs-1",
        text: "How much have I spent on this Job?",
        context,
      });
      assert.match(firstTurn.reply, /£360/);
      plannedTurns.push({
        reply: "Prepared £35 hinges on this Job.", tool: "add_job_cost",
        input: { id: jobId, items: [{ kind: "materials", description: "Hinges", amount: 35 }] },
      });
      const followUp = await processRealtimeTurn("owner-a", voiceSessionId, {
        callId: "synthetic-call-id", toolCallId: "add-hinges-1", turnId: proposalTurnId,
        text: "Add another £35 for hinges.",
        context: { type: "page", page: "/assistant" },
      });
      assert.equal(followUp.approvalRequired, true);
      assert.match(followUp.reply, /prepared this change for your approval.*Nothing has changed yet/i);
      const duplicateProposal = await processRealtimeTurn("owner-a", voiceSessionId, {
        callId: "synthetic-call-id", toolCallId: "add-hinges-retry", turnId: proposalTurnId,
        text: "Add another £35 for hinges.",
        context: { type: "page", page: "/assistant" },
      });
      assert.equal(duplicateProposal.session.actions.filter(action => action.tool === "add_job_cost").length, 1);
      const approvalTurn = {
        callId: "synthetic-call-id", toolCallId: "confirm-hinges-1", turnId: randomUUID(),
        text: "Yeah.",
        context: { type: "page" as const, page: "/assistant" },
      };
      const [approved, retriedApproval] = await Promise.all([
        processRealtimeTurn("owner-a", voiceSessionId, approvalTurn),
        processRealtimeTurn("owner-a", voiceSessionId, { ...approvalTurn, toolCallId: "confirm-hinges-retry" }),
      ]);
      assert.equal(approved.approvalRequired, false);
      assert.match(approved.reply, /I've added £35\.00 for Hinges to Synthetic Customer's Job J-\d+/);
      assert.equal(retriedApproval.approvalRequired, false);
      assert.equal(retriedApproval.session.actions.filter(action => action.tool === "add_job_cost").length, 1);
      const hingeRows = await pool.query("SELECT id FROM job_material_usages WHERE job_id=$1 AND name='Hinges'", [jobId]);
      assert.equal(hingeRows.rows.length, 1);
      await finishRealtimeCall("owner-a", voiceSessionId, requestId, "synthetic-call-id");
      await request("/preferences/voice", "PATCH", { voiceRepliesEnabled: false });
    });
    await t.test("concurrent voice retries return the saved result without a duplicate-submission warning", async () => {
      const createdVoiceSession = await request("/sessions", "POST", { requestId: randomUUID() });
      const voiceSessionId = createdVoiceSession.body.id as string;
      const context = { type: "job" as const, id: jobId, page: `/jobs/${jobId}` };
      const callRequestId = randomUUID();
      await reserveRealtimeCall("owner-a", voiceSessionId, callRequestId, context, { inputMode: "push_to_talk" });
      await activateRealtimeCall("owner-a", voiceSessionId, callRequestId, "synthetic-retry-call");

      let releaseProvider!: () => void;
      let providerStarted!: () => void;
      const providerGate = new Promise<void>(resolve => { releaseProvider = resolve; });
      const providerHasStarted = new Promise<void>(resolve => { providerStarted = resolve; });
      const plansBefore = calls.plan;
      const stableTurnId = randomUUID();
      plannedTurns.push({
        reply: "Prepared a £28 paint cost.", tool: "add_job_cost",
        input: { id: jobId, items: [{ kind: "materials", description: "Paint", amount: 28 }] },
        waitFor: providerGate,
        onStart: providerStarted,
      });

      const first = processRealtimeTurn("owner-a", voiceSessionId, {
        callId: "synthetic-retry-call", toolCallId: "first-tool-call", turnId: stableTurnId,
        text: "Add £28 for paint.", context,
      });
      await providerHasStarted;
      const duplicate = processRealtimeTurn("owner-a", voiceSessionId, {
        callId: "synthetic-retry-call", toolCallId: "retry-tool-call", turnId: stableTurnId,
        text: "Add £28 for paint.", context,
      });
      await new Promise(resolve => setTimeout(resolve, 30));
      releaseProvider();

      const [firstResult, duplicateResult] = await Promise.all([first, duplicate]);
      assert.equal(calls.plan, plansBefore + 1, "a duplicate tool call must not invoke the model again");
      assert.equal(firstResult.session.actions.filter(action => action.tool === "add_job_cost").length, 1);
      assert.equal(duplicateResult.session.actions.filter(action => action.tool === "add_job_cost").length, 1);
      assert.match(duplicateResult.reply, /prepared this change for your approval.*Nothing has changed yet/i);
      assert.doesNotMatch(duplicateResult.reply, /already been submitted|reload the conversation/i);
      await finishRealtimeCall("owner-a", voiceSessionId, callRequestId, "synthetic-retry-call");
    });
    await t.test("hands-free voice cannot approve or cancel background speech", async () => {
      const createdVoiceSession = await request("/sessions", "POST", { requestId: randomUUID() });
      const voiceSessionId = createdVoiceSession.body.id as string;
      const context = { type: "job" as const, id: jobId, page: `/jobs/${jobId}` };
      const requestId = randomUUID();
      await reserveRealtimeCall("owner-a", voiceSessionId, requestId, context, { inputMode: "hands_free" });
      await activateRealtimeCall("owner-a", voiceSessionId, requestId, "synthetic-handsfree-call");
      plannedTurns.push({
        reply: "Prepared a £19 parking cost.", tool: "add_job_cost",
        input: { id: jobId, items: [{ kind: "direct", description: "Parking", amount: 19 }] },
      });
      const proposed = await processRealtimeTurn("owner-a", voiceSessionId, {
        callId: "synthetic-handsfree-call", toolCallId: "handsfree-parking-1",
        text: "Add nineteen pounds for parking.",
        context,
      });
      assert.equal(proposed.session.actions.at(-1)?.status, "pending");
      const before = await pool.query("SELECT id FROM job_other_direct_costs WHERE job_id=$1 AND description='Parking'", [jobId]);
      const ambientApproval = await processRealtimeTurn("owner-a", voiceSessionId, {
        callId: "synthetic-handsfree-call", toolCallId: "handsfree-yes-1",
        text: "Yes, go ahead.",
        context,
      });
      assert.match(ambientApproval.reply, /haven't changed anything.*hands-free audio can't approve or cancel.*matching change card.*Approve or Cancel/i);
      assert.match(ambientApproval.reply, /Synthetic Customer's job \(J-\d+\)/i);
      assert.equal(ambientApproval.session.actions.at(-1)?.status, "pending");
      const ambientCancellation = await processRealtimeTurn("owner-a", voiceSessionId, {
        callId: "synthetic-handsfree-call", toolCallId: "handsfree-cancel-1",
        text: "No, cancel it.",
        context,
      });
      assert.match(ambientCancellation.reply, /haven't changed anything.*hands-free audio can't approve or cancel.*matching change card.*Approve or Cancel/i);
      assert.equal(ambientCancellation.session.actions.at(-1)?.status, "pending");
      const ambientOrdinalApproval = await processRealtimeTurn("owner-a", voiceSessionId, {
        callId: "synthetic-handsfree-call", toolCallId: "handsfree-ordinal-1",
        text: "Approve the first one.",
        context,
      });
      assert.match(ambientOrdinalApproval.reply, /haven't changed anything.*hands-free audio can't approve or cancel/i);
      assert.equal(ambientOrdinalApproval.session.actions.at(-1)?.status, "pending");
      const after = await pool.query("SELECT id FROM job_other_direct_costs WHERE job_id=$1 AND description='Parking'", [jobId]);
      assert.equal(after.rows.length, before.rows.length);
      await finishRealtimeCall("owner-a", voiceSessionId, requestId, "synthetic-handsfree-call");
    });
    await t.test("voice recovery handles stale starting/ending/active leases, protects genuinely active calls, rejects failed recovery and blocks delayed cleanup", async () => {
      await request("/preferences/voice", "PATCH", { voiceRepliesEnabled: true });
      const s1 = (await request("/sessions", "POST", { requestId: randomUUID() })).body.id as string;
      const s2 = (await request("/sessions", "POST", { requestId: randomUUID() })).body.id as string;
      const ownerBSession = (await request("/sessions", "POST", { requestId: randomUUID() }, "owner-b")).body.id as string;
      const pageContext = { type: "page" as const, page: "/dashboard" };
      const setVoiceCall = async (sessionId: string, voiceCall: SessionState["voiceCall"]) => {
        const [row] = await db.select().from(assistantSessionsTable).where(eq(assistantSessionsTable.id, sessionId)).limit(1);
        const next = { ...(row.state as SessionState), voiceCall };
        await db.update(assistantSessionsTable).set({ state: next }).where(eq(assistantSessionsTable.id, sessionId));
      };

      // 1. Fresh starting call blocks concurrent/other session with 409 + voiceConflict; stale starting auto-recovers.
      const baseTime = new Date("2026-12-22T12:00:00.000Z");
      const reqStart1 = randomUUID();
      await reserveRealtimeCall("owner-a", s1, reqStart1, pageContext, { now: () => baseTime });
      let conflictErr: unknown;
      try {
        await reserveRealtimeCall("owner-a", s2, randomUUID(), pageContext, { now: () => new Date(baseTime.getTime() + 10_000) });
      } catch (error) { conflictErr = error; }
      assert.ok(conflictErr instanceof AssistantError);
      assert.equal(conflictErr.status, 409);
      assert.equal(conflictErr.safeDetails?.voiceConflict?.status, "starting");
      assert.equal(conflictErr.safeDetails?.voiceConflict?.scope, "another_session");

      const reqAfterStaleStart = randomUUID();
      const staleStartRecovered = await reserveRealtimeCall("owner-a", s2, reqAfterStaleStart, pageContext, {
        now: () => new Date(baseTime.getTime() + VOICE_STARTING_STALE_MS + 1_000),
      });
      assert.equal(staleStartRecovered.voiceCall?.requestId, reqAfterStaleStart);
      assert.equal((await request(`/sessions/${s1}`)).body.voiceCall, undefined);
      // Delayed provider completion for the expired starting reservation cannot activate or touch the newer call.
      await assert.rejects(
        activateRealtimeCall("owner-a", s1, reqStart1, "call-late-orphan"),
        (err: unknown) => err instanceof AssistantError && err.status === 409,
      );
      assert.equal((await request(`/sessions/${s2}`)).body.voiceCall?.requestId, reqAfterStaleStart);
      await failRealtimeCallStart("owner-a", s2, reqAfterStaleStart);

      // 2. Genuinely active call with fresh heartbeat is never silently terminated; heartbeat refreshes lease.
      const activeReq = randomUUID();
      await reserveRealtimeCall("owner-a", s1, activeReq, pageContext, { now: () => baseTime });
      await activateRealtimeCall("owner-a", s1, activeReq, "call-live-1", () => baseTime);
      await heartbeatRealtimeCall("owner-a", s1, activeReq, "call-live-1", () => new Date(baseTime.getTime() + 20_000));
      let activeConflict: unknown;
      try {
        await reserveRealtimeCall("owner-a", s2, randomUUID(), pageContext, { now: () => new Date(baseTime.getTime() + 45_000) });
      } catch (error) { activeConflict = error; }
      assert.ok(activeConflict instanceof AssistantError);
      assert.equal(activeConflict.status, 409);
      assert.equal(activeConflict.safeDetails?.voiceConflict?.status, "active");
      assert.ok(activeConflict.safeDetails?.voiceConflict?.recoveryToken);

      // Cross-tenant recovery attempt using owner-a's recoveryToken cannot touch owner-a's session.
      const tokenA = activeConflict.safeDetails!.voiceConflict!.recoveryToken;
      const crossTenantResult = await recoverRealtimeCall("owner-b", ownerBSession, tokenA, randomUUID(), async () => {
        throw new Error("hangup must not be called for another owner's session");
      });
      assert.equal(crossTenantResult.alreadyRecovered, true);
      assert.equal((await request(`/sessions/${s1}`)).body.voiceCall?.providerCallId, "call-live-1");

      // 3. Missed heartbeats (e.g. suspended mobile browser) NEVER silently terminate an active call;
      //    server surfaces age + heartbeat staleness and requires explicit recovery confirmation.
      const hungUpIds: string[] = [];
      let missedHeartbeatConflict: unknown;
      try {
        await reserveRealtimeCall("owner-a", s2, randomUUID(), pageContext, {
          now: () => new Date(baseTime.getTime() + 20_000 + VOICE_ACTIVE_LEASE_STALE_MS + 1_000),
          hangup: async callId => { hungUpIds.push(callId); },
        });
      } catch (error) { missedHeartbeatConflict = error; }
      assert.ok(missedHeartbeatConflict instanceof AssistantError);
      assert.equal(missedHeartbeatConflict.status, 409);
      assert.equal(missedHeartbeatConflict.safeDetails?.voiceConflict?.status, "active");
      assert.ok((missedHeartbeatConflict.safeDetails?.voiceConflict?.lastHeartbeatAgeMs ?? 0) > VOICE_ACTIVE_LEASE_STALE_MS);
      assert.deepEqual(hungUpIds, []);
      assert.equal((await request(`/sessions/${s1}`)).body.voiceCall?.providerCallId, "call-live-1");
      // Explicit recovery confirmation ends call-live-1 cleanly.
      const explicitRecoverLive = await recoverRealtimeCall("owner-a", s2, tokenA, randomUUID(), async callId => {
        hungUpIds.push(callId);
      });
      assert.deepEqual(explicitRecoverLive, { recovered: true, alreadyRecovered: false });
      assert.deepEqual(hungUpIds, ["call-live-1"]);
      assert.equal((await request(`/sessions/${s1}`)).body.voiceCall, undefined);

      // 4. Legacy pre-deployment session (no recoveryToken / no heartbeat) can be ended cleanly by an older cached tab
      //    sending an empty body {}, AND is never silently terminated by age alone on start.
      const legacyCachedReq = randomUUID();
      await setVoiceCall(s1, {
        status: "active", requestId: legacyCachedReq,
        context: pageContext, startedAt: new Date(baseTime.getTime() - 3_600_000).toISOString(),
      });
      const legacyTabEnd = await request(`/sessions/${s1}/realtime/end`, "POST", {});
      assert.equal(legacyTabEnd.status, 200);
      assert.equal((await request(`/sessions/${s1}`)).body.voiceCall, undefined);

      // Legacy active call without lastHeartbeatAt is NOT silently terminated by age alone; requires explicit recovery.
      const legacyReq = randomUUID();
      await setVoiceCall(s1, {
        status: "active", requestId: legacyReq, providerCallId: "call-legacy-1",
        context: pageContext, startedAt: new Date(baseTime.getTime() - 3_600_000).toISOString(),
      });
      let legacyConflict: unknown;
      try {
        await reserveRealtimeCall("owner-a", s2, randomUUID(), pageContext, { now: () => baseTime });
      } catch (error) { legacyConflict = error; }
      assert.ok(legacyConflict instanceof AssistantError);
      assert.equal(legacyConflict.status, 409);
      assert.equal(legacyConflict.safeDetails?.voiceConflict?.lastHeartbeatAt, null);
      const legacyToken = legacyConflict.safeDetails!.voiceConflict!.recoveryToken;

      // 5. Failed recovery preserves the lock; subsequent successful recovery is idempotent and atomic.
      let failedRecovery: unknown;
      try {
        await recoverRealtimeCall("owner-a", s2, legacyToken, randomUUID(), async () => {
          throw new AssistantError("Provider hang-up failed", 502);
        });
      } catch (error) { failedRecovery = error; }
      assert.ok(failedRecovery instanceof AssistantError);
      assert.equal(failedRecovery.status, 502);
      assert.equal((await request(`/sessions/${s1}`)).body.voiceCall?.status, "ending");
      assert.equal(failedRecovery.safeDetails?.voiceConflict?.recoveryToken, legacyToken);

      const retriedRecovery = await recoverRealtimeCall("owner-a", s2, legacyToken, randomUUID(), async callId => {
        hungUpIds.push(callId);
      });
      assert.deepEqual(retriedRecovery, { recovered: true, alreadyRecovered: false });
      assert.equal((await request(`/sessions/${s1}`)).body.voiceCall, undefined);
      const idempotentRecovery = await recoverRealtimeCall("owner-a", s2, legacyToken, randomUUID(), async () => {
        throw new Error("hangup must not run twice once already recovered");
      });
      assert.deepEqual(idempotentRecovery, { recovered: true, alreadyRecovered: true });

      // 6. Stale ending state auto-recovers with provider hangup.
      await setVoiceCall(s1, {
        status: "ending", requestId: randomUUID(), providerCallId: "call-ending-1",
        context: pageContext, startedAt: baseTime.toISOString(), lastHeartbeatAt: baseTime.toISOString(),
      });
      const reqAfterEnding = randomUUID();
      await reserveRealtimeCall("owner-a", s2, reqAfterEnding, pageContext, {
        now: () => new Date(baseTime.getTime() + VOICE_ENDING_STALE_MS + 1_000),
        hangup: async callId => { hungUpIds.push(callId); },
      });
      assert.ok(hungUpIds.includes("call-ending-1"));
      await failRealtimeCallStart("owner-a", s2, reqAfterEnding);

      // 7. Concurrent connection attempts under owner advisory lock allow exactly one winner.
      const concurrentReq1 = randomUUID();
      const concurrentReq2 = randomUUID();
      const concurrentResults = await Promise.allSettled([
        reserveRealtimeCall("owner-a", s1, concurrentReq1, pageContext, { now: () => baseTime }),
        reserveRealtimeCall("owner-a", s2, concurrentReq2, pageContext, { now: () => baseTime }),
      ]);
      const fulfilled = concurrentResults.filter(r => r.status === "fulfilled");
      const rejected = concurrentResults.filter(r => r.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.ok(rejected[0].reason instanceof AssistantError);
      assert.equal(rejected[0].reason.status, 409);
      const winnerSession = (fulfilled[0].value as SessionState).id;
      const winnerReq = (fulfilled[0].value as SessionState).voiceCall!.requestId;
      await activateRealtimeCall("owner-a", winnerSession, winnerReq, "call-new-winner");

      // 8. Delayed cleanup / heartbeat from an old generation never terminates the newly established call.
      const oldRequestId = randomUUID();
      const staleEnd = await markRealtimeCallEnding("owner-a", winnerSession, oldRequestId);
      assert.equal(staleEnd.matched, false);
      await finishRealtimeCall("owner-a", winnerSession, oldRequestId, "call-old-1");
      await failRealtimeCallStart("owner-a", winnerSession, oldRequestId);
      const staleEndHttp = await request(`/sessions/${winnerSession}/realtime/end`, "POST", { requestId: oldRequestId });
      assert.equal(staleEndHttp.status, 200);
      assert.equal(staleEndHttp.body.voiceCall?.providerCallId, "call-new-winner");
      const unversionedEndHttp = await request(`/sessions/${winnerSession}/realtime/end`, "POST", {});
      assert.equal(unversionedEndHttp.status, 409);
      assert.ok(unversionedEndHttp.body.voiceConflict?.recoveryToken);
      assert.equal((await request(`/sessions/${winnerSession}`)).body.voiceCall?.providerCallId, "call-new-winner");
      const staleHeartbeatHttp = await request(`/sessions/${winnerSession}/realtime/heartbeat`, "POST", {
        requestId: oldRequestId, callId: "call-new-winner",
      });
      assert.equal(staleHeartbeatHttp.status, 409);

      // Clean up winner session cleanly using its own requestId.
      const matchedEnd = await markRealtimeCallEnding("owner-a", winnerSession, winnerReq);
      assert.equal(matchedEnd.matched, true);
      await finishRealtimeCall("owner-a", winnerSession, winnerReq, "call-new-winner");
      assert.equal((await request(`/sessions/${winnerSession}`)).body.voiceCall, undefined);
      await request("/preferences/voice", "PATCH", { voiceRepliesEnabled: false });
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
    await t.test("saved quote preserves the entire capture even when model dimension/specification fields are omitted", async () => {
      const fresh = (await request("/sessions", "POST", { requestId: randomUUID() })).body;
      const source = "James Clark, Watford. Pair of garage gates. Width: 2.6 metres. Height: 1.8 metres. Frameless and brace style. Painted white. Material: timber. Hardware: black hinges. Access: side passage. Customer prefers a morning visit. Labour estimate: two days, materials estimate £400. Email james@example.test, Phone: 07700 900123";
      plannedTurns.push({ reply: "Ready to save.", tool: "create_draft_quote", input: { ...quoteInput, customerName: "James Clark", projectType: "Gates", location: "Watford", projectDescription: "Pair of garage gates", lineItems: [{ description: "Garage gates, width 2.6 metres", quantity: 1, unitPrice: 0 }] } });
      const proposal = await request(`/sessions/${fresh.id}/messages`, "POST", { requestId: randomUUID(), text: source, context: { type: "page" } });
      assert.equal(proposal.status, 200, JSON.stringify(proposal.body));
      const action = proposal.body.actions.at(-1);
      const saved = await request(`/sessions/${fresh.id}/actions/${action.id}`, "POST", { decision: "approve" });
      assert.equal(saved.body.actions.at(-1).status, "succeeded");
      const savedId = Number(saved.body.actions.at(-1).result.href.split("/").at(-1));
      const row = (await pool.query("select * from quotes where id=$1", [savedId])).rows[0];
      for (const detail of ["James Clark", "Watford", "2.6 metres", "1.8 metres", "Frameless and brace style", "Painted white", "timber", "black hinges", "side passage", "morning visit", "two days", "£400"]) {
        assert.ok(row.project_description.includes(detail), `Missing captured detail: ${detail}`);
      }
      assert.equal(row.enquiry_id, null);
      assert.ok(row.customer_details.includes("james@example.test")); assert.ok(row.customer_details.includes("07700 900123"));
      assert.equal(row.total_with_vat, "0.00", "Unpriced draft must never invent a price");
      const details = JSON.parse(row.branding_snapshot).manualQuoteDetails;
      assert.equal(details.location, "Watford"); assert.equal(details.projectType, "Gates");
      assert.equal(details.assistantMeasurements.find((m: any) => m.label === "Width").value, 2.6);
      // A correction that omits the model's measurements array still amends the same quote.
      plannedTurns.push({ reply: "Width corrected.", tool: "update_draft_quote", input: { id: savedId } });
      const correction = await request(`/sessions/${fresh.id}/messages`, "POST", { requestId: randomUUID(), text: "Actually width: 3.1 metres", context: { type: "quote", id: savedId } });
      const amended = await request(`/sessions/${fresh.id}/actions/${correction.body.actions.at(-1).id}`, "POST", { decision: "approve" });
      assert.equal(amended.body.actions.at(-1).status, "succeeded");
      const updated = (await pool.query("select * from quotes where id=$1", [savedId])).rows[0];
      assert.ok(updated.project_description.includes("3.1 m")); assert.ok(!updated.project_description.includes("2.6"));
      assert.ok(!updated.project_description.includes("Actually width"), "A dimension correction must not append repeated correction blocks");
      assert.ok(!updated.line_items.includes("2.6")); assert.ok(updated.line_items.includes("3.1 m"));
      for (const retained of ["1.8 metres", "Painted white", "black hinges", "side passage", "two days"]) assert.ok(updated.project_description.includes(retained));
      assert.ok(updated.notes.includes("3.1 m")); assert.ok(updated.notes.includes("1.8 m"));
      const reopened = await db.transaction(tx => executeTool(tx, "owner-a", "read_quote", { id: savedId }));
      assert.equal((reopened.data as any).projectDescription, updated.project_description);
      // Existing editor fields remain normal editable fields; no special capture-only record type.
      await db.transaction(tx => executeTool(tx, "owner-a", "update_draft_quote", { id: savedId, projectDescription: updated.project_description.replace("Painted white", "Painted black") }));
      const edited = (await pool.query("select project_description from quotes where id=$1", [savedId])).rows[0];
      assert.ok(edited.project_description.includes("Painted black")); assert.ok(!edited.project_description.includes("Painted white"));
      await assert.rejects(db.transaction(tx => executeTool(tx, "owner-b", "read_quote", { id: savedId })), /not found/);
    });
    await t.test("separate capture and Save turns persist dimensions in the editor-read quote record", async () => {
      const fresh = (await request("/sessions", "POST", { requestId: randomUUID() })).body;
      const captured = "Customer: James Clark\nLocation: Watford\nProject: Gates\nDescription: Pair of garage gates\nWidth: 2.6 metres\nHeight: 1.8 metres\nStyle: frameless and brace style\nFinish: painted white";
      plannedTurns.push({ reply: "I have the quote details ready.", tool: null });
      const captureTurn = await request(`/sessions/${fresh.id}/messages`, "POST", {
        requestId: randomUUID(), text: captured, context: { type: "page" },
      });
      assert.equal(captureTurn.status, 200, JSON.stringify(captureTurn.body));
      plannedTurns.push({
        reply: "I’ll save the draft quote.", tool: "create_draft_quote",
        input: { ...quoteInput, customerName: "James Clark", projectType: "Gates", location: "Watford", projectDescription: "Pair of garage gates", lineItems: [{ description: "Garage gates", quantity: 1, unitPrice: 0 }] },
      });
      const saveTurn = await request(`/sessions/${fresh.id}/messages`, "POST", {
        requestId: randomUUID(), text: "Save", context: { type: "page" },
      });
      const proposal = saveTurn.body.actions.at(-1);
      const approved = await request(`/sessions/${fresh.id}/actions/${proposal.id}`, "POST", { decision: "approve" });
      const action = approved.body.actions.at(-1);
      assert.equal(action.status, "succeeded");
      const id = Number(action.result.href.split("/").at(-1));
      const stored = (await pool!.query("SELECT project_description FROM quotes WHERE id=$1", [id])).rows[0].project_description as string;
      assert.ok(stored.includes("2.6m wide × 1.8m high"), stored);
      assert.ok(stored.includes("frameless and brace style"), stored);
      assert.ok(stored.includes("painted white"), stored);
      assert.ok(action.result.text.includes("2.6m wide × 1.8m high"), "Successful confirmation response must include the persisted quote record");
      const editorRead = await readQuoteThroughEditorApi(id);
      assert.equal(editorRead.status, 200, JSON.stringify(editorRead.body));
      assert.ok(editorRead.body.projectDescription.includes("2.6m wide × 1.8m high"));
      assert.ok(editorRead.body.projectDescription.includes("frameless and brace style"));
      assert.ok(editorRead.body.projectDescription.includes("painted white"));
      const refreshed = await readQuoteThroughEditorApi(id);
      assert.equal(refreshed.body.projectDescription, editorRead.body.projectDescription);
    });
    await t.test("typed Save in Quotes mode creates, returns and reopens the persisted draft", async () => {
      const fresh = (await request("/sessions", "POST", { requestId: randomUUID() })).body;
      const source = "Create a quote for Taylor Reed in York for a front gate, 1.2m wide with a black powder coat.";
      await request(`/sessions/${fresh.id}/capture`, "PATCH", { enabled: true });
      plannedTurns.push({
        reply: "Saving the draft quote.", tool: "create_draft_quote",
        input: { ...quoteInput, customerName: "Taylor Reed", projectType: "Front gate", location: "York",
          projectDescription: "Front gate, 1.2m wide with a black powder coat",
          lineItems: [{ description: "Front gate", quantity: 1, unit: "item", unitPrice: 0 }] },
      });
      const saved = await request(`/sessions/${fresh.id}/messages`, "POST", {
        requestId: randomUUID(), text: source, context: { type: "page", page: "/dashboard" },
      });
      const action = saved.body.actions.at(-1);
      assert.equal(action.status, "succeeded");
      const id = Number(action.result.href.split("/").at(-1));
      assert.equal(action.result.href, `/quotes/manual/${id}`);
      assert.equal(JSON.parse(action.result.text.split("\n\n").at(-1)).id, id);
      assert.equal(JSON.parse(action.result.text.split("\n\n").at(-1)).brandingIdentity.name, "Synthetic A");
      const row = (await pool!.query("SELECT * FROM quotes WHERE id=$1", [id])).rows[0];
      assert.ok(row);
      assert.equal(row.enquiry_id, null);
      assert.ok(row.project_description.includes("Front gate"));
      assert.ok(row.project_description.includes("black powder coat"));
      assert.equal(JSON.parse(row.branding_snapshot).logoUrl, syntheticLogoUrl);
      const firstRead = await readQuoteThroughEditorApi(id);
      const afterReload = await readQuoteThroughEditorApi(id);
      assert.equal(firstRead.status, 200);
      assert.equal(afterReload.body.id, id);
      assert.equal(afterReload.body.projectDescription, firstRead.body.projectDescription);
      const captureOff = await request(`/sessions/${fresh.id}/capture`, "PATCH", { enabled: false, quoteId: id });
      assert.equal(captureOff.body.capture, false);
      assert.equal(captureOff.body.activeQuoteId, id);
    });
    await t.test("voice Save persists the exact James Clark quote, branding and matching Open Quote ID", async () => {
      const fresh = (await request("/sessions", "POST", { requestId: randomUUID() })).body;
      const speech = "Create a quote for James Clark in Watford for a pair of garage gates. Opening is 2.6 metres wide by 1.8 metres high. Frameless and brace style, painted white.";
      setTranscribedText(speech);
      const audio = new FormData();
      audio.append("requestId", randomUUID());
      audio.append("audio", new Blob(["synthetic-audio"], { type: "audio/webm" }), "voice.webm");
      const transcription = await fetch(`http://127.0.0.1:${address.port}/api/assistant/sessions/${fresh.id}/transcribe`, {
        method: "POST", headers: { "x-test-owner": "owner-a" }, body: audio,
      });
      assert.equal(transcription.status, 200);
      assert.equal((await transcription.json()).text, speech);
      // The frontend puts a non-autosaved transcript in the editable composer.
      // Pressing Save in Quotes mode temporarily enables draft-only persistence.
      await request(`/sessions/${fresh.id}/capture`, "PATCH", { enabled: true });
      plannedTurns.push({
        reply: "Saving the draft quote.", tool: "create_draft_quote",
        input: { ...quoteInput, customerName: "James Clark", projectType: "Gates", location: "Watford",
          projectDescription: "Pair of garage gates",
          lineItems: [{ description: "Pair of garage gates", quantity: 1, unit: "pair", unitPrice: 0 }] },
      });
      const saved = await request(`/sessions/${fresh.id}/messages`, "POST", {
        requestId: randomUUID(), text: speech, context: { type: "page", page: "/dashboard" },
      });
      const action = saved.body.actions.at(-1);
      assert.equal(action.status, "succeeded");
      const id = Number(action.result.href.split("/").at(-1));
      assert.equal(action.result.href, `/quotes/manual/${id}`);
      const returned = JSON.parse(action.result.text.split("\n\n").at(-1));
      assert.equal(returned.id, id);
      assert.equal(returned.brandingIdentity.name, "Synthetic A");
      const row = (await pool!.query("SELECT * FROM quotes WHERE id=$1", [id])).rows[0];
      assert.ok(row, "Save must create a database row");
      assert.equal(row.enquiry_id, null);
      assert.ok(row.customer_details.includes("James Clark"));
      for (const detail of ["Watford", "pair of garage gates", "2.6m wide × 1.8m high", "frameless and brace style", "painted white"]) {
        assert.ok(row.project_description.toLowerCase().includes(detail.toLowerCase()), `Missing persisted voice detail: ${detail}`);
      }
      const branding = JSON.parse(row.branding_snapshot);
      assert.equal(branding.name, "Synthetic A");
      assert.equal(branding.logoUrl, syntheticLogoUrl);
      assert.equal(branding.address, "1 Test Road");
      const firstRead = await readQuoteThroughEditorApi(id);
      assert.equal(firstRead.status, 200, JSON.stringify(firstRead.body));
      assert.equal(firstRead.body.customerName, "James Clark");
      assert.equal(firstRead.body.location, "Watford");
      assert.equal(firstRead.body.projectType, "Gates");
      for (const detail of ["2.6m wide × 1.8m high", "frameless and brace style", "painted white"]) {
        assert.ok(firstRead.body.projectDescription.toLowerCase().includes(detail.toLowerCase()));
      }
      const reloaded = await readQuoteThroughEditorApi(id);
      assert.equal(reloaded.body.id, id);
      assert.equal(reloaded.body.projectDescription, firstRead.body.projectDescription);
      // No stored object backs this fixture, so the response hides it; the saved snapshot is untouched.
      assert.equal(JSON.parse(reloaded.body.brandingSnapshot).logoUrl, null);
      const unchanged = (await pool!.query("SELECT branding_snapshot FROM quotes WHERE id=$1", [id])).rows[0];
      assert.equal(JSON.parse(unchanged.branding_snapshot).logoUrl, syntheticLogoUrl);
      const captureOff = await request(`/sessions/${fresh.id}/capture`, "PATCH", { enabled: false, quoteId: id });
      assert.equal(captureOff.body.capture, false);
      assert.equal(captureOff.body.activeQuoteId, id);
      setTranscribedText("Change width to 2460 mm");
    });
    await t.test("New Job endpoint accepts standalone work, scopes access and deduplicates linked enquiries", async () => {
      const standalone = await apiRequest("/jobs", "POST", { customerName: "Site customer", projectType: "Gates", location: "Watford" });
      assert.equal(standalone.status, 201, JSON.stringify(standalone.body));
      assert.equal(standalone.body.enquiryId, null);
      assert.equal(standalone.body.customerName, "Site customer");
      assert.equal((await apiRequest(`/jobs/${standalone.body.id}`, "GET", undefined, "owner-b")).status, 404);
      assert.equal((await apiRequest(`/jobs/${standalone.body.id}`, "PATCH", { notes: "Foreign note" }, "owner-b")).status, 404);
      assert.equal((await apiRequest("/jobs", "POST", { customerName: " " })).status, 400);
      const [enquiry] = await db.insert(enquiriesTable).values({ ownerUserId: "owner-a", customerName: "Linked customer" }).returning();
      assert.equal((await apiRequest("/jobs", "POST", { customerName: "Foreign", enquiryId: enquiry.id }, "owner-b")).status, 404);
      const linked = await Promise.all([apiRequest("/jobs", "POST", { customerName: "Linked customer", enquiryId: enquiry.id }),
        apiRequest("/jobs", "POST", { customerName: "Linked customer", enquiryId: enquiry.id })]);
      assert.equal(linked[0].status, 201);
      assert.equal(linked[0].body.id, linked[1].body.id);
    });
    await t.test("standalone jobs keep explicit owner scope and their quote links", async () => {
      const [job] = await db.insert(jobsTable).values({ ownerUserId: "owner-a", customerName: "Hub customer", location: "Test site" }).returning();
      assert.ok(await findOwnedJob(job.id, "owner-a"));
      assert.equal(await findOwnedJob(job.id, "owner-b"), null);
      const quote = await db.transaction(tx => createManualQuoteDraft(tx, "owner-a", { ...quoteInput, jobId: job.id }));
      const stored = (await pool.query("SELECT quote_id FROM jobs WHERE id=$1", [job.id])).rows[0];
      assert.equal(stored.quote_id, quote.id);
      assert.equal(quote.jobId, job.id);
      await assert.rejects(db.transaction(tx => createManualQuoteDraft(tx, "owner-a", { ...quoteInput, jobId: job.id })), /already has a quote/);
      await assert.rejects(db.transaction(tx => createManualQuoteDraft(tx, "owner-b", { ...quoteInput, jobId: job.id })));
      const page = await loadManualJobTimelinePageFromDatabase({ jobId: job.id, userId: "owner-a", limit: 50, offset: 0, order: "newest" });
      assert.ok(page?.events.some((event: any) => event.eventType === "quote_created"));
    });
    await t.test("linked Quotes add costs through the existing tenant-owned Job evidence API only", async () => {
      for (const enquiryOrigin of [false, true]) {
        const enquiry = enquiryOrigin ? (await db.insert(enquiriesTable).values({
          ownerUserId: "owner-a", customerName: "Cost entry enquiry",
        }).returning())[0] : null;
        const original = await db.transaction(tx => createManualQuoteDraft(tx, "owner-a", quoteInput));
        if (enquiry) await pool.query("UPDATE quotes SET enquiry_id=$2 WHERE id=$1", [original.id, enquiry.id]);
        const linked = await apiRequest(`/quotes/${original.id}/job`, "POST", {});
        assert.equal(linked.status, 200, JSON.stringify(linked.body));
        const job = linked.body.id;
        for (const kind of ["labour", "materials", "other-costs"]) {
          const payload = { kind, description: `Quote context ${kind}`, amount: 25, quantity: 1, notes: "Existing Job dialog payload" };
          assert.equal((await apiRequest(`/jobs/${job}/evidence/${kind}`, "POST", payload, "owner-b")).status, 404);
          const added = await apiRequest(`/jobs/${job}/evidence/${kind}`, "POST", payload);
          assert.equal(added.status, 201, JSON.stringify(added.body));
          assert.equal(added.body.jobId, job);
          assert.equal(Number(added.body.amount), 25);
          const listed = await apiRequest(`/jobs/${job}/evidence/${kind}`);
          assert.equal(listed.status, 200);
          assert.ok(listed.body.items.some((row: any) => row.id === added.body.id && row.jobId === job && Number(row.amount) === 25));
          assert.equal((await apiRequest(`/jobs/${job}/evidence/${kind}`, "GET", undefined, "owner-b")).status, 404);
        }
        const saved = (await pool.query("SELECT * FROM quotes WHERE id=$1", [original.id])).rows[0];
        assert.equal(saved.total_with_vat, String(Number(original.totalWithVat).toFixed(2)));
        assert.equal(saved.branding_snapshot, original.brandingSnapshot);
        assert.equal(saved.job_id, job);
      }
    });
    await t.test("quote to invoice is tenant-safe, retry-safe and preserves frozen finance and branding", async () => {
      for (const enquiryOrigin of [false, true]) {
        const linkedEnquiry = enquiryOrigin ? (await db.insert(enquiriesTable).values({
          ownerUserId: "owner-a", customerName: "Hub enquiry", customerEmail: "hub@example.test",
        }).returning())[0] : null;
        const original = await db.transaction(tx => createManualQuoteDraft(tx, "owner-a", {
          ...quoteInput, customerEmail: "hub@example.test", projectDescription: "Gates 2.6m x 1.8m, painted white",
        }));
        const snapshot = original.brandingSnapshot!;
        await pool.query(`UPDATE quotes SET enquiry_id=$2,status='accepted',proposal_status='deposit_paid',
          deposit_type='percentage',deposit_percent=50,deposit_amount=540,deposit_paid_amount=540,deposit_paid_at=now()
          WHERE id=$1`, [original.id, linkedEnquiry?.id ?? null]);
        const denied = await apiRequest(`/quotes/${original.id}/convert-to-invoice`, "POST", undefined, "owner-b");
        assert.equal(denied.status, 404);
        const attached = await apiRequest(`/quotes/${original.id}/job`, "POST", {});
        assert.equal(attached.status, 200, JSON.stringify(attached.body));
        const results = await Promise.all(Array.from({ length: 3 }, () =>
          apiRequest(`/quotes/${original.id}/convert-to-invoice`, "POST")));
        for (const response of results) assert.equal(response.status, 200, JSON.stringify(response.body));
        const invoice = results[0].body;
        assert.equal(invoice.jobId, attached.body.id);
        assert.ok(results.every(response => response.body.id === invoice.id));
        assert.equal(invoice.brandingSnapshot, snapshot);
        assert.equal(invoice.projectDescription, original.projectDescription);
        assert.equal(invoice.lineItems, original.lineItems);
        assert.equal(invoice.totalWithVat, 1080);
        assert.equal(invoice.vatRate, 20);
        assert.equal(invoice.depositPaidAmount, 540);
        assert.equal(invoice.remainingBalance, 540);
        const savedJob = (await pool.query("SELECT * FROM jobs WHERE id=$1", [invoice.jobId])).rows[0];
        assert.equal(savedJob.quote_id, original.id);
        assert.equal(savedJob.enquiry_id, linkedEnquiry?.id ?? null);
        const savedQuote = (await pool.query("SELECT * FROM quotes WHERE id=$1", [original.id])).rows[0];
        assert.equal(savedQuote.job_id, invoice.jobId);
        assert.equal(savedQuote.branding_snapshot, snapshot);
      }
      const draft = await db.transaction(tx => createManualQuoteDraft(tx, "owner-a", quoteInput));
      assert.equal((await apiRequest(`/quotes/${draft.id}/convert-to-invoice`, "POST")).status, 409);
      assert.equal((await apiRequest("/quotes/0/convert-to-invoice", "POST")).status, 400);
    });
    await t.test("Invoice is sole receipt authority after conversion for both Quote origins", async () => {
      for (const enquiryOrigin of [false, true]) {
        const enquiry = enquiryOrigin ? (await db.insert(enquiriesTable).values({
          ownerUserId: "owner-a", customerName: "Deposit authority synthetic",
        }).returning())[0] : null;
        const source = await db.transaction(tx => createManualQuoteDraft(tx, "owner-a", {
          ...quoteInput, depositType: "fixed", depositFixed: 200,
        }));
        await pool.query("UPDATE quotes SET enquiry_id=$2,status='accepted',proposal_status='accepted',deposit_amount=200,remaining_balance=880 WHERE id=$1",
          [source.id, enquiry?.id ?? null]);
        const receiptUrl = enquiry ? `/enquiries/${enquiry.id}/quote/mark-deposit-paid` : `/quotes/${source.id}/mark-deposit-paid`;
        assert.equal((await apiRequest(receiptUrl, "POST", { amount: 200 }, "owner-b")).status, 404);
        const converted = await apiRequest(`/quotes/${source.id}/convert-to-invoice`, "POST");
        assert.equal(converted.status, 200, JSON.stringify(converted.body));
        const invoiceId = converted.body.id;
        for (let retry = 0; retry < 2; retry++) {
          const blocked = await apiRequest(receiptUrl, "POST", { amount: 200 });
          assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
          assert.equal(blocked.body.invoiceId, invoiceId);
        }
        assert.equal((await apiRequest(`/invoices/${invoiceId}/mark-deposit-paid`, "POST", undefined, "owner-b")).status, 404);
        const received = await apiRequest(`/invoices/${invoiceId}/mark-deposit-paid`, "POST");
        assert.equal(received.status, 200, JSON.stringify(received.body));
        assert.equal(received.body.depositPaidAmount, 200);
        assert.equal((await apiRequest(`/invoices/${invoiceId}/mark-deposit-paid`, "POST")).status, 400);
        assert.equal((await apiRequest(receiptUrl, "POST", { amount: 200 })).status, 409);
        const storedQuote = (await pool.query("SELECT deposit_paid_at,deposit_paid_amount FROM quotes WHERE id=$1", [source.id])).rows[0];
        assert.equal(storedQuote.deposit_paid_at, null);
        assert.equal(Number(storedQuote.deposit_paid_amount ?? 0), 0);
        const retry = await apiRequest(`/quotes/${source.id}/convert-to-invoice`, "POST");
        assert.equal(retry.body.id, invoiceId);
        assert.equal(retry.body.depositPaidAmount, 200);
        // A conflicting tenant association is not an absent Invoice.
        await pool.query("UPDATE quotes SET owner_user_id='owner-b' WHERE id=$1", [invoiceId]);
        const foreign = await apiRequest(receiptUrl, "POST", { amount: 200 });
        assert.equal(foreign.status, 409);
        assert.equal(foreign.body.invoiceId, undefined);
        assert.equal((await apiRequest(`/quotes/${source.id}/convert-to-invoice`, "POST")).status, 409);
        await pool.query("UPDATE quotes SET owner_user_id='owner-a' WHERE id=$1", [invoiceId]);
        // An ambiguous relationship must never choose the first Invoice.
        await pool.query(`INSERT INTO quotes (document_type,owner_user_id,job_id) VALUES ('invoice','owner-a',$1)`, [converted.body.jobId]);
        const ambiguous = await apiRequest(receiptUrl, "POST", { amount: 200 });
        assert.equal(ambiguous.status, 409);
        assert.equal(ambiguous.body.invoiceId, undefined);
        assert.equal((await apiRequest(`/quotes/${source.id}/convert-to-invoice`, "POST")).status, 409);
      }
    });
    await t.test("pre-conversion receipt and conversion serialize safely, without duplicating cash", async () => {
      for (const enquiryOrigin of [false, true]) for (const race of [false, true]) {
        const enquiry = enquiryOrigin ? (await db.insert(enquiriesTable).values({
          ownerUserId: "owner-a", customerName: "Pre-conversion synthetic",
        }).returning())[0] : null;
        const source = await db.transaction(tx => createManualQuoteDraft(tx, "owner-a", {
          ...quoteInput, depositType: "fixed", depositFixed: 200,
        }));
        await pool.query("UPDATE quotes SET enquiry_id=$2,status='accepted',proposal_status='accepted',deposit_amount=200,remaining_balance=880 WHERE id=$1",
          [source.id, enquiry?.id ?? null]);
        const receiptUrl = enquiry ? `/enquiries/${enquiry.id}/quote/mark-deposit-paid` : `/quotes/${source.id}/mark-deposit-paid`;
        const record = () => apiRequest(receiptUrl, "POST", { amount: 200 });
        if (!race) {
          const receipts = await Promise.all([record(), record()]);
          assert.deepEqual(receipts.map(r => r.status).sort(), [200, 400]);
        }
        const [receipt, converted] = race
          ? await Promise.all([record(), apiRequest(`/quotes/${source.id}/convert-to-invoice`, "POST")])
          : [null, await apiRequest(`/quotes/${source.id}/convert-to-invoice`, "POST")];
        assert.equal(converted.status, 200, JSON.stringify(converted.body));
        if (receipt) assert.ok([200, 409].includes(receipt.status), JSON.stringify(receipt.body));
        const quote = (await pool.query("SELECT deposit_paid_amount FROM quotes WHERE id=$1", [source.id])).rows[0];
        assert.equal(Number(converted.body.depositPaidAmount ?? 0), Number(quote.deposit_paid_amount ?? 0));
        if (!race) assert.equal(converted.body.depositPaidAmount, 200);
      }
    });
    await t.test("converted invoices reopen, retain fixed deposits on edit and lock received finance", async () => {
      const source = await db.transaction(tx => createManualQuoteDraft(tx, "owner-a", {
        ...quoteInput, depositType: "fixed", depositFixed: 200,
      }));
      await pool.query("UPDATE quotes SET status='accepted',proposal_status='accepted',deposit_amount=200,remaining_balance=880 WHERE id=$1", [source.id]);
      const converted = await apiRequest(`/quotes/${source.id}/convert-to-invoice`, "POST");
      assert.equal(converted.status, 200, JSON.stringify(converted.body));
      const invoiceId = converted.body.id;
      const reopened = await apiRequest(`/invoices/${invoiceId}`);
      assert.equal(reopened.body.depositType, "fixed");
      assert.equal(reopened.body.depositFixed, 200);
      assert.equal(reopened.body.remainingBalance, 880);
      const saved = await apiRequest(`/invoices/${invoiceId}`, "PATCH", {
        notes: "Changed note", totalWithVat: 1080, depositType: "fixed", depositFixed: 200,
      });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.equal(saved.body.depositAmount, 200);
      assert.equal(saved.body.brandingSnapshot, source.brandingSnapshot);
      await pool.query("UPDATE quotes SET deposit_paid_at=now(),deposit_paid_amount=200 WHERE id=$1", [invoiceId]);
      assert.equal((await apiRequest(`/invoices/${invoiceId}`, "PATCH", { depositFixed: 250 })).status, 400);
      assert.equal((await apiRequest(`/invoices/${invoiceId}`, "GET", undefined, "owner-b")).status, 404);
    });
    await t.test("natural-language record search filters, ranks, labels and scopes every result", async () => {
      const day = (offset: number) => {
        const date = new Date();
        date.setUTCDate(date.getUTCDate() + offset);
        return date.toISOString().slice(0, 10);
      };
      const createdIds: number[] = [];
      try {
        const [gateJob] = await db.insert(jobsTable).values({
          ownerUserId: "owner-a", customerName: "Ollie Clark", projectType: "Garage Gates",
          projectDescription: "Test garage gate installation", location: "Watford",
          status: "Survey Booked", siteSurveyDate: day(3),
          createdAt: new Date("2026-01-10T12:00:00.000Z"),
          updatedAt: new Date("2026-12-21T12:00:00.000Z"),
        }).returning();
        createdIds.push(gateJob.id);
        const [wardrobeJob] = await db.insert(jobsTable).values({
          ownerUserId: "owner-a", customerName: "Ollie Clark", projectType: "Wardrobes",
          projectDescription: "Test wardrobe fitting", location: "St Albans",
          status: "In Progress", installDate: day(2),
          createdAt: new Date("2026-12-20T12:00:00.000Z"),
          updatedAt: new Date("2026-12-20T12:00:00.000Z"),
        }).returning();
        createdIds.push(wardrobeJob.id);
        const [completedJob] = await db.insert(jobsTable).values({
          ownerUserId: "owner-a", customerName: "Ollie Clark", projectType: "Front Door",
          projectDescription: "Completed test door installation", location: "Watford",
          status: "Completed", completedAt: day(-2),
          createdAt: new Date("2026-12-01T12:00:00.000Z"),
          updatedAt: new Date("2026-12-19T12:00:00.000Z"),
        }).returning();
        createdIds.push(completedJob.id);
        const [foreignJob] = await db.insert(jobsTable).values({
          ownerUserId: "owner-b", customerName: "Ollie Clark", projectType: "Foreign Test Job",
          projectDescription: "Test garage gates", location: "Watford",
          status: "Survey Booked", siteSurveyDate: day(1),
          createdAt: new Date("2026-12-22T12:00:00.000Z"),
          updatedAt: new Date("2026-12-22T12:00:00.000Z"),
        }).returning();
        createdIds.push(foreignJob.id);

        const search = (input: Record<string, unknown>) =>
          db.transaction(tx => executeTool(tx, "owner-a", "search_records", input));
        const byNaturalQuery = await search({
          query: "most recent test job under Ollie", recordTypes: ["job"], sortBy: "createdAt",
        });
        const naturalResults = (byNaturalQuery.data as { results: Array<{ id: number; label: string }> }).results;
        assert.equal(naturalResults[0].id, wardrobeJob.id,
          "creation recency must win even when the older record was updated later");
        assert.ok(naturalResults.some(record => record.id === gateJob.id));
        assert.ok(!naturalResults.some(record => record.id === foreignJob.id));
        assert.match(naturalResults[0].label, /Ollie Clark.*Wardrobes.*St Albans/);

        const byUpdated = await search({ query: "Ollie test", recordTypes: ["job"], sortBy: "updatedAt" });
        assert.equal((byUpdated.data as { results: Array<{ id: number }> }).results[0].id, gateJob.id);
        const inProgress = await search({ query: "Ollie", recordTypes: ["job"], status: "In Progress" });
        assert.deepEqual((inProgress.data as { results: Array<{ id: number }> }).results.map(row => row.id), [wardrobeJob.id]);
        const active = await search({ query: "Ollie", recordTypes: ["job"], statusGroup: "active" });
        assert.deepEqual(new Set((active.data as { results: Array<{ id: number }> }).results.map(row => row.id)),
          new Set([gateJob.id, wardrobeJob.id]));
        const upcoming = await search({ query: "Ollie", recordTypes: ["job"], statusGroup: "upcoming" });
        assert.deepEqual((upcoming.data as { results: Array<{ id: number }> }).results.map(row => row.id),
          [wardrobeJob.id, gateJob.id]);
        const completed = await search({
          query: "Ollie", recordTypes: ["job"], statusGroup: "completed",
          completedFrom: day(-3), completedTo: day(-1),
        });
        assert.deepEqual((completed.data as { results: Array<{ id: number }> }).results.map(row => row.id), [completedJob.id]);
        const createdRange = await search({
          query: "Ollie", recordTypes: ["job"], createdFrom: "2026-12-20", createdTo: "2026-12-20",
        });
        assert.deepEqual((createdRange.data as { results: Array<{ id: number }> }).results.map(row => row.id), [wardrobeJob.id]);
        const updatedRange = await search({
          query: "Ollie", recordTypes: ["job"], updatedFrom: "2026-12-21", updatedTo: "2026-12-21",
        });
        assert.deepEqual((updatedRange.data as { results: Array<{ id: number }> }).results.map(row => row.id), [gateJob.id]);
        const scheduledRange = await search({
          recordTypes: ["job"], scheduledFrom: day(2), scheduledTo: day(2),
        });
        assert.deepEqual((scheduledRange.data as { results: Array<{ id: number }> }).results.map(row => row.id), [wardrobeJob.id]);

        const byReference = await search({ query: `J-${gateJob.id}`, recordTypes: ["job"] });
        assert.deepEqual((byReference.data as { results: Array<{ id: number }> }).results.map(row => row.id), [gateJob.id]);
        assert.equal((await search({ query: `J-${gateJob.id}`, recordTypes: ["invoice"] })).candidates?.length, 0);
        const spellingCorrection = await search({ query: "Olie garage gates", recordTypes: ["job"] });
        const fuzzyResults = (spellingCorrection.data as { results: Array<{ id: number; matchQuality: string }> }).results;
        assert.equal(fuzzyResults[0]?.id, gateJob.id);
        assert.equal(fuzzyResults[0]?.matchQuality, "fuzzy");
        assert.equal(spellingCorrection.candidates?.[0]?.matchQuality, "fuzzy");
        assert.ok(!fuzzyResults.some(record => record.id === foreignJob.id));
      } finally {
        for (const id of createdIds) await db.delete(jobsTable).where(eq(jobsTable.id, id));
      }
    });
    await t.test("record search is tenant-scoped, retains selections and exposes only linked quote finance", async () => {
      const [ollieJob] = await db.insert(jobsTable).values({
        ownerUserId: "owner-a", customerName: "Ollie Clark", projectType: "Garage gates",
        projectDescription: "Test garage gate installation", location: "Test Town",
      }).returning();
      const [foreignJob] = await db.insert(jobsTable).values({
        ownerUserId: "owner-b", customerName: "Ollie Clark", projectType: "Test garage gates",
        projectDescription: "Private foreign test record",
      }).returning();
      const [linkedQuote] = await db.insert(quotesTable).values({
        ownerUserId: "owner-a", jobId: ollieJob.id, documentType: "quote",
        customerDetails: "Ollie Clark", projectDescription: "Garage gates",
        totalWithVat: "1250.00", depositType: "fixed", depositAmount: "250.00",
        depositPaidAmount: "100.00", depositPaidAt: new Date(),
      }).returning();
      await db.insert(quotesTable).values({
        ownerUserId: "owner-b", jobId: ollieJob.id, documentType: "quote",
        customerDetails: "Private foreign quote", totalWithVat: "9999.00",
      });

      const direct = await db.transaction(tx => executeTool(tx, "owner-a", "search_records", {
        query: "Ollie test", recordTypes: ["job"], sortBy: "createdAt", sortOrder: "desc",
      }));
      const directResults = (direct.data as { results: Array<{ id: number }> }).results;
      assert.ok(directResults.some(result => result.id === ollieJob.id));
      assert.ok(!directResults.some(result => result.id === foreignJob.id));

      const search = await turn("Find my most recent test job under Ollie", "search_records", {
        query: "Ollie test", recordTypes: ["job"], sortBy: "createdAt", sortOrder: "desc",
      });
      assert.equal(search.status, 200, JSON.stringify(search.body));
      assert.equal(search.body.selectedRecord.id, ollieJob.id);
      const followup = await turn("Add a note to that job", "add_job_note", {
        id: ollieJob.id, note: "Selected from the current conversation",
      });
      assert.equal(followup.status, 200, JSON.stringify(followup.body));
      assert.equal(followup.body.actions.at(-1).status, "pending");
      assert.equal((await pool.query("select notes from jobs where id=$1", [ollieJob.id])).rows[0].notes, null);

      const [secondJob] = await db.insert(jobsTable).values({
        ownerUserId: "owner-a", customerName: "Ollie Smith", projectType: "Wardrobes",
        projectDescription: "Test wardrobe fitting",
      }).returning();
      const ambiguous = await turn("Find Ollie jobs", "search_records", {
        query: "Ollie", recordTypes: ["job"],
      });
      assert.equal(ambiguous.status, 200, JSON.stringify(ambiguous.body));
      assert.equal(ambiguous.body.selectedRecord, undefined);
      const choices = ambiguous.body.actions.at(-1).candidates as Array<{ id: number; label?: string }>;
      assert.ok(choices.length >= 2);
      const chosen = choices[1];
      const ordinalFollowup = await turn("The second one", "add_job_note", {
        id: chosen.id, note: "Explicitly selected option",
      });
      assert.equal(ordinalFollowup.status, 200, JSON.stringify(ordinalFollowup.body));
      assert.equal(ordinalFollowup.body.selectedRecord.id, chosen.id);
      assert.ok([ollieJob.id, secondJob.id].includes(chosen.id));

      const fuzzy = await turn("Find Olie garage job", "search_records", {
        query: "Olie garage", recordTypes: ["job"],
      }, undefined, randomUUID(), "Did you mean Ollie Clark's garage gates job? Please confirm.");
      assert.equal(fuzzy.status, 200, JSON.stringify(fuzzy.body));
      const fuzzyCandidates = fuzzy.body.actions.at(-1).candidates as Array<{ id: number; matchQuality?: string }>;
      assert.equal(fuzzyCandidates[0]?.id, ollieJob.id);
      assert.equal(fuzzyCandidates[0]?.matchQuality, "fuzzy");
      assert.equal(fuzzy.body.selectedRecord, undefined);
      const unsafeAction: Action = {
        id: "fuzzy-write", tool: "add_job_note", title: "Add a note",
        input: { id: ollieJob.id, note: "Must not apply before confirmation" }, status: "pending",
      };
      assert.throws(() => assertActionTarget(fuzzy.body as SessionState, unsafeAction,
        "Add a note to that job", { type: "page" }, null), /will not guess/);
      const confirmed = await turn("Yes", "add_job_note", {
        id: ollieJob.id, note: "Confirmed fuzzy match",
      });
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
      assert.equal(confirmed.body.selectedRecord.id, ollieJob.id);

      const read = await db.transaction(tx => executeTool(tx, "owner-a", "read_job", { id: ollieJob.id }));
      const jobData = read.data as { linkedRecords: { quotes: Array<Record<string, unknown>> } };
      assert.equal(jobData.linkedRecords.quotes.length, 1);
      assert.equal(jobData.linkedRecords.quotes[0].id, linkedQuote.id);
      assert.equal(jobData.linkedRecords.quotes[0].totalWithVat, 1250);
      assert.equal(jobData.linkedRecords.quotes[0].depositAmount, 250);
      assert.equal(jobData.linkedRecords.quotes[0].depositPaidAmount, 100);
      assert.ok(jobData.linkedRecords.quotes[0].depositPaidAt);
    });
    await t.test("Phase 1: enquiries, customer overview, record timeline, single-match hydration and voice spoken summaries work end-to-end with tenant isolation", async () => {
      const [companyA] = await db.select({ id: companiesTable.id }).from(companiesTable).where(eq(companiesTable.ownerUserId, "owner-a")).limit(1);
      const [phase1Enquiry] = await db.insert(enquiriesTable).values({
        ownerUserId: "owner-a",
        customerName: "Hannah Bennett",
        customerEmail: "hannah.bennett@example.test",
        customerPhone: "07700900555",
        projectType: "Bespoke Alcove Bookcases",
        location: "St Albans",
        description: "Pair of oak alcove bookcases with lower cupboards",
        budget: "£3,500",
        timescale: "Next month",
        status: "survey_required",
        channel: "whatsapp",
        aiSummary: "Customer wants two oak alcove bookcases in St Albans, prefers Friday survey.",
      }).returning();
      const [phase1Quote] = await db.insert(quotesTable).values({
        ownerUserId: "owner-a",
        enquiryId: phase1Enquiry.id,
        documentType: "quote",
        customerDetails: "Hannah Bennett\nhannah.bennett@example.test\n07700900555",
        projectDescription: "Pair of oak alcove bookcases",
        status: "sent",
        proposalStatus: "accepted",
        totalWithVat: "3480.00",
        depositType: "percentage",
        depositPercent: "25",
        depositAmount: "870.00",
        depositPaidAmount: "870.00",
        depositPaidAt: new Date("2026-12-20T10:00:00.000Z"),
        acceptedAt: new Date("2026-12-19T15:00:00.000Z"),
      }).returning();
      const [phase1Job] = await db.insert(jobsTable).values({
        ownerUserId: "owner-a",
        enquiryId: phase1Enquiry.id,
        quoteId: phase1Quote.id,
        customerName: "Hannah Bennett",
        projectType: "Bespoke Alcove Bookcases",
        projectDescription: "Pair of oak alcove bookcases",
        location: "St Albans",
        status: "Scheduled",
        siteSurveyDate: "2026-12-28",
        installationStartDate: "2027-01-12",
      }).returning();
      await db.insert(calendarEventsTable).values({
        companyId: companyA.id,
        ownerUserId: "owner-a",
        jobId: phase1Job.id,
        customerName: "Hannah Bennett",
        title: "Alcove bookcase site survey",
        eventType: "site_survey",
        status: "scheduled",
        startsAt: new Date("2026-12-28T09:30:00.000Z"),
        endsAt: new Date("2026-12-28T10:30:00.000Z"),
        location: "St Albans",
        idempotencyKey: `test-phase1:${randomUUID()}`,
        createdByUserId: "owner-a",
        updatedByUserId: "owner-a",
      });
      await db.insert(enquiryMessagesTable).values({
        enquiryId: phase1Enquiry.id,
        role: "customer",
        content: "Hi, can we book a Friday morning survey?",
        channel: "whatsapp",
      });
      await db.insert(aiCallsTable).values({
        ownerUserId: "owner-a",
        enquiryId: phase1Enquiry.id,
        callerName: "Hannah Bennett",
        callerPhone: "07700900555",
        callStatus: "completed",
        followUpRequired: true,
        followUpNotes: "Confirm Friday morning slot",
      });

      // 1. Search enquiries by phone, email, channel, and statusGroup:"upcoming"
      const byPhone = await db.transaction(tx => executeTool(tx, "owner-a", "search_records", {
        query: "07700900555", recordTypes: ["enquiry"],
      }));
      assert.match(byPhone.text, /Hannah Bennett/);
      assert.equal(byPhone.candidates?.length, 1);
      assert.equal(byPhone.candidates?.[0].id, phase1Enquiry.id);

      const upcomingEnquiries = await db.transaction(tx => executeTool(tx, "owner-a", "search_records", {
        recordTypes: ["enquiry"], statusGroup: "upcoming",
      }));
      assert.ok(upcomingEnquiries.candidates?.some(c => c.type === "enquiry" && c.id === phase1Enquiry.id));

      // 2. read_enquiry returns rich fields, counts, linked quote/deposit/job/schedule, and sets recordType/recordId
      const enquiryRead = await db.transaction(tx => executeTool(tx, "owner-a", "read_enquiry", { id: phase1Enquiry.id }));
      assert.equal(enquiryRead.recordType, "enquiry");
      assert.equal(enquiryRead.recordId, phase1Enquiry.id);
      assert.match(enquiryRead.text, /Hannah Bennett/);
      assert.match(enquiryRead.text, /£3480\.00/);
      assert.match(enquiryRead.text, /deposit £870\.00 paid/);
      assert.match(enquiryRead.text, /Alcove bookcase site survey/);
      const enquiryData = enquiryRead.data as {
        channel: string;
        aiSummary: string;
        linkedRecords: { quotes: unknown[]; jobs: unknown[]; calendarEvents: unknown[]; counts: { messages: number; aiCalls: number } };
      };
      assert.equal(enquiryData.channel, "whatsapp");
      assert.match(enquiryData.aiSummary, /alcove bookcases/);
      assert.equal(enquiryData.linkedRecords.quotes.length, 1);
      assert.equal(enquiryData.linkedRecords.jobs.length, 1);
      assert.equal(enquiryData.linkedRecords.calendarEvents.length, 1);
      assert.equal(enquiryData.linkedRecords.counts.messages, 1);
      assert.equal(enquiryData.linkedRecords.counts.aiCalls, 1);

      // 3. Voice mode receives concrete spoken summaries (not stripped JSON stubs) via single-match hydration + overview + timeline
      await request("/preferences/voice", "PATCH", { voiceRepliesEnabled: true });
      const voiceSession = (await request("/sessions", "POST", { requestId: randomUUID() })).body.id as string;
      const voiceReqId = randomUUID();
      await reserveRealtimeCall("owner-a", voiceSession, voiceReqId, { type: "page", page: "/assistant" });
      await activateRealtimeCall("owner-a", voiceSession, voiceReqId, "phase1-voice-call");

      plannedTurns.push({
        reply: "Checking your enquiries.",
        tool: "search_records",
        input: { query: "Hannah Bennett", recordTypes: ["enquiry"] },
      });
      const voiceEnquiryTurn = await processRealtimeTurn("owner-a", voiceSession, {
        callId: "phase1-voice-call", toolCallId: "p1-enq-1",
        text: "Tell me about Hannah Bennett's enquiry",
        context: { type: "page", page: "/assistant" },
      });
      assert.match(voiceEnquiryTurn.reply, /Hannah Bennett/);
      assert.match(voiceEnquiryTurn.reply, /£3480\.00/);
      assert.match(voiceEnquiryTurn.reply, /deposit £870\.00 paid/);
      assert.match(voiceEnquiryTurn.reply, /Alcove bookcase site survey/);
      assert.equal(voiceEnquiryTurn.session.selectedRecord?.type, "enquiry");
      assert.equal(voiceEnquiryTurn.session.selectedRecord?.id, phase1Enquiry.id);

      // Follow-up in same voice conversation: customer overview + record timeline
      plannedTurns.push({
        reply: "Looking up Hannah Bennett across WorkRate.",
        tool: "read_customer_overview",
        input: { query: "Hannah Bennett" },
      });
      const voiceOverviewTurn = await processRealtimeTurn("owner-a", voiceSession, {
        callId: "phase1-voice-call", toolCallId: "p1-overview-1",
        text: "Give me the full overview for Hannah Bennett",
        context: { type: "page", page: "/assistant" },
      });
      assert.match(voiceOverviewTurn.reply, /1 enquiry/);
      assert.match(voiceOverviewTurn.reply, /1 quote/);
      assert.match(voiceOverviewTurn.reply, /1 job/);
      assert.match(voiceOverviewTurn.reply, /1 calendar event/);
      assert.match(voiceOverviewTurn.reply, /1 AI receptionist call/);

      plannedTurns.push({
        reply: "Checking the enquiry timeline.",
        tool: "read_record_timeline",
        input: { recordType: "enquiry", id: phase1Enquiry.id, limit: 10 },
      });
      const voiceTimelineTurn = await processRealtimeTurn("owner-a", voiceSession, {
        callId: "phase1-voice-call", toolCallId: "p1-timeline-1",
        text: "What's the history on that enquiry?",
        context: { type: "page", page: "/assistant" },
      });
      assert.match(voiceTimelineTurn.reply, /Timeline for Enquiry E-/);
      assert.match(voiceTimelineTurn.reply, /Hannah Bennett/);

      await finishRealtimeCall("owner-a", voiceSession, voiceReqId, "phase1-voice-call");
      await request("/preferences/voice", "PATCH", { voiceRepliesEnabled: false });

      // 4. Tenant isolation: owner-b cannot access owner-a's enquiry, customer overview, or timeline
      await assert.rejects(
        db.transaction(tx => executeTool(tx, "owner-b", "read_enquiry", { id: phase1Enquiry.id })),
        /not found/i,
      );
      await assert.rejects(
        db.transaction(tx => executeTool(tx, "owner-b", "read_record_timeline", { recordType: "enquiry", id: phase1Enquiry.id })),
        /not found/i,
      );
      const ownerBOverview = await db.transaction(tx => executeTool(tx, "owner-b", "read_customer_overview", { query: "Hannah Bennett" }));
      assert.match(ownerBOverview.text, /No authorised records were found/);
      assert.equal(ownerBOverview.candidates?.length, 0);
    });
    await t.test("Phase 1 architectural checks: bounded multi-tool chaining, synthesis, JSON-free text, fallback, write-chain block, customer disambiguation, missing links, and AI receptionist entitlements", async () => {
      const [companyA] = await db.select({ id: companiesTable.id }).from(companiesTable).where(eq(companiesTable.ownerUserId, "owner-a")).limit(1);
      // Seed a fresh latest enquiry with linked quote (deposit paid) for multi-tool chaining
      const [latestEnquiry] = await db.insert(enquiriesTable).values({
        ownerUserId: "owner-a",
        customerName: "claire.latest" === "x" ? "X" : "Claire Henderson",
        customerEmail: "claire.henderson@example.test",
        customerPhone: "07700900888",
        projectType: "Fitted Wardrobe",
        location: "Cambridge",
        description: "Floor-to-ceiling walnut wardrobe",
        status: "quote_sent",
        channel: "widget",
      }).returning();
      const [latestQuote] = await db.insert(quotesTable).values({
        ownerUserId: "owner-a",
        enquiryId: latestEnquiry.id,
        documentType: "quote",
        customerDetails: "Claire Henderson\nclaire.henderson@example.test\n07700900888",
        projectDescription: "Floor-to-ceiling walnut wardrobe",
        status: "sent",
        proposalStatus: "accepted",
        totalWithVat: "4200.00",
        depositType: "percentage",
        depositPercent: "25",
        depositAmount: "1050.00",
        depositPaidAmount: "1050.00",
        depositPaidAt: new Date("2026-12-21T11:30:00.000Z"),
        acceptedAt: new Date("2026-12-21T09:00:00.000Z"),
      }).returning();

      // 1. Multi-tool read-only chaining + natural-language synthesis in TEXT mode (zero raw JSON in user-facing text)
      const chainSession = (await request("/sessions", "POST", { requestId: randomUUID() })).body.id as string;
      const obsBefore = observedContexts.length;
      plannedTurns.push(
        {
          reply: "Checking your latest enquiry.",
          tool: "search_records",
          input: { recordTypes: ["enquiry"], sortBy: "createdAt", sortOrder: "desc", limit: 1 },
        },
        {
          reply: "Checking the enquiry links.",
          tool: "read_enquiry",
          input: { id: latestEnquiry.id },
        },
        {
          reply: "Checking the linked quote payment status.",
          tool: "read_quote",
          input: { id: latestQuote.id },
        },
        {
          reply: `Yes — Claire Henderson from your latest enquiry (E-${latestEnquiry.id}) paid her £1,050.00 deposit on Quote Q-${latestQuote.id} on 21 December 2026.`,
          tool: null,
        },
      );
      const chainRes = await request(`/sessions/${chainSession}/messages`, "POST", {
        requestId: randomUUID(),
        text: "Has the customer from my latest enquiry paid their deposit?",
        context: { type: "page", page: "/dashboard" },
      });
      assert.equal(chainRes.status, 200, JSON.stringify(chainRes.body));
      const textReply = chainRes.body.messages.at(-1).content as string;
      assert.match(textReply, /Claire Henderson/);
      assert.match(textReply, /£1,050\.00 deposit/);
      assert.ok(!textReply.includes('{"') && !textReply.includes("```"), `User-facing text must not contain raw JSON: ${textReply}`);
      const chainActions = chainRes.body.actions.slice(-3);
      assert.deepEqual(chainActions.map((a: { tool: string }) => a.tool), ["search_records", "read_enquiry", "read_quote"]);
      for (const act of chainActions) {
        assert.ok(!act.result.text.includes('{"'), `Read-only action.result.text must not contain raw JSON: ${act.result.text}`);
      }
      const followUpObs = observedContexts.slice(obsBefore + 1) as Array<{ trace?: unknown[]; options?: { allowWriteTools?: boolean; timeoutMs?: number } }>;
      assert.equal(followUpObs.length, 3);
      assert.equal(followUpObs[0].trace?.length, 1);
      assert.equal(followUpObs[0].options?.allowWriteTools, false);
      assert.ok((followUpObs[0].options?.timeoutMs ?? 0) > 0 && (followUpObs[0].options?.timeoutMs ?? 999999) <= 25_000);
      assert.ok((followUpObs[2].options?.timeoutMs ?? 999999) <= (followUpObs[0].options?.timeoutMs ?? 0));
      assert.equal(followUpObs[2].trace?.length, 3);

      // 2. Shared multi-tool reasoning + synthesis in VOICE mode
      await request("/preferences/voice", "PATCH", { voiceRepliesEnabled: true });
      const voiceChainSession = (await request("/sessions", "POST", { requestId: randomUUID() })).body.id as string;
      const voiceChainReq = randomUUID();
      await reserveRealtimeCall("owner-a", voiceChainSession, voiceChainReq, { type: "page", page: "/assistant" });
      await activateRealtimeCall("owner-a", voiceChainSession, voiceChainReq, "phase1-chain-voice");
      plannedTurns.push(
        { reply: "Checking latest enquiry.", tool: "search_records", input: { recordTypes: ["enquiry"], sortBy: "createdAt", sortOrder: "desc", limit: 1 } },
        { reply: "Checking quote.", tool: "read_quote", input: { id: latestQuote.id } },
        { reply: `Yes, Claire Henderson paid her £1,050.00 deposit on Quote Q-${latestQuote.id}.`, tool: null },
      );
      const voiceChainRes = await processRealtimeTurn("owner-a", voiceChainSession, {
        callId: "phase1-chain-voice",
        toolCallId: "vc-chain-1",
        text: "Has the customer from my latest enquiry paid their deposit?",
        context: { type: "page", page: "/assistant" },
      });
      assert.match(voiceChainRes.reply, /Claire Henderson paid her £1,050\.00 deposit/);
      assert.ok(!voiceChainRes.reply.includes('{"'));
      await finishRealtimeCall("owner-a", voiceChainSession, voiceChainReq, "phase1-chain-voice");
      await request("/preferences/voice", "PATCH", { voiceRepliesEnabled: false });

      // 3. Bounded tool-call cap (max 4) + deterministic fallback when synthesis fails
      const capSession = (await request("/sessions", "POST", { requestId: randomUUID() })).body.id as string;
      plannedTurns.push(
        { reply: "Step 1", tool: "search_records", input: { recordTypes: ["enquiry"], sortBy: "createdAt", sortOrder: "desc", limit: 2 } },
        { reply: "Step 2", tool: "read_enquiry", input: { id: latestEnquiry.id } },
        { reply: "Step 3", tool: "read_quote", input: { id: latestQuote.id } },
        { reply: "Step 4", tool: "business_summary", input: {} },
        { reply: "Synthesis failure", tool: null, throwError: true },
      );
      const capRes = await request(`/sessions/${capSession}/messages`, "POST", {
        requestId: randomUUID(),
        text: "Give me a full rundown of the latest enquiry and business totals",
        context: { type: "page", page: "/dashboard" },
      });
      assert.equal(capRes.status, 200, JSON.stringify(capRes.body));
      assert.equal(capRes.body.actions.length, 4, "Read-only chain must stop at MAX_READ_TOOL_STEPS (4)");
      const fallbackReply = capRes.body.messages.at(-1).content as string;
      assert.match(fallbackReply, /Claire Henderson/);
      assert.match(fallbackReply, /All-time business summary/);
      assert.ok(!fallbackReply.includes('{"'), "Deterministic fallback must be plain English without raw JSON");

      // 4. Prohibit autonomous chained write operations during read-only reasoning
      const writeBlockSession = (await request("/sessions", "POST", { requestId: randomUUID() })).body.id as string;
      plannedTurns.push(
        { reply: "Looking up enquiry.", tool: "read_enquiry", input: { id: latestEnquiry.id } },
        { reply: "Updating enquiry automatically.", tool: "update_enquiry", input: { id: latestEnquiry.id, location: "Injected City" } },
        { reply: `Enquiry E-${latestEnquiry.id} is for Claire Henderson in Cambridge. No changes were made automatically.`, tool: null },
      );
      const writeBlockRes = await request(`/sessions/${writeBlockSession}/messages`, "POST", {
        requestId: randomUUID(),
        text: "Check Claire Henderson's enquiry",
        context: { type: "page", page: "/dashboard" },
      });
      assert.equal(writeBlockRes.status, 200, JSON.stringify(writeBlockRes.body));
      assert.equal(writeBlockRes.body.actions.length, 1, "Chained write tool must never be executed or queued autonomously");
      assert.equal(writeBlockRes.body.actions[0].tool, "read_enquiry");
      const [enqAfter] = await db.select({ location: enquiriesTable.location }).from(enquiriesTable).where(eq(enquiriesTable.id, latestEnquiry.id));
      assert.equal(enqAfter.location, "Cambridge");

      // 5. Ambiguous customer handling: different customers with identical names must NOT be combined
      const [samNorth] = await db.insert(enquiriesTable).values({
        ownerUserId: "owner-a",
        customerName: "Sam Carter",
        customerEmail: "sam.north@example.test",
        customerPhone: "07700900111",
        projectType: "Decking",
        location: "Leeds",
        status: "new_enquiry",
      }).returning();
      const [samSouth] = await db.insert(enquiriesTable).values({
        ownerUserId: "owner-a",
        customerName: "Sam Carter",
        customerEmail: "sam.south@example.test",
        customerPhone: "07700900222",
        projectType: "Fencing",
        location: "Bristol",
        status: "reviewing",
      }).returning();
      const ambiguousOverview = await db.transaction(tx => executeTool(tx, "owner-a", "read_customer_overview", { query: "Sam Carter" }));
      assert.equal(ambiguousOverview.recordType, undefined, "Ambiguous customer overview must not auto-select a record");
      assert.match(ambiguousOverview.text, /2 different customers matching "Sam Carter"/);
      assert.match(ambiguousOverview.text, /sam\.north@example\.test/);
      assert.match(ambiguousOverview.text, /sam\.south@example\.test/);
      const ambData = ambiguousOverview.data as { ambiguous: boolean; distinctCustomers: unknown[]; enquiries: unknown[] };
      assert.equal(ambData.ambiguous, true);
      assert.equal(ambData.distinctCustomers.length, 2);
      assert.equal(ambData.enquiries.length, 0, "Different customers' records must not be combined into one list");
      // Narrowing by unique email resolves cleanly to the single customer
      const exactNorth = await db.transaction(tx => executeTool(tx, "owner-a", "read_customer_overview", { query: "sam.north@example.test" }));
      assert.equal((exactNorth.data as { ambiguous: boolean; enquiries: Array<{ id: number }> }).ambiguous, false);
      assert.deepEqual((exactNorth.data as { enquiries: Array<{ id: number }> }).enquiries.map(e => e.id), [samNorth.id]);
      assert.ok(samSouth.id !== samNorth.id);

      // 6. Missing linked records: enquiry with no quote, invoice, or job reports absence cleanly
      const [unlinkedEnquiry] = await db.insert(enquiriesTable).values({
        ownerUserId: "owner-a",
        customerName: "Derek Nolan",
        customerEmail: "derek.nolan@example.test",
        projectType: "Loft Hatch",
        location: "Norwich",
        status: "new_enquiry",
      }).returning();
      const unlinkedRead = await db.transaction(tx => executeTool(tx, "owner-a", "read_enquiry", { id: unlinkedEnquiry.id }));
      const unlinkedData = unlinkedRead.data as { linkedRecords: { quotes: unknown[]; invoices: unknown[]; jobs: unknown[]; calendarEvents: unknown[] } };
      assert.equal(unlinkedData.linkedRecords.quotes.length, 0);
      assert.equal(unlinkedData.linkedRecords.invoices.length, 0);
      assert.equal(unlinkedData.linkedRecords.jobs.length, 0);
      assert.equal(unlinkedData.linkedRecords.calendarEvents.length, 0);
      assert.match(unlinkedRead.text, /Derek Nolan/);

      // 7. AI receptionist entitlement enforcement: tenant without ai_receptionist cannot access AI call info via Assistant
      await db.insert(companiesTable).values({ ownerUserId: "no-receptionist", name: "Core Only Trade" });
      const [nrEnquiry] = await db.insert(enquiriesTable).values({
        ownerUserId: "no-receptionist",
        customerName: "Owen Price",
        customerPhone: "07700900444",
        projectType: "Kitchen Doors",
        status: "new_enquiry",
      }).returning();
      await db.insert(aiCallsTable).values({
        ownerUserId: "no-receptionist",
        enquiryId: nrEnquiry.id,
        callerName: "Owen Price",
        callerPhone: "07700900444",
        callStatus: "completed",
        followUpRequired: true,
        followUpNotes: "Should be gated",
      });
      const nrEnquiryRead = await db.transaction(tx => executeTool(tx, "no-receptionist", "read_enquiry", { id: nrEnquiry.id }));
      assert.equal((nrEnquiryRead.data as { linkedRecords: { counts: { aiCalls: number } } }).linkedRecords.counts.aiCalls, 0);
      const nrOverview = await db.transaction(tx => executeTool(tx, "no-receptionist", "read_customer_overview", { query: "Owen Price" }));
      assert.equal((nrOverview.data as { aiCalls: unknown[] }).aiCalls.length, 0);
      assert.ok(!/AI receptionist/i.test(nrOverview.text));
      await assert.rejects(
        db.transaction(tx => executeTool(tx, "no-receptionist", "read_record_timeline", { recordType: "enquiry", id: nrEnquiry.id, category: "calls" })),
        /AI Receptionist is not included/i,
      );
      const nrTimeline = await db.transaction(tx => executeTool(tx, "no-receptionist", "read_record_timeline", { recordType: "enquiry", id: nrEnquiry.id }));
      assert.ok(!(nrTimeline.data as { events: Array<{ category: string }> }).events.some(ev => ev.category === "calls"));
      assert.ok(companyA.id > 0);
    });
    await t.test("Phase 1.1: follow-ups, choices, named approvals and voice approval work from server memory alone", async () => {
      // Earlier tests use much of the synthetic daily allowance.
      await pool.query("delete from assistant_actions where action='provider_request'");
      const newSession = async () => (await request("/sessions", "POST", { requestId: randomUUID() })).body.id as string;
      const say = async (sid: string, text: string, context: Record<string, unknown> = { type: "page", page: "/dashboard" }) => {
        const res = await request(`/sessions/${sid}/messages`, "POST", { requestId: randomUUID(), text, context });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        return res.body;
      };
      const reply = (body: any) => body.messages.at(-1).content as string;
      const decide = async (sid: string, actionId: string) =>
        (await request(`/sessions/${sid}/actions/${actionId}`, "POST", { decision: "approve" })).body;
      const [wardrobe] = await db.insert(jobsTable).values({ ownerUserId: "owner-a", customerName: "Priya Nair", projectType: "Wardrobe", location: "Derby" }).returning();
      const [stairs] = await db.insert(jobsTable).values({ ownerUserId: "owner-a", customerName: "Priya Nair", projectType: "Staircase", location: "Derby" }).returning();
      const notes = async (id: number) => (await pool!.query("select notes from jobs where id=$1", [id])).rows[0].notes;

      // Several matches, then "the wardrobe one" resumes the original instruction.
      const sid = await newSession();
      plannedTurns.push(
        { reply: "Looking.", tool: "search_records", input: { query: "Priya Nair", recordTypes: ["job"] } },
        { reply: "Is it the wardrobe or the staircase?", tool: null },
      );
      const asked = await say(sid, "Add a note to Priya Nair's job: bring the oak samples");
      assert.equal(asked.actions.filter((a: any) => a.status === "pending").length, 0);
      plannedTurns.push({ reply: "Done!", tool: "add_job_note", input: state => ({ id: state.memory.focus.job.id, note: "bring the oak samples" }) });
      const chosen = await say(sid, "The wardrobe one");
      const proposal = chosen.actions.at(-1);
      assert.equal(proposal.status, "pending");
      assert.equal(proposal.input.id, wardrobe.id);
      assert.match(proposal.preview, /Priya Nair's Wardrobe job/);
      assert.match(reply(chosen), /Nothing has changed yet/);
      assert.ok(!/Done!/.test(reply(chosen)), "The model cannot word a pending change as complete");
      assert.equal(await notes(wardrobe.id), null);

      // Find-and-change in one turn: a single search hit leads straight to a proposal.
      const oneTurn = await newSession();
      plannedTurns.push(
        { reply: "Looking.", tool: "search_records", input: { query: "Priya Staircase", recordTypes: ["job"] } },
        { reply: "Preparing.", tool: "add_job_note", input: state => ({ id: state.memory.focus.job.id, note: "Check the newel post" }) },
      );
      const direct = await say(oneTurn, "Find Priya's staircase job and add a note: check the newel post");
      assert.equal(direct.actions.at(-1).status, "pending");
      assert.equal(direct.actions.at(-1).input.id, stairs.id);
      assert.equal(await notes(stairs.id), null, "A chained write is only ever a proposal");

      // A change with an unclear target offers named choices, never an internal number.
      const unclear = await newSession();
      plannedTurns.push(
        { reply: "Looking.", tool: "search_records", input: { query: "Priya Nair", recordTypes: ["job"] } },
        { reply: "Preparing.", tool: "add_job_note", input: { id: wardrobe.id, note: "Guessed" } },
      );
      const offered = await say(unclear, "Add a note to Priya's job");
      assert.equal(offered.actions.filter((a: any) => a.status === "pending").length, 0);
      assert.match(reply(offered), /Priya Nair, (Wardrobe|Staircase)/);
      assert.ok(!/job number/i.test(reply(offered)) && !reply(offered).includes('{"'));

      // Cost correction: the cost ID comes from server memory, not from the test.
      const jobPage = { type: "job", id: wardrobe.id, page: `/jobs/${wardrobe.id}` };
      const costSession = await newSession();
      plannedTurns.push({ reply: "Prepared.", tool: "add_job_cost", input: { id: wardrobe.id, items: [{ kind: "materials", description: "Oak", amount: 340 }] } });
      const cost = await say(costSession, "Add £340 for oak", jobPage);
      await decide(costSession, cost.actions.at(-1).id);
      plannedTurns.push({ reply: "Prepared.", tool: "update_job_cost", input: state => {
        const item = state.memory.recent.find((entry: any) => entry.kind === "job_cost");
        return { id: item.jobId, costId: item.id, kind: item.costKind, amount: 360 };
      } });
      const correction = await say(costSession, "Actually make that £360", jobPage);
      assert.match(correction.actions.at(-1).preview, /Change cost #\d+ on Priya Nair's Job J-\d+: Oak to Oak; amount £340\.00 to £360\.00/);
      await decide(costSession, correction.actions.at(-1).id);
      assert.equal((await pool!.query("select actual_cost from job_material_usages where job_id=$1 and name='Oak'", [wardrobe.id])).rows[0].actual_cost, "360.00");

      // A second correction away from any job page still targets the cost just added.
      const away = await newSession();
      plannedTurns.push(
        { reply: "Looking.", tool: "search_records", input: { query: "Priya Staircase", recordTypes: ["job"] } },
        { reply: "Preparing.", tool: "add_job_cost", input: state => ({ id: state.memory.focus.job.id, items: [{ kind: "materials", description: "Newel", amount: 80 }] }) },
      );
      const newel = await say(away, "Find Priya's staircase job and add £80 for a newel");
      await decide(away, newel.actions.at(-1).id);
      plannedTurns.push({ reply: "Prepared.", tool: "update_job_cost", input: state => {
        const item = state.memory.recent.find((entry: any) => entry.kind === "job_cost");
        return { id: item.jobId, costId: item.id, kind: item.costKind, amount: 85 };
      } });
      const fixed = await say(away, "Actually make that £85");
      assert.match(fixed.actions.at(-1).preview, /Priya Nair's Job J-\d+/);
      assert.equal(fixed.memory.focus.job.customerName, "Priya Nair", "Approval keeps the record's name");

      // Appointment change after a calendar read, away from any record page.
      const [companyA] = await db.select({ id: companiesTable.id }).from(companiesTable).where(eq(companiesTable.ownerUserId, "owner-a")).limit(1);
      const [event] = await db.insert(calendarEventsTable).values({
        companyId: companyA.id, ownerUserId: "owner-a", customerName: "Priya Nair", title: "Fitting visit", eventType: "fitting",
        status: "scheduled", startsAt: new Date("2027-02-03T10:00:00Z"), endsAt: new Date("2027-02-03T11:00:00Z"),
        idempotencyKey: `test-11:${randomUUID()}`, createdByUserId: "owner-a", updatedByUserId: "owner-a",
      }).returning();
      const calendarSession = await newSession();
      plannedTurns.push(
        { reply: "Checking.", tool: "read_calendar_events", input: { from: "2027-02-03T00:00:00Z", to: "2027-02-04T00:00:00Z" } },
        { reply: "One fitting visit at 10.", tool: null },
      );
      await say(calendarSession, "What's on the 3rd of February?");
      plannedTurns.push({ reply: "Prepared.", tool: "update_calendar_event", input: state => ({
        id: state.memory.recent.find((entry: any) => entry.kind === "calendar_event").id,
        startsAt: "2027-02-03T15:00:00Z", endsAt: "2027-02-03T16:00:00Z",
      }) });
      const moved = await say(calendarSession, "Move that appointment to 3pm");
      assert.equal(moved.actions.at(-1).input.id, event.id);
      assert.match(moved.actions.at(-1).preview, /Fitting visit for Priya Nair/);
      const movedApproval = await request(`/sessions/${calendarSession}/actions/${moved.actions.at(-1).id}`, "POST", { decision: "approve" });
      assert.equal(movedApproval.status, 200, JSON.stringify(movedApproval.body));
      assert.match(movedApproval.body.actions.at(-1).result.text, /^I've updated Fitting visit for Priya Nair\./);

      // The real provider puts those IDs in front of the model.
      const hadKey = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY ??= "synthetic-test-key";
      try {
        setGeneratedQuoteData({ reply: "ok", tool: null } as never);
        await realPlanTurn(moved, "Make it 4pm", { type: "page" }, null);
        const system = (globalThis as any).__lastOpenAIRequest.messages[0].content as string;
        assert.match(system, /Speak as the active office manager in first person: use I, me, and my/);
        assert.match(system, /WorkRate is the application you operate, not a separate person or assistant/);
        assert.match(system, /"I'm updating that now".*"I've updated your enquiry"/);
        assert.doesNotMatch(system, /WorkRate will return its result/);
        // Stored JSON reorders keys, so read the memory block rather than matching a string.
        const memory = JSON.parse(system.match(/Conversation memory \([^)]*\): (\{.*\})\./)![1]);
        assert.ok(memory.recentItems.some((item: any) => item.kind === "calendar_event" && item.id === event.id), "Event ID must reach the model");
      } finally { if (hadKey === undefined) delete process.env.OPENAI_API_KEY; }

      // A record chosen on another record's page stays chosen until the user navigates.
      const pageSession = await newSession();
      plannedTurns.push(
        { reply: "Looking.", tool: "search_records", input: { query: "Priya Staircase", recordTypes: ["job"] } },
        { reply: "Found the staircase job.", tool: null },
      );
      await say(pageSession, "Find Priya's staircase job", jobPage);
      plannedTurns.push({ reply: "Prepared.", tool: "add_job_note", input: { id: stairs.id, note: "Second turn" } });
      assert.equal((await say(pageSession, "Add a note saying second turn", jobPage)).actions.at(-1).input.id, stairs.id);
      plannedTurns.push({ reply: "Prepared.", tool: "add_job_note", input: { id: stairs.id, note: "Wrong page" } });
      const elsewhere = await say(pageSession, "Add a note to this job", jobPage);
      assert.ok(!elsewhere.actions.some((a: any) => a.input.note === "Wrong page" && a.status === "pending"), "'This job' means the page");
      assert.match(reply(elsewhere), /1\) Priya Nair, Wardrobe.*2\) Priya Nair, Staircase/);

      // Voice: natural approval phrases, ordinal approval, and no stale page after navigating.
      await request("/preferences/voice", "PATCH", { voiceRepliesEnabled: true });
      const voice = await newSession();
      const voiceRequest = randomUUID();
      await reserveRealtimeCall("owner-a", voice, voiceRequest, jobPage as never, { inputMode: "push_to_talk" });
      await activateRealtimeCall("owner-a", voice, voiceRequest, "phase11-call");
      let step = 0;
      const speak = (text: string, context: Record<string, unknown> = jobPage) => processRealtimeTurn("owner-a", voice, {
        callId: "phase11-call", toolCallId: `p11-${step++}`, text, context: context as never,
      });
      plannedTurns.push({ reply: "Prepared.", tool: "add_job_note", input: { id: wardrobe.id, note: "Voice one" } });
      const first = await speak("Add a note saying voice one");
      assert.match(first.reply, /Priya Nair's Wardrobe job/);
      await speak("Yes, go ahead");
      assert.match(await notes(wardrobe.id), /Voice one/);
      plannedTurns.push({ reply: "Prepared.", tool: "add_job_note", input: { id: wardrobe.id, note: "Voice two" } });
      await speak("Add a note saying voice two");
      plannedTurns.push({ reply: "Prepared.", tool: "add_job_note", input: { id: wardrobe.id, note: "Voice three" } });
      const two = await speak("Add a note saying voice three");
      assert.match(two.reply, /1\) Add the note "Voice two".*2\) Add the note "Voice three"/);
      await speak("Approve the second one");
      assert.match(await notes(wardrobe.id), /Voice three/);
      assert.ok(!(await notes(wardrobe.id)).includes("Voice two"));
      // The job changed after "Voice two" was drafted, so approving it now is refused.
      const stale = await speak("Yes please");
      assert.equal(stale.session.actions.find(action => action.input.note === "Voice two")?.status, "failed");
      assert.ok(!(await notes(wardrobe.id)).includes("Voice two"));

      const [firstVoiceCost, secondVoiceCost] = await db.insert(jobOtherDirectCostsTable).values([
        {
          jobId: wardrobe.id, companyId: companyA.id, ownerUserId: "owner-a", description: "Parking",
          category: "Travel", actualCost: "20.00", sourceType: "manual", confirmationState: "confirmed",
          confirmedByUserId: "owner-a", createdByUserId: "owner-a", updatedByUserId: "owner-a",
        },
        {
          jobId: wardrobe.id, companyId: companyA.id, ownerUserId: "owner-a", description: "Delivery",
          category: "Transport", actualCost: "15.00", sourceType: "manual", confirmationState: "confirmed",
          confirmedByUserId: "owner-a", createdByUserId: "owner-a", updatedByUserId: "owner-a",
        },
      ]).returning();
      plannedTurns.push(
        { reply: "Reading Job costs.", tool: "read_job_costs", input: { id: wardrobe.id } },
        { reply: "Preparing the Parking correction.", tool: "update_job_cost", input: {
          id: wardrobe.id, costId: firstVoiceCost.id, kind: "direct", amount: 22,
        } },
      );
      const firstCostProposal = await speak("Change Parking to £22", jobPage);
      assert.match(firstCostProposal.reply, /Priya Nair's Job J-\d+.*Parking.*£20\.00 to £22\.00/);
      plannedTurns.push(
        { reply: "Reading Job costs.", tool: "read_job_costs", input: { id: wardrobe.id } },
        { reply: "Preparing the Delivery correction.", tool: "update_job_cost", input: {
          id: wardrobe.id, costId: secondVoiceCost.id, kind: "direct", description: "Courier delivery", amount: 18,
        } },
      );
      const secondCostProposal = await speak("Change Delivery to Courier delivery for £18", jobPage);
      assert.match(secondCostProposal.reply, /First:|1\)/);
      assert.equal((await pool!.query("select actual_cost from job_other_direct_costs where id=$1", [firstVoiceCost.id])).rows[0].actual_cost, "20.00");
      assert.equal((await pool!.query("select actual_cost from job_other_direct_costs where id=$1", [secondVoiceCost.id])).rows[0].actual_cost, "15.00");
      const voiceCostApproval = await speak("Approve the second one", jobPage);
      assert.equal(voiceCostApproval.session.actions.find(action => action.id === secondCostProposal.session.actions.at(-1).id)?.status, "succeeded");
      assert.match(voiceCostApproval.reply, /I've updated cost #\d+ on Priya Nair's Job J-\d+/);
      assert.equal((await pool!.query("select actual_cost from job_other_direct_costs where id=$1", [firstVoiceCost.id])).rows[0].actual_cost, "20.00");
      assert.deepEqual(
        (await pool!.query("select description, actual_cost from job_other_direct_costs where id=$1", [secondVoiceCost.id])).rows[0],
        { description: "Courier delivery", actual_cost: "18.00" },
      );
      const invalidVoiceOrdinal = await speak("Approve the second one", jobPage);
      assert.match(invalidVoiceOrdinal.reply, /nothing was changed/i);
      assert.equal(invalidVoiceOrdinal.session.actions.find(action => action.id === firstCostProposal.session.actions.at(-1).id)?.status, "pending");
      assert.equal((await pool!.query("select actual_cost from job_other_direct_costs where id=$1", [firstVoiceCost.id])).rows[0].actual_cost, "20.00");
      const before = observedContexts.length;
      plannedTurns.push({ reply: "Which record?", tool: null });
      await speak("How are things looking", { type: "page", page: "/dashboard" });
      assert.equal((observedContexts[before] as any).context.type, "page", "Navigating away releases the starting job");
      await finishRealtimeCall("owner-a", voice, voiceRequest, "phase11-call");
      await request("/preferences/voice", "PATCH", { voiceRepliesEnabled: false });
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
