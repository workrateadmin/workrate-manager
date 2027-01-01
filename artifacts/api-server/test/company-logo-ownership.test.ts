import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import test from "node:test";
import { UpdateCompanyBody } from "../../../lib/api-zod/src/generated/api";
import { companyBrandingSnapshot } from "../src/lib/document-branding";
import {
  brandingSnapshotWithLogo,
  chooseDocumentLogoAsset,
  companyLogoAssetMatchesTenant,
  companyLogoServingUrl,
  documentBelongsToOwner,
  parseCompanyLogoPublicId,
} from "../src/lib/company-logo-policy";
import { rasterizeCompanyLogo } from "../src/lib/company-logo-image";

const publicId = "a3b13f30-aa5a-4220-9b70-c1583b7deb46";

test("logo references accept only the canonical internal serving path", () => {
  assert.equal(companyLogoServingUrl(publicId), `/api/company-logos/${publicId}`);
  assert.equal(parseCompanyLogoPublicId(`/api/company-logos/${publicId}`), publicId);
  assert.equal(parseCompanyLogoPublicId(`https://foreign.example/api/company-logos/${publicId}`), null);
  assert.equal(parseCompanyLogoPublicId(`/api/storage/objects/development/uploads/${publicId}.png`), null);
  assert.equal(parseCompanyLogoPublicId(`/api/company-logos/${publicId}?download=1`), null);
  assert.equal(parseCompanyLogoPublicId(`/api/company-logos/../${publicId}`), null);
  assert.equal(UpdateCompanyBody.safeParse({ logoUrl: `/api/company-logos/${publicId}` }).success, true);
  assert.equal(UpdateCompanyBody.safeParse({ logoUrl: "" }).success, true);
  assert.equal(UpdateCompanyBody.safeParse({
    logoUrl: `https://storage.googleapis.com/private/uploads/${publicId}.png`,
  }).success, false);
});

test("logo registry ownership must match both authenticated user and company", () => {
  const asset = { ownerUserId: "tenant-a", companyId: 9 };
  assert.equal(companyLogoAssetMatchesTenant(asset, "tenant-a", 9), true);
  assert.equal(companyLogoAssetMatchesTenant(asset, "tenant-b", 9), false);
  assert.equal(companyLogoAssetMatchesTenant(asset, "tenant-a", 10), false);
});

test("restoration selection takes precedence but still enforces tenant ownership", () => {
  const snapshotAsset = { id: 1, ownerUserId: "tenant-a", companyId: 9 };
  const restoredAsset = { id: 2, ownerUserId: "tenant-a", companyId: 9 };
  assert.equal(chooseDocumentLogoAsset({
    snapshotAsset,
    restorationAsset: restoredAsset,
    ownerUserId: "tenant-a",
    companyId: 9,
  })?.id, restoredAsset.id);
  assert.equal(chooseDocumentLogoAsset({
    snapshotAsset,
    restorationAsset: { ...restoredAsset, ownerUserId: "tenant-b" },
    ownerUserId: "tenant-a",
    companyId: 9,
  }), null);
});

test("restoration ownership accepts tenant-owned records only", () => {
  assert.equal(documentBelongsToOwner({
    documentType: "invoice",
    enquiryId: 2,
    ownerUserId: "tenant-a",
  }, "tenant-a", "tenant-a"), true);
  assert.equal(documentBelongsToOwner({
    documentType: "invoice",
    enquiryId: null,
    ownerUserId: null,
  }, "tenant-a"), false);
  assert.equal(documentBelongsToOwner({
    documentType: "quote",
    enquiryId: 2,
    ownerUserId: null,
  }, "tenant-a", "tenant-a"), true);
  assert.equal(documentBelongsToOwner({
    documentType: "quote",
    enquiryId: 2,
    ownerUserId: "tenant-b",
  }, "tenant-a", "tenant-a"), false);
  assert.equal(documentBelongsToOwner({
    documentType: "quote",
    enquiryId: 2,
    ownerUserId: null,
  }, "tenant-a", "tenant-b"), false);
});

