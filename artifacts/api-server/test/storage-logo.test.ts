import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { downloadLogoBufferFromStorage } from "../src/lib/storageUpload";
// @ts-expect-error test runner replaces objectStorage with its synthetic GCS client.
import { mockStorage } from "../src/lib/objectStorage";

const environmentKeys = [
  "WORKRATE_ENV",
  "WORKRATE_STORAGE_ENV",
  "WORKRATE_STORAGE_BUCKET",
  "DEFAULT_OBJECT_STORAGE_BUCKET_ID",
  "WORKRATE_STORAGE_PRIVATE_ROOT",
  "PRIVATE_OBJECT_DIR",
  "WORKRATE_STORAGE_PUBLIC_ROOTS",
  "PUBLIC_OBJECT_SEARCH_PATHS",
] as const;
const priorEnvironment = new Map(
  environmentKeys.map((key) => [key, process.env[key]]),
);
const uuid = "a3b13f30-aa5a-4220-9b70-c1583b7deb46";
const svgBytes = Buffer.from("<svg/>");

beforeEach(() => {
  process.env.WORKRATE_ENV = "development";
  process.env.WORKRATE_STORAGE_ENV = "development";
  process.env.WORKRATE_STORAGE_BUCKET = "logo-test-bucket";
  process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID = "logo-test-bucket";
  process.env.WORKRATE_STORAGE_PRIVATE_ROOT = "logo-test-bucket/private";
  process.env.PRIVATE_OBJECT_DIR = "logo-test-bucket/private";
  process.env.WORKRATE_STORAGE_PUBLIC_ROOTS = "logo-test-bucket/public";
  process.env.PUBLIC_OBJECT_SEARCH_PATHS = "logo-test-bucket/public";
  mockStorage.metadata = { contentType: "image/svg+xml", size: svgBytes.length };
  mockStorage.bytes = svgBytes;
  mockStorage.calls.length = 0;
});

after(() => {
  for (const key of environmentKeys) {
    const value = priorEnvironment.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("downloads a legacy SVG logo only from the current environment's uploads path", async () => {
  const objectPath = `/objects/development/uploads/${uuid}.bin`;
  const buffer = await downloadLogoBufferFromStorage(objectPath);

  assert.deepEqual(buffer, svgBytes);
  assert.deepEqual(mockStorage.calls, [{
    bucketId: "logo-test-bucket",
    objectName: `private/development/uploads/${uuid}.bin`,
    downloaded: true,
  }]);
});

test("downloads an explicitly stored WebP logo when its GCS MIME metadata matches", async () => {
  const webpBytes = Buffer.from("synthetic webp bytes");
  mockStorage.metadata = { contentType: "image/webp", size: webpBytes.length };
  mockStorage.bytes = webpBytes;

  const buffer = await downloadLogoBufferFromStorage(
    `/objects/development/uploads/${uuid}.webp`,
  );

  assert.deepEqual(buffer, webpBytes);
  assert.equal(mockStorage.calls.at(-1)?.downloaded, true);
});

test("downloads a PNG logo when its GCS MIME metadata matches", async () => {
  const pngBytes = Buffer.from("synthetic png bytes");
  mockStorage.metadata = { contentType: "image/png", size: pngBytes.length };
  mockStorage.bytes = pngBytes;

  const buffer = await downloadLogoBufferFromStorage(
    `/objects/development/uploads/${uuid}.png`,
  );

  assert.deepEqual(buffer, pngBytes);
  assert.equal(mockStorage.calls.at(-1)?.downloaded, true);
});

test("downloads a JPEG logo when its GCS MIME metadata matches", async () => {
  const jpegBytes = Buffer.from("synthetic jpeg bytes");
  mockStorage.metadata = { contentType: "image/jpeg", size: jpegBytes.length };
  mockStorage.bytes = jpegBytes;

  const buffer = await downloadLogoBufferFromStorage(
    `/objects/development/uploads/${uuid}.jpg`,
  );

  assert.deepEqual(buffer, jpegBytes);
  assert.equal(mockStorage.calls.at(-1)?.downloaded, true);
});

test("rejects private finance and cross-environment paths before reading storage", async () => {
  await assert.rejects(
    downloadLogoBufferFromStorage(`/objects/development/finance/${uuid}.png`),
    /allowed uploaded image/,
  );
  await assert.rejects(
    downloadLogoBufferFromStorage(`/objects/staging/uploads/${uuid}.png`),
    /Cross-environment object access denied/,
  );
  assert.deepEqual(mockStorage.calls, []);
});

test("checks stored image type and size before downloading bytes", async () => {
  mockStorage.metadata = { contentType: "application/pdf", size: svgBytes.length };
  await assert.rejects(
    downloadLogoBufferFromStorage(`/objects/development/uploads/${uuid}.bin`),
    /unsupported image type/,
  );
  assert.equal(mockStorage.calls.at(-1)?.downloaded, false);

  mockStorage.metadata = { contentType: "image/svg+xml", size: 5 * 1024 * 1024 + 1 };
  await assert.rejects(
    downloadLogoBufferFromStorage(`/objects/development/uploads/${uuid}.bin`),
    /exceeds the allowed size/,
  );
  assert.equal(mockStorage.calls.at(-1)?.downloaded, false);
});

test("rejects a downloaded object whose size differs from GCS metadata", async () => {
  mockStorage.metadata = { contentType: "image/svg+xml", size: svgBytes.length + 1 };
  await assert.rejects(
    downloadLogoBufferFromStorage(`/objects/development/uploads/${uuid}.bin`),
    /size did not match its metadata/,
  );
  assert.equal(mockStorage.calls.at(-1)?.downloaded, true);
});
