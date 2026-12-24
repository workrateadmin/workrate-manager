import { rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(dir, ".assistant-test-dist");
const context = path.join(dir, "test/assistant-postgres-context.ts");
const dbRequire = createRequire(path.resolve(dir, "../../lib/db/package.json"));
try {
  await build({
    entryPoints: [path.join(dir, "test/assistant.test.ts")], bundle: true, platform: "node",
    format: "esm", target: "node24", packages: "external", outdir: out,
    plugins: [{
      name: "isolated-assistant-dependencies",
      setup(builder) {
        builder.onResolve({ filter: /^@workspace\/db$/ }, () => ({ path: context }));
        builder.onResolve({ filter: /^drizzle-zod$/ }, () => ({ path: dbRequire.resolve("drizzle-zod"), external: true }));
        builder.onResolve({ filter: /^@workspace\/api-zod$/ }, () => ({ path: path.resolve(dir, "../../lib/api-zod/src/index.ts") }));
        builder.onResolve({ filter: /^@clerk\/express$/ }, () => ({ path: "auth", namespace: "assistant-test" }));
        builder.onResolve({ filter: /^\.\/provider$/ }, args => args.importer.endsWith("/assistant/sessions.ts") ? { path: context } : undefined);
        builder.onResolve({ filter: /^openai$/ }, () => ({ path: "openai", namespace: "assistant-test" }));
        builder.onResolve({ filter: /^\.{1,2}\/.*services\/(customer-comms|invoice-pdf)$/ }, args => ({
          path: args.path.endsWith("customer-comms") ? "email" : "pdf", namespace: "assistant-test",
        }));
        builder.onResolve({ filter: /^\.\.\/billing\/authorization$/ }, args => (
          args.importer.endsWith("/assistant/sessions.ts") || args.importer.endsWith("/assistant/tools.ts")
            ? { path: "billing", namespace: "assistant-test" }
            : undefined
        ));
        builder.onResolve({ filter: /^\.{1,2}\/.*(?:storageUpload|intelligenceExtractor|billing\/authorization)$/ }, args => args.importer.endsWith("/routes/jobs.ts") ? { path: "jobs", namespace: "job-test" } : undefined);
        builder.onLoad({ filter: /.*/, namespace: "job-test" }, () => ({
          contents: `export const requireBillingFeature = () => (_req, _res, next) => next();
            export const uploadBufferToStorage = () => { throw new Error("Storage forbidden in lifecycle test"); };
            export const storageServingUrl = () => { throw new Error("Storage forbidden in lifecycle test"); };
            export const extractDocumentIntelligence = () => { throw new Error("Provider forbidden in lifecycle test"); };
            export const EXTRACTION_METHOD = "test";`,
          resolveDir: dir,
        }));
        builder.onLoad({ filter: /.*/, namespace: "assistant-test" }, args => ({
          contents: args.path === "auth"
            ? 'export const getAuth = req => ({userId: req.headers["x-test-owner"]});'
            : args.path === "openai"
              ? `import { generatedQuoteData } from ${JSON.stringify(context)};
                 export const toFile = async value => value;
                  export default class OpenAI {
                   chat = { completions: { create: async request => (globalThis.__lastOpenAIRequest = request, { choices: [{ message: { content: JSON.stringify(generatedQuoteData) } }] }) } };
                   constructor() {}
                 }`
              : args.path === "email"
                ? 'export const sendProposalEmail = async () => { throw new Error("Email provider forbidden in this test"); }; export const sendInvoiceEmail = sendProposalEmail;'
                : args.path === "pdf"
                  ? 'export const renderQuotePdf = () => { throw new Error("PDF provider forbidden in this test"); }; export const renderInvoicePdf = renderQuotePdf;'
                  : `export const tenantEntitlements = async owner => (
                       owner === "unpaid"
                         ? { access: "none", categories: [], limits: {} }
                         : owner === "no-receptionist"
                           ? { access: "subscription", categories: ["core", "assistant"], limits: {} }
                           : { access: "legacy", categories: ["*"], limits: {} }
                     );
                     export const featureAccess = (entitlement, featureKey) => (
                       entitlement.access === "legacy" || entitlement.categories.includes("*") || entitlement.categories.includes(featureKey)
                         ? null
                         : { error: "PAYMENT_REQUIRED", featureKey, message: \`An active subscription with \${featureKey} is required.\` }
                     );`,
          resolveDir: dir,
        }));
      },
    }],
  });
  const result = spawnSync(process.execPath, ["--test", path.join(out, "assistant.test.js")], { cwd: dir, env: process.env, stdio: "inherit" });
  process.exitCode = result.status ?? 1;
} finally { await rm(out, { recursive: true, force: true }); }
