import { randomUUID } from "node:crypto";
import type { ErrorRequestHandler } from "express";
import pinoHttp from "pino-http";
import type { Logger } from "pino";

// Do not serialize arbitrary Error properties: Drizzle embeds SQL and parameter
// values in its message, and PostgreSQL detail can contain customer data.
export function safeErrorDiagnostics(error: unknown, depth = 0): Record<string, unknown> {
  if (depth > 4) return { type: "TruncatedCause" };
  if (!error || typeof error !== "object") return { type: "UnknownError" };
  const value = error as Record<string, unknown>;
  const identifier = (input: unknown) =>
    typeof input === "string" && /^[a-zA-Z_][a-zA-Z0-9_.]{0,127}$/.test(input) ? input : undefined;
  const code = typeof value.code === "string" && /^[A-Z0-9_]{2,64}$/.test(value.code) ? value.code : undefined;
  const messages: Record<string, string> = {
    "42703": "Database column does not exist",
    "42P01": "Database relation does not exist",
    "23502": "Database required field is null",
    "23503": "Database foreign key constraint failed",
    "23505": "Database unique constraint failed",
    "23514": "Database check constraint failed",
    "22003": "Database numeric value is out of range",
    "22P02": "Database value has an invalid type",
  };
  const stackPrefix = `${typeof value.name === "string" ? value.name : "Error"}: ${value.message}`;
  // Remove the entire (possibly multiline) message first: SQL parameters could
  // themselves contain a line that looks like a JavaScript stack frame.
  const frames = typeof value.stack === "string" && value.stack.startsWith(stackPrefix)
    ? value.stack.slice(stackPrefix.length) : "";
  return {
    type: identifier(value.name) ?? "Error",
    message: (code && messages[code]) || "Exception message omitted to protect sensitive values",
    code,
    schema: identifier(value.schema),
    table: identifier(value.table),
    column: identifier(value.column) ?? (code === "42703" && typeof value.message === "string"
      ? identifier(/column "([a-zA-Z_][a-zA-Z0-9_.]*)"/.exec(value.message)?.[1]) : undefined),
    constraint: identifier(value.constraint),
    routine: identifier(value.routine),
    // Retain call sites, never the first stack line or embedded SQL messages.
    stack: frames
      ? frames.split("\n").filter((line) => /^\s+at .*:\d+:\d+\)?$/.test(line))
        .filter((line) => !/https?:|postgres(?:ql)?:|[?=&@]/i.test(line)).slice(0, 30).join("\n")
      : undefined,
    issues: Array.isArray(value.issues)
      ? value.issues.slice(0, 30).map((issue) => {
        const entry = issue && typeof issue === "object" ? issue as Record<string, unknown> : {};
        return {
          code: identifier(entry.code),
          path: Array.isArray(entry.path) ? entry.path.map((part) =>
            typeof part === "number" ? part : identifier(part) ?? "[redacted]",
          ) : [],
        };
      }) : undefined,
    cause: value.cause && value.cause !== error ? safeErrorDiagnostics(value.cause, depth + 1) : undefined,
  };
}

export function requestId(_req: unknown, res: { setHeader(name: string, value: string): unknown }): string {
  // Generate our own ID rather than trusting caller-supplied identifiers.
  const id = randomUUID();
  res.setHeader("X-Request-ID", id);
  return id;
}

export function cloudTraceFields(req: { headers: Record<string, unknown> }): Record<string, string> {
  const header = req.headers["x-cloud-trace-context"];
  const traceId = typeof header === "string" ? /^([a-f0-9]{32})(?:\/\d+)?(?:;o=[01])?$/.exec(header)?.[1] : undefined;
  if (!traceId) return {};
  const project = process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT;
  return {
    traceId,
    ...(project && /^[a-z][a-z0-9-]{4,62}$/.test(project)
      ? { "logging.googleapis.com/trace": `projects/${project}/traces/${traceId}` } : {}),
  };
}

export function requestLogging(logger: Logger) {
  return pinoHttp({
    logger,
    genReqId: requestId,
    customProps: cloudTraceFields,
    serializers: {
      err: safeErrorDiagnostics,
      req(req) {
        return { id: req.id, method: req.method, url: req.url?.split("?")[0] };
      },
      res(res) {
        return { statusCode: res.statusCode };
      },
    },
  });
}

export const apiErrorHandler: ErrorRequestHandler = (error, req, res, next) => {
  const rawStatus = error && typeof error === "object" ? error.status ?? error.statusCode : undefined;
  // Only expected parser/auth HTTP errors retain a public status.
  const status = [400, 401, 403, 404, 413, 415, 429].includes(rawStatus) ? rawStatus : 500;
  const correlationId = String(req.id);
  // An explicit error-level child keeps failures visible even if LOG_LEVEL is
  // "fatal" or "silent". It inherits the request ID and safe serializers.
  req.log.child({}, { level: "error" }).error({
    event: "api_request_failed",
    requestId: correlationId,
    ...cloudTraceFields(req),
    statusCode: status,
    stage: res.locals.quoteCreationStage,
    createdQuoteId: res.locals.createdQuoteId,
    diagnostic: safeErrorDiagnostics(error),
  }, "API request failed");
  if (res.headersSent) {
    // Express's final handler may print this to stderr. Never forward the raw
    // SQL/parameter-bearing exception after logging its safe diagnostics.
    next(new Error(`Request failed; reference ${correlationId}`));
    return;
  }
  const message = status === 500
    ? "The request could not be completed. Contact support with this reference before retrying."
    : status === 400 ? "The request is invalid. Check the submitted fields and JSON format."
      : status === 413 ? "The request is too large. Reduce its size and try again."
        : status === 401 ? "Your session is not valid. Sign in and try again."
          : status === 403 ? "You do not have permission to perform this action."
            : "The request could not be completed.";
  res.status(status).json({ error: message, requestId: correlationId });
};
