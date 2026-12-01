import pino from "pino";
import { safeErrorDiagnostics } from "./http-error-diagnostics";

const isProduction = process.env.NODE_ENV === "production";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  serializers: { err: safeErrorDiagnostics },
  formatters: {
    level(label, number) {
      return { level: number, severity: label === "fatal" ? "CRITICAL" : label.toUpperCase() };
    },
  },
  redact: [
    "req.headers.authorization",
    "req.headers.cookie",
    "res.headers['set-cookie']",
  ],
  ...(isProduction
    ? {}
    : {
        transport: {
          target: "pino-pretty",
          options: { colorize: true },
        },
      }),
});
