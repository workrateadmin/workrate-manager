import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { apiErrorHandler, cloudTraceFields, safeErrorDiagnostics } from "../src/lib/http-error-diagnostics";

for (const level of ["info", "silent", "fatal"]) {
  test(`production failures return correlated JSON and emit safe stdout logs at LOG_LEVEL=${level}`, () => {
    const run = spawnSync(process.execPath, [fileURLToPath(new URL("./http-errors.fixture.js", import.meta.url))], {
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "production", LOG_LEVEL: level, GOOGLE_CLOUD_PROJECT: "project-0f83844f-c2f9-4915-97c" },
      timeout: 15000,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, "");
    assert.doesNotMatch(run.stdout, /secret-value|customer-private|spoofed-id|Failed query|INSERT INTO|Bearer/);
    const entries = run.stdout.trim().split("\n").map((line) => JSON.parse(line));
    const responses = entries.filter((entry) => entry.fixtureResponse);
    const failures = entries.filter((entry) => entry.event === "api_request_failed");
    assert.equal(responses.length, 4);
    assert.equal(failures.length, 4);
    assert.deepEqual(responses.map((entry) => entry.status), [500, 500, 400, 401]);
    for (const response of responses) {
      assert.match(response.contentType, /^application\/json/);
      assert.match(response.requestId, /^[0-9a-f-]{36}$/);
      assert.equal(response.body.requestId, response.requestId);
      assert.equal(typeof response.body.error, "string");
      assert.equal(response.body.stack, undefined);
      assert.equal(response.body.diagnostic, undefined);
      assert.equal(response.body.createdQuoteId, undefined);
      const log = failures.find((entry) => entry.requestId === response.requestId);
      assert.ok(log);
      assert.equal(log.severity, "ERROR");
      assert.equal(log.traceId, "175af6c86504377472621631317f935c");
      assert.equal(log["logging.googleapis.com/trace"],
        "projects/project-0f83844f-c2f9-4915-97c/traces/175af6c86504377472621631317f935c");
    }
    const database = failures.find((entry) => entry.stage === "database_insert");
    assert.equal(database.diagnostic.cause.code, "23505");
    assert.equal(database.diagnostic.cause.table, "quotes");
    assert.equal(database.diagnostic.cause.constraint, "quotes_pkey");
    assert.match(database.diagnostic.stack, /http-errors.fixture/);
    const validation = failures.find((entry) => entry.stage === "response_validation");
    assert.equal(validation.createdQuoteId, 123);
    assert.equal(validation.diagnostic.type, "ZodError");
    assert.deepEqual(validation.diagnostic.issues[0].path, ["total"]);
    assert.equal(validation.diagnostic.issues[0].code, "invalid_type");
  });
}

test("diagnostics bound recursive causes and omit arbitrary error metadata", () => {
  const error: any = new Error("private");
  error.cause = { cause: error };
  error.params = ["private"];
  const serialized = JSON.stringify(safeErrorDiagnostics(error));
  assert.doesNotMatch(serialized, /private|params/);
  assert.match(serialized, /TruncatedCause/);
  assert.deepEqual(cloudTraceFields({ headers: { "x-cloud-trace-context": "invalid token" } }), {});
});

test("multiline SQL messages cannot inject sensitive values as fake stack frames", () => {
  const error = Object.assign(new Error('query\n    at secret-value (/private:1:2)'), {
    cause: Object.assign(new Error('column "customer_name" does not exist'), { code: "42703" }),
  });
  const diagnostic = safeErrorDiagnostics(error);
  assert.doesNotMatch(JSON.stringify(diagnostic), /secret-value|query/);
  assert.match(diagnostic.stack as string, /http-errors.test/);
  assert.equal((diagnostic.cause as any).column, "customer_name");
});

test("already-started responses are delegated without attempting another JSON response", () => {
  let delegated: unknown;
  const error = new Error("private");
  const request: any = { id: "test", headers: {}, log: { child: () => ({ error() {} }) } };
  const response: any = { headersSent: true, locals: {}, status() { assert.fail("Cannot set headers"); } };
  apiErrorHandler(error, request, response, (nextError) => { delegated = nextError; });
  assert.ok(delegated instanceof Error);
  assert.notEqual(delegated, error);
  assert.doesNotMatch((delegated as Error).message, /private/);
});
