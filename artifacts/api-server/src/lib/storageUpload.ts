/**
 * Server-side upload utility for WorkRate object storage.
 *
 * The chat upload handler and concept-visuals route write files server-side
 * (not via presigned URLs). This utility wraps the GCS client so both routes
 * can upload and download without sharing implementation details.
 */
import { createHash, randomUUID } from "crypto";
import { objectStorageClient } from "./objectStorage";
import {
  objectPathForNewObject,
  requireStorageEnvironmentConfig,
  resolvePrivateObjectPath,
} from "./storage-environment";
import { getWorkRatePublicUrl } from "./public-url";

// ── Public API ────────────────────────────────────────────────────────────────

export interface StorageUploadResult {
  /** e.g. "/objects/development/uploads/{uuid}.png" */
  objectPath: string;
}

export interface CompanyLogoStorageIdentity {
  publicId: string;
  ownerUserId: string;
  companyId: number;
}

export interface CompanyLogoStorageRecord extends CompanyLogoStorageIdentity {
  objectPath: string;
  contentType: string;
  fileSizeBytes: number;
  sha256: string;
}

/**
 * Upload a Buffer to object storage.
 * Returns the objectPath suitable for serving via GET /api/storage/objects/*.
 */
export async function uploadBufferToStorage(
  buffer: Buffer,
  contentType: string,
  namespace = "uploads",
): Promise<StorageUploadResult> {
  const storage = requireStorageEnvironmentConfig();

  const ext = contentType === "image/png" ? "png"
    : (contentType === "image/jpeg" || contentType === "image/jpg") ? "jpg"
    : contentType === "image/webp" ? "webp"
    : (contentType === "image/heic" || contentType === "image/heif") ? "heic"
    : contentType === "application/pdf" ? "pdf"
    : contentType.includes("spreadsheetml") ? "xlsx"
    : contentType === "application/vnd.ms-excel" ? "xls"
    : contentType === "text/csv" ? "csv"
    : contentType.includes("wordprocessingml") ? "docx"
    : contentType === "application/msword" ? "doc"
    : "bin";

  const uuid = randomUUID();
  // Namespaces let sensitive domains opt out of the generic storage serving
  // route while preserving the existing upload path for normal app assets.
  const safeNamespace = /^[a-z0-9_-]+$/i.test(namespace) ? namespace : "uploads";
  const relativePath = `${safeNamespace}/${uuid}.${ext}`;
  const gcsObjectName = `${storage.environmentObjectPrefix}/${relativePath}`;

  const bucket = objectStorageClient.bucket(storage.bucketId);
  const file = bucket.file(gcsObjectName);
  await file.save(buffer, { contentType, resumable: false });

  const objectPath = objectPathForNewObject(relativePath, storage);
  return { objectPath };
}

/**
 * Upload a company logo with server-authored tenant metadata. Callers must pass
 * identity from the authenticated request and the owner's company row.
 */
export async function uploadCompanyLogoBufferToStorage(
  buffer: Buffer,
  contentType: string,
  identity: CompanyLogoStorageIdentity,
): Promise<CompanyLogoStorageRecord> {
  if (!isSupportedCompanyLogoType(contentType)) {
    throw new Error("Unsupported company logo image type.");
  }
  if (buffer.length <= 0 || buffer.length > MAX_LOGO_BYTES) {
    throw new Error("Company logo size is outside the allowed range.");
  }
  if (!identity.ownerUserId || !identity.publicId || !Number.isSafeInteger(identity.companyId)) {
    throw new Error("Company logo ownership context is invalid.");
  }

  const storage = requireStorageEnvironmentConfig();
  const extension = contentType === "image/png" ? "png"
    : (contentType === "image/jpeg" || contentType === "image/jpg") ? "jpg"
    : contentType === "image/webp" ? "webp"
    : "bin";
  const relativePath = `uploads/${randomUUID()}.${extension}`;
  const objectPath = objectPathForNewObject(relativePath, storage);
  const resolved = resolvePrivateObjectPath(objectPath, storage);
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const customMetadata = {
    "workrate-purpose": "company-logo",
    "workrate-owner-user-id": identity.ownerUserId,
    "workrate-company-id": String(identity.companyId),
    "workrate-logo-public-id": identity.publicId,
    "workrate-content-sha256": sha256,
  };
  const file = objectStorageClient.bucket(resolved.bucketId).file(resolved.objectName);
  await file.save(buffer, {
    resumable: false,
    metadata: { contentType, metadata: customMetadata },
  });

  return {
    ...identity,
    objectPath,
    contentType,
    fileSizeBytes: buffer.length,
    sha256,
  };
}

export async function deleteUnregisteredCompanyLogoObject(
  objectPath: string,
): Promise<void> {
  const storage = requireStorageEnvironmentConfig();
  const expectedPrefix = `/objects/${storage.environment}/uploads/`;
  if (!objectPath.startsWith(expectedPrefix)) {
    throw new Error("Refusing to delete an object outside the current uploads environment.");
  }
  const resolved = resolvePrivateObjectPath(objectPath, storage);
  if (resolved.legacy || resolved.bucketId !== storage.bucketId) {
    throw new Error("Refusing to delete an unauthorized logo object.");
  }
  await objectStorageClient.bucket(storage.bucketId).file(resolved.objectName).delete({
    ignoreNotFound: true,
  });
}

