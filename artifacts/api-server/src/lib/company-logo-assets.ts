import { and, desc, eq } from "drizzle-orm";
import {
  companyLogoAssetsTable,
  db,
  documentLogoRestorationsTable,
} from "@workspace/db";
import {
  downloadOwnedCompanyLogoBuffer,
  type CompanyLogoStorageIdentity,
  type CompanyLogoStorageRecord,
} from "./storageUpload";
import {
  brandingSnapshotWithLogo,
  chooseDocumentLogoAsset,
  companyLogoAssetMatchesTenant,
  companyLogoServingUrl,
  parseCompanyLogoPublicId,
} from "./company-logo-policy";
import { rasterizeCompanyLogo } from "./company-logo-image";
import { companyBrandingSnapshot } from "./document-branding";

export {
  brandingSnapshotWithLogo,
  companyLogoAssetMatchesTenant,
  companyLogoServingUrl,
  parseCompanyLogoPublicId,
  chooseDocumentLogoAsset,
} from "./company-logo-policy";
export { hasUnsafeSvgReferences, rasterizeCompanyLogo } from "./company-logo-image";


export type CompanyLogoAsset = typeof companyLogoAssetsTable.$inferSelect;

export function companyLogoAssetStorageRecord(
  asset: CompanyLogoAsset,
): CompanyLogoStorageRecord {
  return {
    publicId: asset.publicId,
    ownerUserId: asset.ownerUserId,
    companyId: asset.companyId,
    objectPath: asset.objectPath,
    contentType: asset.contentType,
    fileSizeBytes: asset.fileSizeBytes,
    sha256: asset.sha256,
  };
}

export function companyLogoAssetIdentity(
  asset: CompanyLogoAsset,
): CompanyLogoStorageIdentity {
  return {
    publicId: asset.publicId,
    ownerUserId: asset.ownerUserId,
    companyId: asset.companyId,
  };
}

export async function findOwnedCompanyLogoAsset(
  ownerUserId: string,
  companyId: number,
  reference: unknown,
): Promise<CompanyLogoAsset | null> {
  const publicId = parseCompanyLogoPublicId(reference);
  if (!publicId || !ownerUserId || !Number.isSafeInteger(companyId)) return null;
  const [asset] = await db
    .select()
    .from(companyLogoAssetsTable)
    .where(and(
      eq(companyLogoAssetsTable.publicId, publicId),
      eq(companyLogoAssetsTable.ownerUserId, ownerUserId),
      eq(companyLogoAssetsTable.companyId, companyId),
    ))
    .limit(1);
  if (
    !asset
    || asset.publicId !== publicId
    || !companyLogoAssetMatchesTenant(asset, ownerUserId, companyId)
  ) {
    return null;
  }
  return asset;
}

export async function findCompanyLogoAssetByPublicId(
  publicId: string,
): Promise<CompanyLogoAsset | null> {
  const [asset] = await db
    .select()
    .from(companyLogoAssetsTable)
    .where(eq(companyLogoAssetsTable.publicId, publicId))
    .limit(1);
  return asset ?? null;
}

/**
 * For a saved document, an explicit restoration takes precedence over the
 * immutable branding snapshot. Otherwise only a tenant-owned registered logo
 * can be resolved from the snapshot's URL.
 */
export async function resolveDocumentLogoAsset(input: {
  quoteId?: number | null;
  ownerUserId: string | null | undefined;
  companyId: number | null | undefined;
  logoUrl: unknown;
}): Promise<CompanyLogoAsset | null> {
  const { quoteId, ownerUserId, companyId } = input;
  if (!ownerUserId || !companyId) return null;

  if (quoteId != null) {
    const [restoration] = await db
      .select({ logoAssetId: documentLogoRestorationsTable.logoAssetId })
      .from(documentLogoRestorationsTable)
      .where(and(
        eq(documentLogoRestorationsTable.quoteId, quoteId),
        eq(documentLogoRestorationsTable.ownerUserId, ownerUserId),
        eq(documentLogoRestorationsTable.companyId, companyId),
      ))
      .orderBy(
        desc(documentLogoRestorationsTable.createdAt),
        desc(documentLogoRestorationsTable.id),
      )
      .limit(1);

    if (restoration) {
      const [restoredAsset] = await db
        .select()
        .from(companyLogoAssetsTable)
        .where(and(
          eq(companyLogoAssetsTable.id, restoration.logoAssetId),
          eq(companyLogoAssetsTable.ownerUserId, ownerUserId),
          eq(companyLogoAssetsTable.companyId, companyId),
        ))
        .limit(1);
      return chooseDocumentLogoAsset({
        restorationAsset: restoredAsset ?? null,
        ownerUserId,
        companyId,
      });
    }
  }

  const snapshotAsset = await findOwnedCompanyLogoAsset(ownerUserId, companyId, input.logoUrl);
  return chooseDocumentLogoAsset({ snapshotAsset, ownerUserId, companyId });
}

export async function verifyCompanyLogoAssetStorage(
  asset: CompanyLogoAsset,
): Promise<Buffer> {
  return downloadOwnedCompanyLogoBuffer(
    companyLogoAssetStorageRecord(asset),
    companyLogoAssetIdentity(asset),
  );
}

export async function safeDocumentLogoUrl(input: {
  quoteId?: number | null;
  ownerUserId: string | null | undefined;
  companyId: number | null | undefined;
  logoUrl: unknown;
}): Promise<string | null> {
  const asset = await resolveDocumentLogoAsset(input);
  if (!asset) return null;
  try {
    await verifyCompanyLogoAssetStorage(asset);
    return companyLogoServingUrl(asset.publicId);
  } catch {
    return null;
  }
}

/**
 * Sanitize only the response copy of a snapshot. The stored historical JSON is
 * never rewritten; unverified legacy logo references are hidden until restore.
 */
export async function safeDocumentBrandingSnapshot(input: {
  snapshot: string | null | undefined;
  quoteId: number;
  ownerUserId: string | null | undefined;
  companyId: number | null | undefined;
  companyBranding?: Record<string, unknown> | null;
}): Promise<string | null> {
  let saved: Record<string, unknown> | null = null;
  try {
    const value = input.snapshot ? JSON.parse(input.snapshot) : null;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      saved = value as Record<string, unknown>;
    }
  } catch {
    // An unreadable snapshot follows the existing live-company fallback.
  }
  const hasSavedBranding = Boolean(
    saved && Object.keys(saved).some((key) => key !== "manualQuoteDetails"),
  );
  const liveSnapshot = companyBrandingSnapshot(input.companyBranding);
  const responseSnapshot = hasSavedBranding
    ? input.snapshot!
    : liveSnapshot
      ? JSON.stringify({
          ...JSON.parse(liveSnapshot),
          ...(saved?.manualQuoteDetails !== undefined
            ? { manualQuoteDetails: saved.manualQuoteDetails }
            : {}),
        })
      : input.snapshot ?? null;
  if (!responseSnapshot) return null;

  const logoUrl = await safeDocumentLogoUrl({
    quoteId: input.quoteId,
    ownerUserId: input.ownerUserId,
    companyId: input.companyId,
    logoUrl: hasSavedBranding ? saved?.logoUrl : input.companyBranding?.logoUrl,
  });
  return brandingSnapshotWithLogo(responseSnapshot, logoUrl);
}
