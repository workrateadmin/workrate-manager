import express from "express";
import { once } from "node:events";
import { z } from "zod/v4";
import { logger } from "../src/lib/logger";
import { apiErrorHandler, requestLogging } from "../src/lib/http-error-diagnostics";

// No application startup imports, database connection, storage or provider calls.
const app = express();
app.use(requestLogging(logger));
app.use(express.json());
app.post("/api/quotes", async (_req, res) => {
  res.locals.quoteCreationStage = "database_insert";
  const cause = Object.assign(new Error("duplicate customer-private@example.test password=secret-value"), {
    code: "23505", table: "quotes", constraint: "quotes_pkey",
    detail: "Key (email)=(customer-private@example.test) already exists",
    query: "INSERT secret-value", parameters: ["secret-value"],
  });
  throw new Error("Failed query: INSERT INTO quotes ... customer-private@example.test secret-value", { cause });
});
app.get("/api/serialize", async (_req, res) => {
  res.locals.quoteCreationStage = "response_validation";
  res.locals.createdQuoteId = 123;
  z.object({ total: z.number() }).parse({ total: "secret-value" });
});
app.get("/api/auth-failure", () => {
  throw Object.assign(new Error("token=secret-value"), { status: 401 });
});
app.use(apiErrorHandler);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw new Error("Missing test listener");
const origin = `http://127.0.0.1:${address.port}`;
try {
  const requests = [
    ["/api/quotes?token=secret-value", { method: "POST", body: JSON.stringify({ customerEmail: "customer-private@example.test" }) }],
    ["/api/serialize", {}],
    ["/api/quotes", { method: "POST", body: '{"secret-value":' }],
    ["/api/auth-failure", {}],
  ] as const;
  for (const [url, options] of requests) {
    const response = await fetch(origin + url, {
      ...options,
      headers: {
        "content-type": "application/json",
        "authorization": "Bearer secret-value",
        "cookie": "session=secret-value",
        "x-request-id": "spoofed-id",
        "x-cloud-trace-context": "175af6c86504377472621631317f935c/123;o=1",
      },
    });
    process.stdout.write(JSON.stringify({
      fixtureResponse: url.split("?")[0],
      status: response.status,
      contentType: response.headers.get("content-type"),
      requestId: response.headers.get("x-request-id"),
      body: await response.json(),
    }) + "\n");
  }
} finally {
  server.close();
  await once(server, "close");
}