/**
 * Download an object from storage into a Buffer.
 * @param objectPath - the environment-scoped path returned by uploadBufferToStorage
 */
export async function downloadBufferFromStorage(objectPath: string): Promise<Buffer> {
  const resolved = resolvePrivateObjectPath(objectPath);

  const bucket = objectStorageClient.bucket(resolved.bucketId);
  const file = bucket.file(resolved.objectName);
  const [buffer] = await file.download();
  return buffer;
}

const LOGO_OBJECT_PATH =
  /^\/objects\/(?:(?:development|staging|production)\/)?uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:png|jpe?g|webp|svg|bin)$/i;
const MAX_LOGO_BYTES = 5 * 1024 * 1024;

export type LogoStorageFailureReason =
  | "url_parse_failed"
  | "object_path_rejected"
  | "storage_path_rejected"
  | "object_not_found"
  | "storage_permission_denied"
  | "object_lookup_failed"
  | "storage_read_failed"
  | "mime_validation_failed"
  | "metadata_validation_failed";

export class LogoStorageDiagnosticError extends Error {
  constructor(readonly diagnosticReason: LogoStorageFailureReason) {
    super(diagnosticReason);
    this.name = "LogoStorageDiagnosticError";
  }
}

function gcsFailureReason(
  error: unknown,
  fallback: "object_lookup_failed" | "storage_read_failed",
): LogoStorageFailureReason {
  if (!error || typeof error !== "object") return fallback;
  const candidate = error as {
    code?: unknown;
    statusCode?: unknown;
    response?: { statusCode?: unknown };
  };
  const status = Number(
    candidate.statusCode ?? candidate.response?.statusCode ?? candidate.code,
  );
  if (status === 401 || status === 403) return "storage_permission_denied";
  if (status === 404) return "object_not_found";
  return fallback;
}

const SUPPORTED_COMPANY_LOGO_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/svg+xml",
]);

export function isSupportedCompanyLogoType(contentType: string): boolean {
  return SUPPORTED_COMPANY_LOGO_TYPES.has(contentType.toLowerCase());
}

export function companyLogoMetadataMatches(
  metadata: Record<string, unknown> | undefined,
  expected: CompanyLogoStorageRecord,
): boolean {
  return metadata?.["workrate-purpose"] === "company-logo"
    && metadata?.["workrate-owner-user-id"] === expected.ownerUserId
    && metadata?.["workrate-company-id"] === String(expected.companyId)
    && metadata?.["workrate-logo-public-id"] === expected.publicId
    && metadata?.["workrate-content-sha256"] === expected.sha256;
}

/**
 * Read a registered company logo only after its GCS metadata matches the
 * database ownership record and current environment-scoped object path.
 */
