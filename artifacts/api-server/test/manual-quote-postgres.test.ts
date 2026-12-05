import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import express from "express";
import type { pool as applicationPool } from "@workspace/db";
import { getTableColumns } from "drizzle-orm";
import { configureTestDatabase, companiesTable, enquiriesTable, jobsTable, quotesTable, providerCalls, pdfCalls } from "./manual-quote-postgres-context";
import manualQuotesRouter from "../src/routes/manual-quotes";
import proposalsRouter from "../src/routes/proposals";

const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// pg belongs to the existing DB package; do not add or change dependencies.
const { Pool } = createRequire(path.resolve(apiDir, "../../lib/db/package.json"))("pg");

test("manual quote lifecycle uses only the existing production quote columns in real PostgreSQL", async (t) => {
  // Disposable cluster, private Unix socket, no TCP listener and no application
  // DATABASE_URL. All writes are synthetic and removed with this test cluster.
  const directory = await mkdtemp(path.join(tmpdir(), "quote-schema-"));
  const data = path.join(directory, "data");
  let started = false;
  let pool: typeof applicationPool | undefined;
  let server: ReturnType<ReturnType<typeof express>["listen"]> | undefined;
  const command = (program: string, args: string[]) => {
    const result = spawnSync(program, args, { encoding: "utf8" });
    assert.equal(result.status, 0, `${program}: ${result.stderr || result.stdout || result.error}`);
  };
  try {
    command("initdb", ["-D", data, "--auth=trust", "--no-instructions"]);
    command("pg_ctl", ["-D", data, "-l", path.join(directory, "postgres.log"),
      "-o", `-F -h '' -k ${directory} -p 55493`, "-w", "start"]);
    started = true;
    pool = new Pool({ host: directory, port: 55493, user: userInfo().username, database: "postgres" });
    configureTestDatabase(pool);
    await pool.query(await readFile(path.join(apiDir, "test/fixtures/quotes-production-schema.sql"), "utf8"));
    for (const column of Object.values(getTableColumns(jobsTable))) {
      if (column.name !== "id") await pool.query(`ALTER TABLE jobs ADD COLUMN "${column.name}" ${column.getSQLType()}`);
    }
    // Only quote schema is the captured production fixture. An empty companies
    // table lets issuing execute its ordinary branding lookup without providers.
    for (const [name, table] of [["companies", companiesTable], ["enquiries", enquiriesTable]] as const) {
      await pool.query(`CREATE TABLE ${name} (${Object.values(getTableColumns(table))
        .map((column) => `"${column.name}" ${column.getSQLType()}`).join(", ")})`);
    }
    await pool.query("INSERT INTO companies (id, owner_user_id, name, terms_and_conditions, document_mode, logo_url, brand_colour_primary, brand_colour_secondary, company_reg_number, bank_payment_details, deposit_payment_instructions) VALUES (1, 'synthetic-owner', 'Synthetic Business', 'Company terms', 'custom', '/objects/uploads/test.png', '#123456', '#abcdef', '12345678', 'Private bank details', 'Private deposit instructions')");
    const actual = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'quotes' ORDER BY column_name");
    assert.deepEqual(Object.values(getTableColumns(quotesTable)).map((column) => column.name).sort(),
      actual.rows.map((row) => row.column_name));
    const app = express();
    app.use(express.json());
    app.use("/api/quotes", manualQuotesRouter);
    app.use("/api", proposalsRouter);
    app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ error: error.message });
    });
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const request = async (url: string, method = "GET", body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${address.port}${url}`, {
        method, headers: { "content-type": "application/json", "x-test-owner": "synthetic-owner" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    };
    const requestPdf = async (url: string) => fetch(`http://127.0.0.1:${address.port}${url}`, {
      headers: { "x-test-owner": "synthetic-owner" },
    });
    const input = {
      customerName: "Synthetic Customer", customerEmail: "synthetic@example.test", customerPhone: "00000",
      projectType: "Repair", location: "Test site", projectDescription: "Synthetic work only",
      lineItems: [{ description: "Labour", quantity: 2.5, unitPrice: 120.5 }],
      vatRate: 20, depositType: "percentage", depositPercent: 25,
      notes: "Test notes", termsAndConditions: "Test terms",
    };
    let id: number;
    let token: string;
    await t.test("POST inserts a standalone quote and returns all entered details", async () => {
      const created = await request("/api/quotes", "POST", input);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      id = created.body.id;
      assert.equal(created.body.enquiryId, null);
      assert.equal(created.body.customerName, input.customerName);
      assert.equal(created.body.customerPhone, input.customerPhone);
      assert.equal(created.body.projectType, input.projectType);
      assert.equal(created.body.location, input.location);
      assert.equal(created.body.termsAndConditions, input.termsAndConditions);
      assert.equal(created.body.totalWithVat, 361.5);
      assert.equal(created.body.lineItems[0].unit, null);
      const stored = await pool!.query("SELECT * FROM quotes WHERE id=$1", [id]);
      assert.equal(stored.rows[0].enquiry_id, null);
      assert.equal(stored.rows[0].customer_details, "Synthetic Customer\nsynthetic@example.test\n00000");
      assert.equal(stored.rows[0].owner_user_id, "synthetic-owner");
      const branding = JSON.parse(stored.rows[0].branding_snapshot);
      assert.equal(branding.manualQuoteDetails.location, "Test site");
      assert.equal(branding.name, "Synthetic Business");
      assert.equal(branding.logoUrl, "/objects/uploads/test.png");
      assert.equal(branding.companyRegNumber, "12345678");
      const pdfResponse = await requestPdf(`/api/quotes/${id!}/pdf`);
      assert.equal(pdfResponse.status, 200);
      assert.match(pdfResponse.headers.get("content-type") ?? "", /application\/pdf/);
      await pdfResponse.arrayBuffer();
      assert.equal(pdfCalls.at(-1)?.brandingSnapshot, stored.rows[0].branding_snapshot);
      assert.equal((pdfCalls.at(-1)?.company as Record<string, unknown>).documentMode, "custom");
      assert.equal(providerCalls.length, 0);
    });
    await t.test("GET reopens and PATCH updates without nonexistent columns", async () => {
      const reopened = await request(`/api/quotes/${id!}`);
      assert.equal(reopened.status, 200);
      assert.equal(reopened.body.customerName, input.customerName);
      const updated = await request(`/api/quotes/${id!}`, "PATCH", {
        customerName: "Updated Customer", location: "Updated site", termsAndConditions: "Updated terms",
        lineItems: [{ description: "Updated labour", quantity: 3, unit: "hours", unitPrice: 100 }],
      });
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
      const reloaded = await request(`/api/quotes/${id!}`);
      assert.equal(reloaded.body.customerName, "Updated Customer");
      assert.equal(reloaded.body.customerPhone, "00000");
      assert.equal(reloaded.body.location, "Updated site");
      assert.equal(reloaded.body.totalWithVat, 360);
      assert.equal(reloaded.body.termsAndConditions, "Updated terms");
    });
    await t.test("issuing retains manual details and acceptance works without an enquiry", async () => {
      const issued = await request(`/api/quotes/${id!}/approve-and-send`, "POST");
      assert.equal(issued.status, 200, JSON.stringify(issued.body));
      assert.equal(issued.body.customerName, "Updated Customer");
      assert.equal(issued.body.location, "Updated site");
      assert.equal(issued.body.termsAndConditions, "Updated terms");
      const stored = await pool!.query("SELECT branding_snapshot FROM quotes WHERE id=$1", [id!]);
      const snapshot = JSON.parse(stored.rows[0].branding_snapshot);
      assert.equal(snapshot.name, "Synthetic Business");
      assert.equal(snapshot.termsAndConditions, "Updated terms");
      assert.equal(snapshot.manualQuoteDetails.customerName, "Updated Customer");
      token = issued.body.proposalToken;
      assert.ok(token);
      assert.equal(providerCalls.length, 1); // Test double only; no actual email.
      const publicProposal = await request(`/api/proposals/${token}`);
      assert.equal(publicProposal.status, 200, JSON.stringify(publicProposal.body));
      assert.equal(publicProposal.body.company.name, "Synthetic Business");
      assert.equal(publicProposal.body.company.termsAndConditions, "Updated terms");
      assert.equal(publicProposal.body.company.logoUrl, "/objects/uploads/test.png");
      assert.equal(publicProposal.body.company.documentMode, "custom");
      assert.equal(publicProposal.body.company.brandColourSecondary, "#abcdef");
      assert.equal(publicProposal.body.company.companyRegNumber, "12345678");
      assert.equal(publicProposal.body.company.bankPaymentDetails, undefined);
      assert.equal(publicProposal.body.company.depositPaymentInstructions, undefined);
      assert.equal(JSON.stringify(publicProposal.body).includes("manualQuoteDetails"), false);
      // A metadata-only legacy/manual snapshot must fall back to the very same
      // tenant company used for invoice branding, without exposing payment data.
      await pool!.query("UPDATE quotes SET branding_snapshot=$1 WHERE id=$2", [
        JSON.stringify({ manualQuoteDetails: snapshot.manualQuoteDetails }), id!,
      ]);
      const legacyPdf = await requestPdf(`/api/quotes/${id!}/pdf`);
      assert.equal(legacyPdf.status, 200);
      await legacyPdf.arrayBuffer();
      assert.deepEqual(pdfCalls.at(-1)?.brandingSnapshot, JSON.stringify({ manualQuoteDetails: snapshot.manualQuoteDetails }));
      assert.equal((pdfCalls.at(-1)?.company as Record<string, unknown>).documentMode, "custom");
      assert.equal((pdfCalls.at(-1)?.company as Record<string, unknown>).logoUrl, "/objects/uploads/test.png");
      const fallback = await request(`/api/proposals/${token}`);
      assert.equal(fallback.body.company.name, "Synthetic Business");
      assert.equal(fallback.body.company.logoUrl, "/objects/uploads/test.png");
      assert.equal(fallback.body.company.bankPaymentDetails, undefined);
      await pool!.query("UPDATE quotes SET branding_snapshot=$1 WHERE id=$2", [JSON.stringify(snapshot), id!]);
      const accepted = await request(`/api/proposals/${token}/respond`, "POST", {
        action: "accept", name: "Synthetic Customer",
      });
      assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
      const reloaded = await request(`/api/quotes/${id!}`);
      assert.equal(reloaded.body.proposalStatus, "accepted");
      assert.equal(reloaded.body.location, "Updated site");
    });
    await t.test("manual and enquiry quotes list together using their existing customer sources", async () => {
      await pool!.query("INSERT INTO enquiries (id, owner_user_id, customer_name, project_type, status) VALUES (101, 'synthetic-owner', 'Enquiry Customer', 'Enquiry repair', 'reviewing')");
      await pool!.query("INSERT INTO quotes (enquiry_id, customer_details) VALUES (101, 'Legacy customer details')");
      const listed = await request("/api/quotes");
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      assert.equal(listed.body.length, 2);
      const manual = listed.body.find((row: { enquiryId: number | null }) => row.enquiryId === null);
      assert.equal(manual.customerName, "Updated Customer");
      assert.equal(manual.location, "Updated site");
      assert.equal(manual.projectType, "Repair");
      const enquiry = listed.body.find((row: { enquiryId: number | null }) => row.enquiryId === 101);
      assert.equal(enquiry.customerName, "Enquiry Customer");
      assert.equal(enquiry.projectType, "Enquiry repair");
    });
    await t.test("required fields and numeric validation remain enforced", async () => {
      for (const invalid of [
        { ...input, customerName: "" },
        { ...input, lineItems: [] },
        { ...input, lineItems: [{ description: "Labour", quantity: "2", unitPrice: 100 }] },
        { ...input, lineItems: [{ description: "Labour", quantity: 0, unitPrice: 100 }] },
        { ...input, vatRate: 101 },
        { ...input, depositPercent: 101 },
      ]) assert.equal((await request("/api/quotes", "POST", invalid)).status, 400);
      const count = await pool!.query("SELECT count(*)::integer AS count FROM quotes");
      assert.equal(count.rows[0].count, 2);
    });
  } finally {
    if (server) { server.close(); await once(server, "close"); }
    await pool?.end();
    if (started) command("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
    await rm(directory, { recursive: true, force: true });
  }
});
