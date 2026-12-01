import { rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const artifactDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.resolve(artifactDir, ".manual-quote-test-dist");
const outputFile = path.join(outputDir, "manual-quote-tests.mjs");

try {
  await build({
    entryPoints: [
      path.join(artifactDir, "test", "manual-quote-financials.test.ts"),
      path.join(artifactDir, "test", "manual-quote-routes.test.ts"),
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    packages: "external",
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
    ],
    { cwd: artifactDir, env: process.env, stdio: "inherit" },
  );
  process.exitCode = result.status ?? 1;
} finally {
  await rm(outputDir, { recursive: true, force: true });
}
