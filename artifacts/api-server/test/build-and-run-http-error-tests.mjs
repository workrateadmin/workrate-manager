import { rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const artifactDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.join(artifactDir, ".http-error-test-dist");
try {
  await build({
    entryPoints: [
      path.join(artifactDir, "test/http-errors.test.ts"),
      path.join(artifactDir, "test/http-errors.fixture.ts"),
    ],
    bundle: true, platform: "node", format: "esm", target: "node24",
    packages: "external", outdir: outputDir, logLevel: "info",
  });
  const run = spawnSync(process.execPath, ["--test", path.join(outputDir, "http-errors.test.js")], {
    cwd: artifactDir, env: process.env, stdio: "inherit",
  });
  process.exitCode = run.status ?? 1;
} finally {
  await rm(outputDir, { recursive: true, force: true });
}
