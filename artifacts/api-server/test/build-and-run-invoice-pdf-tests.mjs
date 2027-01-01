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
  const logoFixtures = {
    "a3b13f30-aa5a-4220-9b70-c1583b7deb46": {
      contentType: "image/png",
      bytes: logo.toString("base64"),
    },
    "b3b13f30-aa5a-4220-9b70-c1583b7deb47": {
      contentType: "image/jpeg",
      bytes: jpegLogo.toString("base64"),
    },
    "c3b13f30-aa5a-4220-9b70-c1583b7deb46": {
      contentType: "image/webp",
      bytes: webpLogo.toString("base64"),
    },
    "d3b13f30-aa5a-4220-9b70-c1583b7deb46": {
      contentType: "image/svg+xml",
      bytes: svgLogo.toString("base64"),
    },
    "b3b13f30-aa5a-4220-9b70-c1583b7deb46": {
      contentType: "image/svg+xml",
      bytes: unsafeSvgLogo.toString("base64"),
    },
  };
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
        builder.onResolve({ filter: /^\.\.\/lib\/company-logo-assets$/ }, () => ({
          path: "company-logo-fixture", namespace: "pdf-test",
        }));
        builder.onLoad({ filter: /.*/, namespace: "pdf-test" }, () => ({
          contents: `
            import sharp from "sharp";
            const fixtures = ${JSON.stringify(logoFixtures)};
            export async function resolveDocumentLogoAsset({ ownerUserId, companyId, logoUrl }) {
              const match = /^\\/api\\/company-logos\\/([0-9a-f-]{36})$/i.exec(logoUrl ?? "");
              if (ownerUserId !== "pdf-test-owner" || companyId !== 27 || !match) return null;
              const fixture = fixtures[match[1].toLowerCase()];
              return fixture ? { publicId: match[1].toLowerCase(), ...fixture } : null;
            }
            export async function verifyCompanyLogoAssetStorage(asset) {
              return Buffer.from(asset.bytes, "base64");
            }
            export async function rasterizeCompanyLogo(source, contentType) {
              if (contentType === "image/svg+xml" && /(?:href|xlink:href)\\s*=\\s*["']https?:/i.test(source.toString("utf8"))) return null;
              try { return await sharp(source, { limitInputPixels: 40000000 }).png().toBuffer(); }
              catch { return null; }
            }
          `,
          resolveDir: artifactDir,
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
