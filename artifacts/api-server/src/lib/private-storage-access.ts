import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, isNotNull, like, or } from "drizzle-orm";
import { resolvePrivateObjectPath } from "./storage-environment";

export interface PrivateObjectTarget {
  kind: "object";
  objectPath: string;
  bucketId: string;
  objectName: string;
}

export interface LocalUploadTarget {
  kind: "local-upload";
  filename: string;
}

export type PrivateStorageTarget = PrivateObjectTarget | LocalUploadTarget;

export interface StorageReferenceRepository {
  findTenantReferences(userId: string, target: PrivateStorageTarget): Promise<string[]>;
  findChatReferences(enquiryId: number, target: PrivateStorageTarget): Promise<string[]>;
}

export interface ChatMediaGrant {
  enquiryId: number;
  expiresAt: number;
  signature: string;
}

function safeReferenceValues(value: unknown): string[] {
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    // Most references are individual URLs; retain legacy scalar text values.
  }
  return [value];
}

function referencePath(reference: string): string | null {
  try {
    const url = new URL(reference, "https://workrate.invalid");
    const pathname = url.pathname;
    const apiPrefix = "/api/storage";
    if (pathname.startsWith(`${apiPrefix}/objects/`)) {
      return `/objects/${pathname.slice(`${apiPrefix}/objects/`.length)}`;
    }
    if (pathname.startsWith("/storage/objects/")) {
      return `/objects/${pathname.slice("/storage/objects/".length)}`;
    }
    if (pathname.startsWith("/objects/")) return pathname;
    return null;
  } catch {
    return null;
  }
}

export function objectStorageTarget(objectPath: string): PrivateObjectTarget | null {
  try {
    const resolved = resolvePrivateObjectPath(objectPath);
    return {
      kind: "object",
      objectPath,
      bucketId: resolved.bucketId,
      objectName: resolved.objectName,
    };
  } catch {
    return null;
  }
}

export function privateObjectReferenceMatches(
  reference: string,
  target: PrivateObjectTarget,
): boolean {
  const storedPath = referencePath(reference);
  if (!storedPath) return false;
  const storedTarget = objectStorageTarget(storedPath);
  return storedTarget?.bucketId === target.bucketId
    && storedTarget.objectName === target.objectName;
}

export function localUploadTarget(filename: string): LocalUploadTarget | null {
  if (!/^\d+-[a-f0-9]{12}(?:\.[a-z0-9_-]{1,12})?$/i.test(filename)) return null;
  return { kind: "local-upload", filename };
}

export function localUploadReferenceMatches(
  reference: string,
  target: LocalUploadTarget,
): boolean {
  try {
    const url = new URL(reference, "https://workrate.invalid");
    return url.pathname === `/uploads/${target.filename}`;
  } catch {
    return false;
  }
}

export function privateStorageTargetFromReference(reference: string): PrivateStorageTarget | null {
  const path = referencePath(reference);
  if (path) return objectStorageTarget(path);
  try {
    const url = new URL(reference, "https://workrate.invalid");
    const match = url.pathname.match(/^\/uploads\/([^/]+)$/);
    return match ? localUploadTarget(match[1]) : null;
  } catch {
    return null;
  }
}

function chatGrantPayload(target: PrivateStorageTarget, enquiryId: number, expiresAt: number): string {
  const objectIdentity = target.kind === "object"
    ? `${target.bucketId}\n${target.objectName}`
    : target.filename;
  return `workrate-chat-media-v1\n${target.kind}\n${enquiryId}\n${expiresAt}\n${objectIdentity}`;
}

function chatMediaSecret(): string {
  const secret = process.env.WORKRATE_CHAT_MEDIA_SIGNING_SECRET?.trim();
  if (!secret || Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("WORKRATE_CHAT_MEDIA_SIGNING_SECRET must contain at least 32 bytes.");
  }
  return secret;
}

function signChatMediaGrant(target: PrivateStorageTarget, enquiryId: number, expiresAt: number): string {
  return createHmac("sha256", chatMediaSecret())
    .update(chatGrantPayload(target, enquiryId, expiresAt))
    .digest("base64url");
}