test("response branding restoration changes only the logo field", () => {
  const original = {
    name: "Synthetic Joinery",
    logoUrl: "legacy-unverified",
    termsAndConditions: "Keep the existing terms",
    vatNumber: "GB000000000",
  };
  const sanitized = JSON.parse(brandingSnapshotWithLogo(JSON.stringify(original), `/api/company-logos/${publicId}`)!);
  assert.deepEqual(sanitized, { ...original, logoUrl: `/api/company-logos/${publicId}` });
});

test("logo restoration route is authenticated, tenant-checked and append-only", () => {
  const route = readFileSync(path.join(process.cwd(), "src/routes/document-logo-restoration.ts"), "utf8");
  assert.match(route, /router\.post\(\s*"\/documents\/:id\/logo-restoration",\s*requireAuth/);
  assert.match(route, /documentBelongsToOwner\(/);
  assert.match(route, /\.for\("update"\)/);
  assert.match(route, /insert\(documentLogoRestorationsTable\)/);
  assert.doesNotMatch(route, /update\(quotesTable\)/);
  assert.match(route, /previousBrandingSnapshotSha256/);
});

test("new document snapshots discard unregistered legacy logo URLs", () => {
  const oldSnapshot = JSON.parse(companyBrandingSnapshot({
    name: "Synthetic Joinery",
    logoUrl: "https://storage.googleapis.com/old-bucket/private/uploads/logo.png",
  })!);
  const registeredSnapshot = JSON.parse(companyBrandingSnapshot({
    name: "Synthetic Joinery",
    logoUrl: `/api/company-logos/${publicId}`,
  })!);
  assert.equal(oldSnapshot.logoUrl, null);
  assert.equal(registeredSnapshot.logoUrl, `/api/company-logos/${publicId}`);
});

test("PNG, JPEG, WebP and safe SVG rasterize to proportion-preserving PNG", async () => {
  const png = await sharp({
    create: { width: 16, height: 8, channels: 4, background: { r: 30, g: 120, b: 60, alpha: 0.5 } },
  }).png().toBuffer();
  const jpeg = await sharp(png).jpeg().toBuffer();
  const webp = await sharp(png).webp().toBuffer();
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="8"><rect width="16" height="8" fill="#26783c"/></svg>',
  );

  for (const [contentType, input] of [
    ["image/png", png],
    ["image/jpeg", jpeg],
    ["image/webp", webp],
    ["image/svg+xml", svg],
  ] as const) {
    const output = await rasterizeCompanyLogo(input, contentType);
    assert.ok(output, `${contentType} should be accepted`);
    const metadata = await sharp(output).metadata();
    assert.equal(metadata.format, "png");
    assert.equal(metadata.width, 16);
    assert.equal(metadata.height, 8);
  }

  const transparent = await rasterizeCompanyLogo(png, "image/png");
  assert.equal((await sharp(transparent!).metadata()).hasAlpha, true);
});

test("rejects SVGs that reference remote files and invalid or oversized images", async () => {
  const remoteSvg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.invalid/secret.png"/></svg>',
  );
  const scriptSvg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  );
  const encodedRemoteSvg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url&#40;https://example.invalid/pixel&#41;"/></svg>',
  );
  const escapedCssRemoteSvg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:u\\72l(https://example.invalid/pixel)}</style></svg>',
  );
  const localGradientSvg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="8"><defs><linearGradient id="g"><stop stop-color="#fff"/></linearGradient></defs><rect width="16" height="8" fill="url(#g)" style="stroke:#000"/></svg>',
  );
  assert.equal(await rasterizeCompanyLogo(remoteSvg, "image/svg+xml"), null);
  assert.equal(await rasterizeCompanyLogo(scriptSvg, "image/svg+xml"), null);
  assert.equal(await rasterizeCompanyLogo(encodedRemoteSvg, "image/svg+xml"), null);
  assert.equal(await rasterizeCompanyLogo(escapedCssRemoteSvg, "image/svg+xml"), null);
  assert.equal(await rasterizeCompanyLogo(remoteSvg, "image/png"), null);
  assert.ok(await rasterizeCompanyLogo(localGradientSvg, "image/svg+xml"));
  assert.equal(await rasterizeCompanyLogo(Buffer.from("not an image"), "image/png"), null);
  assert.equal(await rasterizeCompanyLogo(Buffer.alloc(5 * 1024 * 1024 + 1), "image/png"), null);
});
