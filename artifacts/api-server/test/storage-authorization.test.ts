import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import { after, before, test } from "node:test";
import { createStorageRouter } from "../src/routes/storage";
import { createLocalUploadsRouter } from "../src/routes/local-uploads";
import {
  canReadPrivateStorageTarget,
  localUploadReferenceMatches,
  localUploadTarget,
  objectStorageTarget,
  privateObjectReferenceMatches,
  storageTargetMatchesAnyReference,
  type StorageReferenceRepository,
} from "../src/lib/private-storage-access";
import { withChatMediaAccess } from "../src/lib/private-storage-access";

const objectPath = "/objects/development/uploads/2c503455-0cbd-4671-aa5b-0792c76daf11.png";
const tenantA = "tenant-a";
const tenantB = "tenant-b";
const enquiryA = 101;
const enquiryB = 202;
const filename = "1735777777000-a1b2c3d4e5f6.jpg";
let uploadsDir = "";

before(async () => {
  process.env.WORKRATE_ENV = "development";
  process.env.WORKRATE_STORAGE_ENV = "development";
  process.env.WORKRATE_STORAGE_BUCKET = "private-access-test-bucket";
  process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID = "private-access-test-bucket";
  process.env.WORKRATE_STORAGE_PRIVATE_ROOT = "private-access-test-bucket/private";
  process.env.PRIVATE_OBJECT_DIR = "private-access-test-bucket/private";
  process.env.WORKRATE_STORAGE_PUBLIC_ROOTS = "private-access-test-bucket/public";
  process.env.PUBLIC_OBJECT_SEARCH_PATHS = "private-access-test-bucket/public";
  process.env.WORKRATE_CHAT_MEDIA_SIGNING_SECRET = "local-test-only-secret-for-media-signatures";
  uploadsDir = await mkdtemp(path.join(os.tmpdir(), "workrate-private-uploads-"));
  await writeFile(path.join(uploadsDir, filename), "tenant attachment");
});

after(async () => {
  await rm(uploadsDir, { recursive: true, force: true });
});

function fakeRepository(): StorageReferenceRepository {
  return {
    async findTenantReferences(userId, target) {
      if (userId !== tenantA) return [];
      return target.kind === "object"
        ? [`https://workrate.test/api/storage${objectPath}`]
        : [`https://workrate.test/uploads/${filename}`];
    },
    async findChatReferences(enquiryId, target) {
      if (enquiryId !== enquiryA) return [];
      return target.kind === "object"
        ? [`https://workrate.test/api/storage${objectPath}`]
        : [`https://workrate.test/uploads/${filename}`];
    },
  };
}

function response(body = "private bytes") {
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=3600" },
  });
}

async function withServer(app: express.Express, run: (baseUrl: string) => Promise<void>) {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind.");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("object references match exact storage objects, not partial path substrings", () => {
  const target = objectStorageTarget(objectPath);
  assert.ok(target);
  assert.equal(privateObjectReferenceMatches(`https://workrate.test/api/storage${objectPath}?mediaEnquiryId=${enquiryA}`, target), true);
  assert.equal(privateObjectReferenceMatches(`${objectPath}.other`, target), false);
  assert.equal(storageTargetMatchesAnyReference([JSON.stringify([`https://workrate.test/api/storage${objectPath}`])], target), true);
  assert.equal(objectStorageTarget("/objects/staging/uploads/file.png"), null);
  assert.ok(objectStorageTarget("/objects/development/finance/receipt.pdf"));

  const localTarget = localUploadTarget(filename);
  assert.ok(localTarget);
  assert.equal(localUploadReferenceMatches(`https://workrate.test/uploads/${filename}?mediaEnquiryId=${enquiryA}`, localTarget), true);
  assert.equal(localUploadTarget("../" + filename), null);
  const signingSecret = process.env.WORKRATE_CHAT_MEDIA_SIGNING_SECRET;
  try {
    delete process.env.WORKRATE_CHAT_MEDIA_SIGNING_SECRET;
    assert.throws(
      () => withChatMediaAccess(`/uploads/${filename}`, enquiryA),
      /WORKRATE_CHAT_MEDIA_SIGNING_SECRET must contain at least 32 bytes/,
    );
    process.env.WORKRATE_CHAT_MEDIA_SIGNING_SECRET = "too-short";
    assert.throws(
      () => withChatMediaAccess(`/uploads/${filename}`, enquiryA),
      /WORKRATE_CHAT_MEDIA_SIGNING_SECRET must contain at least 32 bytes/,
    );
  } finally {
    if (signingSecret === undefined) delete process.env.WORKRATE_CHAT_MEDIA_SIGNING_SECRET;
    else process.env.WORKRATE_CHAT_MEDIA_SIGNING_SECRET = signingSecret;
  }
  assert.match(
    withChatMediaAccess(`https://workrate.test/api/storage${objectPath}`, enquiryA),
    /^https:\/\/workrate\.test\/api\/storage\/objects\/development\/uploads\/[a-f0-9-]+\.png\?mediaEnquiryId=101&mediaExpiresAt=\d+&mediaSignature=[A-Za-z0-9_-]{43}$/,
  );
  assert.match(withChatMediaAccess(`/uploads/${filename}`, enquiryA), /^\/uploads\/[^?]+\?mediaEnquiryId=101&mediaExpiresAt=\d+&mediaSignature=[A-Za-z0-9_-]{43}$/);
});

