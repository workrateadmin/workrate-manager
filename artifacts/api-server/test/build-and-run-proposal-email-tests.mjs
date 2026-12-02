import { rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const artifactDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.join(artifactDir, ".proposal-email-test-dist");
const context = path.join(artifactDir, "test/proposal-email-context.ts");
try {
  await build({
    entryPoints: [path.join(artifactDir, "test/proposal-email.test.ts")],
    outfile: path.join(outputDir, "tests.mjs"),
    bundle: true, packages: "external", platform: "node", format: "esm", target: "node24",
    plugins: [{
      name: "no-real-email-database-or-storage",
      setup(builder) {
        builder.onResolve({ filter: /^(?:@workspace\/db|resend)$|\/(?:invoice-pdf|logger)$/ }, () => ({ path: context }));
      },
    }],
  });
  const result = spawnSync(process.execPath, ["--test", path.join(outputDir, "tests.mjs")], {
    cwd: artifactDir, env: { ...process.env, RESEND_API_KEY: "synthetic-test-key" }, stdio: "inherit",
  });
  process.exitCode = result.status ?? 1;
} finally {
  await rm(outputDir, { recursive: true, force: true });
}
