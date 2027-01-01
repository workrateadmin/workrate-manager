import express from "express";
import cors from "cors";
import path from "path";
import { mkdirSync } from "fs";
import { clerkMiddleware } from "@clerk/express";
import { publishableKeyFromHost } from "@clerk/shared/keys";
import {
  CLERK_PROXY_PATH,
  clerkProxyMiddleware,
  getClerkProxyHost,
} from "./middlewares/clerkProxyMiddleware";
import { logger } from "./lib/logger";
import { hmrcTrustProxySetting } from "./lib/hmrc-security";
import router from "./routes";
import localUploadsRouter from "./routes/local-uploads";
import { billingProvider } from "./services/billing/provider";
import { apiErrorHandler, requestLogging } from "./lib/http-error-diagnostics";

// Ensure uploads dir exists
const uploadsDir = path.join(process.cwd(), "uploads");
mkdirSync(uploadsDir, { recursive: true });

const app = express();

// Never trust arbitrary forwarded headers. Deployments that need the originating
// client IP (notably HMRC fraud-prevention headers) must declare the CIDRs for
// their controlled proxy chain. Loopback remains enough for local proxying.
app.set("trust proxy", hmrcTrustProxySetting());

const allowedCorsOrigins = new Set(
  (process.env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
);

app.use(requestLogging(logger));

app.use(CLERK_PROXY_PATH, clerkProxyMiddleware());

app.use(cors({
  credentials: true,
  origin(origin, callback) {
    // Same-origin calls do not need CORS. Cross-origin credentialed requests
    // must be explicitly allow-listed by deployment configuration.
    callback(null, Boolean(origin && allowedCorsOrigins.has(origin)));
  },
}));
// Stripe signs the exact byte stream. This must remain ahead of every body parser.
app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), async (req, res): Promise<void> => {
  const signature = req.headers["stripe-signature"];
  try {
    await billingProvider.verifyWebhook({
      payload: req.body as Buffer,
      signature: Array.isArray(signature) ? signature[0] : signature,
    });
    res.status(200).json({ received: true });
  } catch (error) {
    req.log.warn({ err: error }, "Rejected Stripe webhook");
    res.status(400).json({ error: "Invalid Stripe webhook" });
  }
});
// Capture the raw request body before JSON parsing so webhook routes can
// verify HMAC-SHA256 signatures (e.g. Meta WhatsApp, Stripe, etc.).
app.use(express.json({
  limit: "10mb",
  verify: (req: any, _res, buf) => { req.rawBody = buf; },
}));
app.use(express.urlencoded({ extended: true }));

app.use(
  clerkMiddleware((req) => ({
    publishableKey: publishableKeyFromHost(
      getClerkProxyHost(req) ?? "",
      process.env.CLERK_PUBLISHABLE_KEY,
    ),
  })),
);

// Local uploads are private too; serve only after checking their tenant/enquiry
// reference instead of exposing the entire disk directory through static files.
app.use("/uploads", localUploadsRouter);

app.use("/api", router);

// Serve the built WorkRate frontend
const frontendDir = path.resolve(
  process.cwd(),
  "../workrate/dist/public",
);

app.use(express.static(frontendDir));

// SPA fallback - send index.html for frontend routes
app.get("/{*splat}", (_req, res) => {
  res.sendFile(path.join(frontendDir, "index.html"));
});

// Must be last: handles rejected async routes, parser failures, and response
// validation errors instead of Express's default HTML error page.
app.use(apiErrorHandler);

export default app;
