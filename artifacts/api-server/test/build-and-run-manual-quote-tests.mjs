import { rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";

const artifactDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.resolve(artifactDir, ".manual-quote-test-dist");
const contextFile = path.join(artifactDir, "test/manual-quote-postgres-context.ts");
const dbRequire = createRequire(path.resolve(artifactDir, "../../lib/db/package.json"));

try {
  await build({
    entryPoints: [
      path.join(artifactDir, "test", "manual-quote-financials.test.ts"),
      path.join(artifactDir, "test", "manual-quote-routes.test.ts"),
      path.join(artifactDir, "test", "manual-quote-postgres.test.ts"),
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    packages: "external",
    plugins: [{
      name: "isolated-quote-route-dependencies",
      setup(builder) {
        builder.onResolve({ filter: /^@workspace\/db$/ }, () => ({ path: contextFile }));
        builder.onResolve({ filter: /^drizzle-zod$/ }, () => ({
          path: dbRequire.resolve("drizzle-zod"), external: true,
        }));
        builder.onResolve({ filter: /^@workspace\/api-zod$/ }, () => ({
          path: path.resolve(artifactDir, "../../lib/api-zod/src/index.ts"),
        }));
        builder.onResolve({ filter: /^@clerk\/express$/ }, () => ({
          path: "auth", namespace: "quote-test",
        }));
        builder.onResolve({ filter: /^\.\/storageUpload$/ }, (args) =>
          args.importer.endsWith("/lib/company-logo-assets.ts")
            ? { path: "logo-storage", namespace: "quote-test" }
            : undefined,
        );
        builder.onResolve({ filter: /^\.{1,2}\/.*services\/(customer-comms|invoice-pdf)$/ }, (args) => ({
          path: args.path.endsWith("customer-comms") ? "email" : "pdf", namespace: "quote-test",
        }));
        builder.onLoad({ filter: /.*/, namespace: "quote-test" }, (args) => ({
          contents: args.path === "auth"
            ? 'export const getAuth = req => ({userId: req.headers["x-test-owner"]});'
            : args.path === "logo-storage"
              ? 'export const downloadOwnedCompanyLogoBuffer = async () => Buffer.from("verified-test-logo");'
            : args.path === "pdf"
              ? `import { pdfCalls } from ${JSON.stringify(contextFile)};
                 export const renderQuotePdf = async input => {
                   pdfCalls.push(input);
                   return Buffer.from("synthetic-pdf");
                 };`
              : `import { providerCalls } from ${JSON.stringify(contextFile)};
                 export const sendProposalEmail = async (...args) => { providerCalls.push(args); };`,
          resolveDir: artifactDir,
        }));
      },
    }],
    outdir: outputDir,
    entryNames: "[name]",
    logLevel: "info",
  });
  const result = spawnSync(
    process.execPath,
    [
      "--test",
      path.join(outputDir, "manual-quote-financials.test.js"),
      path.join(outputDir, "manual-quote-routes.test.js"),
      path.join(outputDir, "manual-quote-postgres.test.js"),
    ],
    { cwd: artifactDir, env: process.env, stdio: "inherit" },
  );
  process.exitCode = result.status ?? 1;
} finally {
  await rm(outputDir, { recursive: true, force: true });
}
