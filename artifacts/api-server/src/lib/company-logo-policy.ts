const COMPANY_LOGO_URL = /^\/api\/company-logos\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;

export function companyLogoServingUrl(publicId: string): string {
  return `/api/company-logos/${publicId}`;
}

export function parseCompanyLogoPublicId(reference: unknown): string | null {
  if (typeof reference !== "string") return null;
  return COMPANY_LOGO_URL.exec(reference)?.[1]?.toLowerCase() ?? null;
}

export function companyLogoAssetMatchesTenant(
  asset: { ownerUserId: string; companyId: number },
  ownerUserId: string,
  companyId: number,
): boolean {
  return asset.ownerUserId === ownerUserId && asset.companyId === companyId;
}

export function chooseDocumentLogoAsset<T extends { ownerUserId: string; companyId: number }>(input: {
  restorationAsset?: T | null;
  snapshotAsset?: T | null;
  ownerUserId: string | null | undefined;
  companyId: number | null | undefined;
}): T | null {
  const { restorationAsset, snapshotAsset, ownerUserId, companyId } = input;
  if (!ownerUserId || !companyId) return null;
  const candidate = restorationAsset ?? snapshotAsset;
  if (!candidate || !companyLogoAssetMatchesTenant(candidate, ownerUserId, companyId)) {
    return null;
  }
  return candidate;
}

export function documentBelongsToOwner(
  document: {
    documentType: string;
    enquiryId: number | null;
    ownerUserId: string | null;
  },
  ownerUserId: string,
  enquiryOwnerUserId?: string | null,
): boolean {
  if (document.documentType === "invoice" || document.enquiryId == null) {
    return document.ownerUserId === ownerUserId;
  }
  return (!document.ownerUserId || document.ownerUserId === ownerUserId)
    && enquiryOwnerUserId === ownerUserId;
}

export function brandingSnapshotWithLogo(
  snapshot: string | null | undefined,
  logoUrl: string | null,
): string | null {
  if (!snapshot) return snapshot ?? null;
  try {
    const parsed = JSON.parse(snapshot);
    if (
      !parsed
      || typeof parsed !== "object"
      || Array.isArray(parsed)
      || !Object.keys(parsed).some((key) => key !== "manualQuoteDetails")
    ) {
      return snapshot;
    }
    return JSON.stringify({ ...parsed, logoUrl });
  } catch {
    return snapshot;
  }
}
