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
  const logoPixels = Buffer.alloc(16 * 8 * 4);
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 16; x++) {
      const offset = (y * 16 + x) * 4;
      logoPixels[offset] = 0x12;
      logoPixels[offset + 1] = 0x34;
      logoPixels[offset + 2] = 0x56;
      logoPixels[offset + 3] = x < 8 ? 255 : 0;
    }
  }
  const logo = await sharp(logoPixels, {
    raw: { width: 16, height: 8, channels: 4 },
  }).png().toBuffer();
  const jpegLogo = await sharp(logoPixels, {
    raw: { width: 16, height: 8, channels: 4 },
  }).flatten({ background: "#ffffff" }).jpeg().toBuffer();
  const webpLogo = await sharp(logoPixels, {
    raw: { width: 16, height: 8, channels: 4 },
  }).webp().toBuffer();
  const svgLogo = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="8"><rect width="8" height="8" fill="#123456"/><rect x="8" width="8" height="8" fill="#123456" fill-opacity="0"/></svg>',
  );
  const unsafeSvgLogo = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.invalid/logo.png"/></svg>',
  );

  await build({
    entryPoints: [path.join(artifactDir, "test", "invoice-pdf.test.ts")],
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    target: "node24",
    outfile: outputFile,
    plugins: [{
      name: "synthetic-uploaded-logo-and-logger",
      setup(builder) {
        builder.onResolve({ filter: /storageUpload$/ }, () => ({
          path: "logo-fixture", namespace: "pdf-storage-test",
        }));
        builder.onLoad({ filter: /.*/, namespace: "pdf-storage-test" }, () => ({
          contents: `
            const state = { failure: null, parseFailure: false, pathFailure: false, invalidImage: false };
            export class LogoStorageDiagnosticError extends Error {
              constructor(diagnosticReason) {
                super(diagnosticReason);
                this.diagnosticReason = diagnosticReason;
              }
            }
            globalThis.__setSyntheticLogoStorageFailure = value => { state.failure = value; };
            globalThis.__setSyntheticLogoParseFailure = value => { state.parseFailure = value; };
            globalThis.__setSyntheticLogoPathFailure = value => { state.pathFailure = value; };
            globalThis.__setSyntheticLogoInvalidImage = value => { state.invalidImage = value; };
            export const isStorageUrl = url => url.includes("/api/storage/objects/");
            export function parseObjectPath(url) {
              if (state.parseFailure) throw new Error("synthetic parse failure");
              if (state.pathFailure) throw new LogoStorageDiagnosticError("storage_path_rejected");
              if (url === "/objects/uploads/a3b13f30-aa5a-4220-9b70-c1583b7deb46.png") return url;
              const match = url.match(/\\/api\\/storage(\\/objects\\/.*)/);
              if (match) return match[1];
              if (url.startsWith("/objects/")) return url;
              throw new Error("synthetic parser failure");
            }
            export const parseLogoObjectPath = url => {
              if (state.parseFailure) throw new LogoStorageDiagnosticError("url_parse_failed");
              if (state.pathFailure) throw new LogoStorageDiagnosticError("storage_path_rejected");
              if (url === "/objects/uploads/a3b13f30-aa5a-4220-9b70-c1583b7deb46.png") return url;
              if (url.startsWith("/objects/")) return url;
              const match = url.match(/\\/api\\/storage(\\/objects\\/.*)/);
              if (match) return match[1];
              throw new LogoStorageDiagnosticError("url_parse_failed");
            };
            export async function downloadLogoBufferFromStorage(objectPath) {
              if (state.failure) throw new LogoStorageDiagnosticError(state.failure);
              if (state.invalidImage) return Buffer.from("not an image");
              if (objectPath.includes("b3b13f30-aa5a-4220-9b70-c1583b7deb46")) {
                return Buffer.from(${JSON.stringify(unsafeSvgLogo.toString("base64"))}, "base64");
              }
              if (objectPath.endsWith(".webp")) {
                return Buffer.from(${JSON.stringify(webpLogo.toString("base64"))}, "base64");
              }
              if (objectPath.endsWith(".jpg") || objectPath.endsWith(".jpeg")) {
                return Buffer.from(${JSON.stringify(jpegLogo.toString("base64"))}, "base64");
              }
              if (objectPath.endsWith(".svg") || objectPath.endsWith(".bin")) {
                return Buffer.from(${JSON.stringify(svgLogo.toString("base64"))}, "base64");
              }
              return Buffer.from(${JSON.stringify(logo.toString("base64"))}, "base64");
            }
          `,
        }));
        builder.onResolve({ filter: /logger$/ }, () => ({
          path: "logger-fixture", namespace: "pdf-logger-test",
        }));
        builder.onLoad({ filter: /.*/, namespace: "pdf-logger-test" }, () => ({
          contents: `
            globalThis.__pdfLogoDiagnosticEvents = [];
            export const logger = {
              warn(fields) { globalThis.__pdfLogoDiagnosticEvents.push(fields); },
            };
          `,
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