test("shared private GCS route authenticates and authorizes before object retrieval", async () => {
  let objectLookups = 0;
  const app = express();
  app.use("/api", createStorageRouter({
    getUserId: (req) => typeof req.headers["x-test-user"] === "string" ? req.headers["x-test-user"] : null,
    authorizePrivateRead: (input) => canReadPrivateStorageTarget({
      ...input,
      repository: fakeRepository(),
    }),
    objectStorageService: {
      async searchPublicObject() { return {} as any; },
      async downloadObject() { return response(); },
      async getObjectEntityFile() { objectLookups += 1; return {} as any; },
    },
  }));

  await withServer(app, async (baseUrl) => {
    const route = `${baseUrl}/api/storage${objectPath}`;
    const anonymous = await fetch(route);
    assert.equal(anonymous.status, 401);
    assert.equal(objectLookups, 0);

    const foreignTenant = await fetch(route, { headers: { "x-test-user": tenantB } });
    assert.equal(foreignTenant.status, 404);
    assert.equal(objectLookups, 0, "a known valid path must not reach GCS for a foreign tenant");

    const owner = await fetch(route, { headers: { "x-test-user": tenantA } });
    assert.equal(owner.status, 200);
    assert.equal(await owner.text(), "private bytes");
    assert.equal(owner.headers.get("cache-control"), "private, no-store, max-age=0");
    assert.equal(objectLookups, 1);

    const chatUrl = withChatMediaAccess(route, enquiryA);
    const chatOwner = await fetch(chatUrl);
    assert.equal(chatOwner.status, 200);
    const expiredChatUrl = new URL(chatUrl);
    expiredChatUrl.searchParams.set("mediaExpiresAt", String(Date.now() - 1_000));
    const expiredGrant = await fetch(expiredChatUrl);
    assert.equal(expiredGrant.status, 401);
    assert.equal(objectLookups, 2, "expired grants must be rejected before object retrieval");

    const renewedChatUrl = withChatMediaAccess(route, enquiryA);
    assert.ok(
      Number(new URL(renewedChatUrl).searchParams.get("mediaExpiresAt"))
        > Number(expiredChatUrl.searchParams.get("mediaExpiresAt")),
    );
    const renewedGrant = await fetch(renewedChatUrl);
    assert.equal(renewedGrant.status, 200, "the same authorized enquiry can receive a fresh media grant");
    assert.equal(objectLookups, 3);

    const wrongEnquiry = await fetch(withChatMediaAccess(route, enquiryB));
    assert.equal(wrongEnquiry.status, 404);
    const changedGrant = new URL(renewedChatUrl);
    changedGrant.searchParams.set("mediaEnquiryId", String(enquiryB));
    const invalidSignature = await fetch(changedGrant);
    assert.equal(invalidSignature.status, 401);
    assert.equal(objectLookups, 3);

    const finance = await fetch(`${baseUrl}/api/storage/objects/development/finance/receipt.pdf`, {
      headers: { "x-test-user": tenantA },
    });
    assert.equal(finance.status, 404);
    assert.equal(objectLookups, 3);

    const configuredPublicAsset = await fetch(`${baseUrl}/api/storage/public-objects/logo.svg`);
    assert.equal(configuredPublicAsset.status, 200, "the explicitly public asset route remains public");
  });
});

test("local uploads are no longer served statically and require matching owner or chat media grant", async () => {
  const app = express();
  app.use("/uploads", createLocalUploadsRouter({
    uploadsDir,
    getUserId: (req) => typeof req.headers["x-test-user"] === "string" ? req.headers["x-test-user"] : null,
    authorizeRead: (input) => canReadPrivateStorageTarget({
      ...input,
      repository: fakeRepository(),
    }),
  }));

  await withServer(app, async (baseUrl) => {
    const route = `${baseUrl}/uploads/${filename}`;
    const anonymous = await fetch(route);
    assert.equal(anonymous.status, 401);

    const foreignTenant = await fetch(route, { headers: { "x-test-user": tenantB } });
    assert.equal(foreignTenant.status, 404);

    const owner = await fetch(route, { headers: { "x-test-user": tenantA } });
    assert.equal(owner.status, 200);
    assert.equal(await owner.text(), "tenant attachment");

    const chatOwner = await fetch(withChatMediaAccess(route, enquiryA));
    assert.equal(chatOwner.status, 200);
    const wrongEnquiry = await fetch(withChatMediaAccess(route, enquiryB));
    assert.equal(wrongEnquiry.status, 404);
  });
});