export async function downloadOwnedCompanyLogoBuffer(
  asset: CompanyLogoStorageRecord,
  expected: CompanyLogoStorageIdentity,
): Promise<Buffer> {
  if (
    asset.ownerUserId !== expected.ownerUserId
    || asset.companyId !== expected.companyId
    || asset.publicId !== expected.publicId
  ) {
    throw new Error("Company logo ownership does not match the document tenant.");
  }
  if (!isSupportedCompanyLogoType(asset.contentType)) {
    throw new Error("Stored company logo has an unsupported image type.");
  }
  if (
    !Number.isSafeInteger(asset.fileSizeBytes)
    || asset.fileSizeBytes <= 0
    || asset.fileSizeBytes > MAX_LOGO_BYTES
    || !/^[a-f0-9]{64}$/i.test(asset.sha256)
  ) {
    throw new Error("Stored company logo metadata is invalid.");
  }

  const storage = requireStorageEnvironmentConfig();
  const environmentUploadsPrefix = `/objects/${storage.environment}/uploads/`;
  const canonicalPath = new RegExp(
    `^/objects/${storage.environment}/uploads/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.(?:png|jpe?g|webp|bin)$`,
    "i",
  );
  if (
    !asset.objectPath.startsWith(environmentUploadsPrefix)
    || !canonicalPath.test(asset.objectPath)
  ) {
    throw new Error("Company logo is outside the current uploads environment.");
  }
  const resolved = resolvePrivateObjectPath(asset.objectPath, storage);
  if (resolved.legacy || resolved.bucketId !== storage.bucketId) {
    throw new Error("Company logo storage location is not authorized.");
  }

  const file = objectStorageClient.bucket(storage.bucketId).file(resolved.objectName);
  const [metadata] = await file.getMetadata();
  const storedContentType = String(metadata.contentType ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const objectSize = Number(metadata.size);
  const customMetadata = (metadata.metadata ?? {}) as Record<string, unknown>;
  if (
    storedContentType !== asset.contentType.toLowerCase()
    || objectSize !== asset.fileSizeBytes
    || !companyLogoMetadataMatches(customMetadata, asset)
  ) {
    throw new Error("Stored company logo ownership metadata did not match.");
  }

  const [buffer] = await file.download();
  if (
    buffer.length !== asset.fileSizeBytes
    || buffer.length > MAX_LOGO_BYTES
    || createHash("sha256").update(buffer).digest("hex") !== asset.sha256
  ) {
    throw new Error("Stored company logo content did not match its ownership record.");
  }
  return buffer;
}

/**
 * Read a company logo from the existing uploads namespace. The canonical
 * environment resolver remains the authority for bucket and environment
 * isolation; MIME and size checks prevent unrelated uploaded files from being
 * treated as logos. SVG uploads historically use a .bin suffix.
 */
export async function downloadLogoBufferFromStorage(objectPath: string): Promise<Buffer> {
  if (!LOGO_OBJECT_PATH.test(objectPath)) {
    throw new LogoStorageDiagnosticError("object_path_rejected");
  }

  let resolved: ReturnType<typeof resolvePrivateObjectPath>;
  try {
    resolved = resolvePrivateObjectPath(objectPath);
  } catch {
    throw new LogoStorageDiagnosticError("storage_path_rejected");
  }
  const file = objectStorageClient.bucket(resolved.bucketId).file(resolved.objectName);
  let metadata: { contentType?: string; size?: string | number };
  try {
    const [storedMetadata] = await file.getMetadata();
    metadata = storedMetadata;
  } catch (error) {
    throw new LogoStorageDiagnosticError(gcsFailureReason(error, "object_lookup_failed"));
  }
  const contentType = String(metadata.contentType ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const extension = objectPath.slice(objectPath.lastIndexOf(".") + 1).toLowerCase();
  const allowedTypesByExtension: Record<string, ReadonlySet<string>> = {
    png: new Set(["image/png"]),
    jpg: new Set(["image/jpeg", "image/jpg"]),
    jpeg: new Set(["image/jpeg", "image/jpg"]),
    webp: new Set(["image/webp"]),
    svg: new Set(["image/svg+xml"]),
    bin: new Set(["image/svg+xml"]),
  };
  if (!allowedTypesByExtension[extension]?.has(contentType)) {
    throw new LogoStorageDiagnosticError("mime_validation_failed");
  }

  const size = Number(metadata.size);
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_LOGO_BYTES) {
    throw new LogoStorageDiagnosticError("metadata_validation_failed");
  }

  let buffer: Buffer;
  try {
    [buffer] = await file.download();
  } catch (error) {
    throw new LogoStorageDiagnosticError(gcsFailureReason(error, "storage_read_failed"));
  }
  if (buffer.length !== size || buffer.length > MAX_LOGO_BYTES) {
    throw new LogoStorageDiagnosticError("metadata_validation_failed");
  }
  return buffer;
}

/**
 * Construct the full HTTPS serving URL for an objectPath.
 * Uses the host from the incoming request.
 *
 * In production behind Replit's proxy (with trust proxy enabled), req.protocol
 * is "https". In local dev it is "http" — both work since the serving route
 * is registered on the same server.
 */
export function storageServingUrl(
  req: { protocol: string; get: (header: string) => string | undefined },
  objectPath: string,
): string {
  resolvePrivateObjectPath(objectPath);
  const host = req.get("host") ?? "localhost";
  return `${req.protocol}://${host}/api/storage${objectPath}`;
}

export function storageServingUrlFromRuntime(objectPath: string): string {
  resolvePrivateObjectPath(objectPath);
  return `${getWorkRatePublicUrl()}/api/storage${objectPath}`;
}

/**
 * Returns true when a stored attachment URL points to Object Storage
 * (i.e. was uploaded after the GCS migration).
 */
export function isStorageUrl(url: string): boolean {
  return url.includes("/api/storage/objects/");
}

/**
 * Extracts the objectPath (e.g. "/objects/uploads/{uuid}.png") from a full
 * storage serving URL or a bare objectPath.
 */
export function parseObjectPath(url: string): string {
  if (url.startsWith("/objects/")) {
    resolvePrivateObjectPath(url);
    return url;
  }
  const match = url.match(/\/api\/storage(\/objects\/.*)/);
  if (match?.[1]) {
    resolvePrivateObjectPath(match[1]);
    return match[1];
  }
  throw new Error(`Cannot parse objectPath from URL: "${url}"`);
}

/** Parse a logo reference without including its URL or path in any error. */
export function parseLogoObjectPath(url: string): string {
  let objectPath: string | null = null;
  if (url.startsWith("/objects/")) {
    objectPath = url;
  } else {
    const match = url.match(/\/api\/storage(\/objects\/.*)/);
    if (match?.[1]) objectPath = match[1];
  }
  if (!objectPath) {
    throw new LogoStorageDiagnosticError("url_parse_failed");
  }
  try {
    resolvePrivateObjectPath(objectPath);
  } catch {
    throw new LogoStorageDiagnosticError("storage_path_rejected");
  }
  return objectPath;
}