export function withChatMediaAccess(url: string, enquiryId: number): string {
  if (!Number.isSafeInteger(enquiryId) || enquiryId <= 0) {
    throw new Error("A valid enquiry is required to issue a customer media link.");
  }
  const target = privateStorageTargetFromReference(url);
  if (!target) throw new Error("The media link does not point to a supported private upload.");
  const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
  const signature = signChatMediaGrant(target, enquiryId, expiresAt);
  const absolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(url);
  const parsed = new URL(url, "https://workrate.invalid");
  parsed.searchParams.set("mediaEnquiryId", String(enquiryId));
  parsed.searchParams.set("mediaExpiresAt", String(expiresAt));
  parsed.searchParams.set("mediaSignature", signature);
  return absolute ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export function verifyChatMediaGrant(
  target: PrivateStorageTarget | null,
  grant: ChatMediaGrant | null,
  now = Date.now(),
): grant is ChatMediaGrant {
  if (
    !target
    || !grant
    || !Number.isSafeInteger(grant.enquiryId)
    || grant.enquiryId <= 0
    || !Number.isSafeInteger(grant.expiresAt)
    || grant.expiresAt <= now
    || grant.expiresAt > now + 24 * 60 * 60 * 1000 + 60_000
    || !/^[A-Za-z0-9_-]{43}$/.test(grant.signature)
  ) return false;

  try {
    const expected = Buffer.from(signChatMediaGrant(target, grant.enquiryId, grant.expiresAt));
    const provided = Buffer.from(grant.signature);
    return expected.length === provided.length && timingSafeEqual(expected, provided);
  } catch {
    return false;
  }
}

export function storageTargetMatchesAnyReference(
  references: readonly string[],
  target: PrivateStorageTarget,
): boolean {
  for (const reference of references.flatMap(safeReferenceValues)) {
    if (target.kind === "object" && privateObjectReferenceMatches(reference, target)) return true;
    if (target.kind === "local-upload" && localUploadReferenceMatches(reference, target)) return true;
  }
  return false;
}

function likePattern(target: PrivateStorageTarget): string {
  const needle = target.kind === "object"
    ? target.objectPath
    : `/uploads/${target.filename}`;
  return `%${needle.replace(/[\\%_]/g, "\\$&")}%`;
}

async function dbReferenceRepository(): Promise<StorageReferenceRepository> {
  const [
    { db, companiesTable, enquiriesTable, enquiryAttachmentsTable, jobsTable, jobProductionDocumentsTable, conceptVisualsTable },
  ] = await Promise.all([import("@workspace/db")]);
  const patternCache = new Map<string, string>();
  const patternFor = (target: PrivateStorageTarget) => {
    const key = target.kind === "object"
      ? `${target.bucketId}/${target.objectName}`
      : target.filename;
    let pattern = patternCache.get(key);
    if (!pattern) {
      pattern = likePattern(target);
      patternCache.set(key, pattern);
    }
    return pattern;
  };
  const refMatch = (column: any, pattern: string) => like(column, pattern);

  return {
    async findTenantReferences(userId, target) {
      const pattern = patternFor(target);
      const [companies, enquiries, attachments, jobs, productionDocuments, concepts] = await Promise.all([
        db.select({
          quoteTemplateUrl: companiesTable.quoteTemplateUrl,
          invoiceTemplateUrl: companiesTable.invoiceTemplateUrl,
        }).from(companiesTable).where(and(
          eq(companiesTable.ownerUserId, userId),
          or(refMatch(companiesTable.quoteTemplateUrl, pattern), refMatch(companiesTable.invoiceTemplateUrl, pattern)),
        )),
        db.select({ attachmentUrls: enquiriesTable.attachmentUrls }).from(enquiriesTable).where(and(
          eq(enquiriesTable.ownerUserId, userId),
          refMatch(enquiriesTable.attachmentUrls, pattern),
        )),
        db.select({ url: enquiryAttachmentsTable.url })
          .from(enquiryAttachmentsTable)
          .innerJoin(enquiriesTable, eq(enquiryAttachmentsTable.enquiryId, enquiriesTable.id))
          .where(and(eq(enquiriesTable.ownerUserId, userId), refMatch(enquiryAttachmentsTable.url, pattern))),
        db.select({ completionPhotoUrls: jobsTable.completionPhotoUrls }).from(jobsTable).where(and(
          eq(jobsTable.ownerUserId, userId),
          refMatch(jobsTable.completionPhotoUrls, pattern),
        )),
        db.select({ objectPath: jobProductionDocumentsTable.objectPath, url: jobProductionDocumentsTable.url })
          .from(jobProductionDocumentsTable)
          .innerJoin(jobsTable, eq(jobProductionDocumentsTable.jobId, jobsTable.id))
          .where(and(
            eq(jobsTable.ownerUserId, userId),
            or(refMatch(jobProductionDocumentsTable.objectPath, pattern), refMatch(jobProductionDocumentsTable.url, pattern)),
          )),
        db.select({
          generatedImageUrl: conceptVisualsTable.generatedImageUrl,
          originalPhotoUrl: conceptVisualsTable.originalPhotoUrl,
        })
          .from(conceptVisualsTable)
          .innerJoin(enquiriesTable, eq(conceptVisualsTable.enquiryId, enquiriesTable.id))
          .where(and(
            eq(enquiriesTable.ownerUserId, userId),
            or(refMatch(conceptVisualsTable.generatedImageUrl, pattern), refMatch(conceptVisualsTable.originalPhotoUrl, pattern)),
          )),
      ]);
      return [
        ...companies.flatMap((row) => [row.quoteTemplateUrl, row.invoiceTemplateUrl]),
        ...enquiries.map((row) => row.attachmentUrls),
        ...attachments.map((row) => row.url),
        ...jobs.map((row) => row.completionPhotoUrls),
        ...productionDocuments.flatMap((row) => [row.objectPath, row.url]),
        ...concepts.flatMap((row) => [row.generatedImageUrl, row.originalPhotoUrl]),
      ].filter((value): value is string => typeof value === "string");
    },

    async findChatReferences(enquiryId, target) {
      const pattern = patternFor(target);
      const [enquiry] = await db.select({
        id: enquiriesTable.id,
        attachmentUrls: enquiriesTable.attachmentUrls,
      }).from(enquiriesTable).where(and(
        eq(enquiriesTable.id, enquiryId),
        // Chat media grants are issued only by a token-authorized chat route.
        // Requiring an active chat-token record prevents grants for unrelated
        // enquiry rows from becoming a general-purpose document capability.
        isNotNull(enquiriesTable.chatToken),
      )).limit(1);
      if (!enquiry) return [];

      const [attachments, concepts] = await Promise.all([
        db.select({ url: enquiryAttachmentsTable.url })
          .from(enquiryAttachmentsTable)
          .where(and(eq(enquiryAttachmentsTable.enquiryId, enquiry.id), refMatch(enquiryAttachmentsTable.url, pattern))),
        db.select({
          generatedImageUrl: conceptVisualsTable.generatedImageUrl,
          originalPhotoUrl: conceptVisualsTable.originalPhotoUrl,
        }).from(conceptVisualsTable).where(and(
          eq(conceptVisualsTable.enquiryId, enquiry.id),
          or(refMatch(conceptVisualsTable.generatedImageUrl, pattern), refMatch(conceptVisualsTable.originalPhotoUrl, pattern)),
        )),
      ]);
      return [
        enquiry.attachmentUrls,
        ...attachments.map((row) => row.url),
        ...concepts.flatMap((row) => [row.generatedImageUrl, row.originalPhotoUrl]),
      ].filter((value): value is string => typeof value === "string");
    },
  };
}

export async function canReadPrivateStorageTarget(input: {
  target: PrivateStorageTarget | null;
  userId?: string | null;
  chatGrant?: ChatMediaGrant | null;
  repository?: StorageReferenceRepository;
}): Promise<boolean> {
  const { target, userId, chatGrant } = input;
  const validChatGrant = verifyChatMediaGrant(target, chatGrant ?? null);
  if (!target || (!userId && !validChatGrant)) return false;
  const repository = input.repository ?? await dbReferenceRepository();

  if (userId) {
    const references = await repository.findTenantReferences(userId, target);
    if (storageTargetMatchesAnyReference(references, target)) return true;
  }
  if (validChatGrant && chatGrant) {
    const references = await repository.findChatReferences(chatGrant.enquiryId, target);
    if (storageTargetMatchesAnyReference(references, target)) return true;
  }
  return false;
}
