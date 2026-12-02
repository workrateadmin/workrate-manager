import { rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import sharp from "sharp";

const artifactDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.resolve(artifactDir, ".invoice-pdf-test-dist");
const outputFile = path.join(outputDir, "invoice-pdf.test.mjs");

try {
  const logo = await sharp({ create: {
    width: 4, height: 4, channels: 3, background: "#123456",
  } }).png().toBuffer();
  await build({
    entryPoints: [path.join(artifactDir, "test", "invoice-pdf.test.ts")],
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    target: "node24",
    outfile: outputFile,
    plugins: [{
      name: "synthetic-uploaded-logo",
      setup(builder) {
        builder.onResolve({ filter: /^\.\.\/lib\/storageUpload$/ }, () => ({
          path: "logo-fixture", namespace: "pdf-test",
        }));
        builder.onLoad({ filter: /.*/, namespace: "pdf-test" }, () => ({
          contents: `
            export const isStorageUrl = url => url.includes("/api/storage/objects/");
            export function parseObjectPath(url) {
              if (url === "/objects/uploads/a3b13f30-aa5a-4220-9b70-c1583b7deb46.png") return url;
              throw new Error("Only the synthetic logo is available in this test");
            }
            export async function downloadBufferFromStorage() {
              return Buffer.from(${JSON.stringify(logo.toString("base64"))}, "base64");
            }
          `,
          resolveDir: artifactDir,
        }));
      },
    }],
    logLevel: "info",
  });
  const result = spawnSync(process.execPath, ["--test", outputFile], {
    cwd: artifactDir,
    env: process.env,
    stdio: "inherit",
  });
  process.exitCode = result.status ?? 1;
} finally {
  await rm(outputDir, { recursive: true, force: true });
}