import { createHash } from "node:crypto";
import { Router, type IRouter } from "express";
import { getAuth } from "@clerk/express";
import {
  companiesTable,
  db,
  documentLogoRestorationPreviewsTable,
  documentLogoRestorationsTable,
  enquiriesTable,
  quotesTable,
  companyLogoAssetsTable,
} from "@workspace/db";
import { and, asc, desc, eq, inArray, lt } from "drizzle-orm";
import {
  PreviewDocumentLogoRestorationBody,
  PreviewDocumentLogoRestorationResponse,
  RestoreDocumentLogoBatchBody,
  RestoreDocumentLogoBatchResponse,
  RestoreDocumentLogoBody,
  RestoreDocumentLogoParams,
  RestoreDocumentLogoResponse,
} from "@workspace/api-zod";
import {
  companyLogoAssetMatchesTenant,
  companyLogoServingUrl,
  findOwnedCompanyLogoAsset,
  parseCompanyLogoPublicId,
  verifyCompanyLogoAssetStorage,
} from "../lib/company-logo-assets";
import { documentBelongsToOwner } from "../lib/company-logo-policy";

const router: IRouter = Router();

const requireAuth = (req: any, res: any, next: any) => {
  const auth = getAuth(req);
  if (!auth?.userId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
};

const MAX_BULK_DOCUMENTS = 500;
const PREVIEW_LIFETIME_MS = 10 * 60 * 1000;

function documentFingerprint(
  records: Array<{
    document: typeof quotesTable.$inferSelect;
    enquiryOwnerUserId: string | null;
    enquiryCustomerName: string | null;
  }>,
  company: { id: number; name: string; logoAssetId: number },
): string {
  const canonical = [...records]
    .sort((left, right) => left.document.id - right.document.id)
    .map(({ document, enquiryOwnerUserId, enquiryCustomerName }) => ({
      document,
      enquiryOwnerUserId,
      enquiryCustomerName,
    }));
  return createHash("sha256")
    .update(JSON.stringify({ company, documents: canonical }))
    .digest("hex");
}

function previewDocument(
  document: typeof quotesTable.$inferSelect,
  enquiry: { customerName: string | null } | undefined,
  alreadyRestored: boolean,
) {
  const snapshotCustomer = document.customerDetails?.split(/\r?\n/, 1)[0]?.trim();
  const customerName = snapshotCustomer || enquiry?.customerName?.trim() || "Customer";
  const reference = document.documentType === "invoice"
    ? (document.invoiceNumber?.trim() || `INV-${document.id}`)
    : (document.enquiryId == null ? `QUOTE-${document.id}` : `ENQ-${document.enquiryId}`);
  return {
    id: document.id,
    documentType: document.documentType as "quote" | "invoice",
    reference,
    customerName,
    status: document.documentType === "quote"
      ? document.proposalStatus || document.status
      : document.status,
    issuedAt: document.createdAt,
    alreadyRestored,
  };
}

router.post(
  "/documents/logo-restoration/preview",
  requireAuth,
  async (req, res): Promise<void> => {
    const { userId } = getAuth(req);
    const body = PreviewDocumentLogoRestorationBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: "Select between 1 and 500 distinct saved documents." });
      return;
    }
    const documentIds = [...body.data.documentIds].sort((left, right) => left - right);
    if (
      documentIds.length > MAX_BULK_DOCUMENTS
      || documentIds.some((id) => !Number.isSafeInteger(id))
      || new Set(documentIds).size !== documentIds.length
    ) {
      res.status(400).json({ error: "Select between 1 and 500 distinct whole-number document IDs." });
      return;
    }

    const [company] = await db
      .select()
      .from(companiesTable)
      .where(eq(companiesTable.ownerUserId, userId!))
      .limit(1);
    if (!company) {
      res.status(409).json({ error: "Set up your company profile before restoring its logo." });
      return;
    }
    const asset = await findOwnedCompanyLogoAsset(userId!, company.id, company.logoUrl);
    if (!asset || !companyLogoAssetMatchesTenant(asset, userId!, company.id)) {
      res.status(409).json({ error: "Upload and save a verified company logo before restoring it." });
      return;
    }
    try {
      await verifyCompanyLogoAssetStorage(asset);
    } catch {
      res.status(409).json({ error: "The saved company logo could not be verified in storage. Upload it again." });
      return;
    }

    const documents = await db
      .select()
      .from(quotesTable)
      .where(inArray(quotesTable.id, documentIds))
      .orderBy(asc(quotesTable.id));
    if (
      documents.length !== documentIds.length
      || documents.some((document) => !["quote", "invoice"].includes(document.documentType))
    ) {
      res.status(404).json({ error: "One or more selected documents are not available to this business." });
      return;
    }
    const enquiryIds = [...new Set(documents
      .filter((document) => document.documentType === "quote" && document.enquiryId != null)
      .map((document) => document.enquiryId!))];
    const enquiries = enquiryIds.length
      ? await db
        .select({
          id: enquiriesTable.id,
          ownerUserId: enquiriesTable.ownerUserId,
          customerName: enquiriesTable.customerName,
        })
        .from(enquiriesTable)
        .where(inArray(enquiriesTable.id, enquiryIds))
      : [];
    const enquiryById = new Map(enquiries.map((enquiry) => [enquiry.id, enquiry]));
    const fingerprintRecords = documents.map((document) => {
      const enquiry = document.enquiryId == null ? undefined : enquiryById.get(document.enquiryId);
      const enquiryOwnerUserId = enquiry?.ownerUserId ?? null;
      return {
        document,
        enquiryOwnerUserId,
        enquiryCustomerName: enquiry?.customerName ?? null,
        enquiry,
      };
    });
    if (fingerprintRecords.some(({ document, enquiryOwnerUserId }) =>
      !documentBelongsToOwner(document, userId!, enquiryOwnerUserId))) {
      res.status(404).json({ error: "One or more selected documents are not available to this business." });
      return;
    }

    const existing = await db
      .select()
      .from(documentLogoRestorationsTable)
      .where(and(
        inArray(documentLogoRestorationsTable.quoteId, documentIds),
        eq(documentLogoRestorationsTable.ownerUserId, userId!),
        eq(documentLogoRestorationsTable.companyId, company.id),
      ))
      .orderBy(
        desc(documentLogoRestorationsTable.createdAt),
        desc(documentLogoRestorationsTable.id),
      );
    const latestByDocument = new Map<number, number>();
    for (const restoration of existing) {
      if (!latestByDocument.has(restoration.quoteId)) {
        latestByDocument.set(restoration.quoteId, restoration.logoAssetId);
      }
    }

    await db
      .delete(documentLogoRestorationPreviewsTable)
      .where(lt(
        documentLogoRestorationPreviewsTable.expiresAt,
        new Date(Date.now() - 24 * 60 * 60 * 1000),
      ));
    const expiresAt = new Date(Date.now() + PREVIEW_LIFETIME_MS);
    const [preview] = await db
      .insert(documentLogoRestorationPreviewsTable)
      .values({
        ownerUserId: userId!,
        companyId: company.id,
        logoAssetId: asset.id,
        documentIds,
        documentFingerprintSha256: documentFingerprint(
          fingerprintRecords,
          { id: company.id, name: company.name, logoAssetId: asset.id },
        ),
        expiresAt,
      })
      .returning();
    res.json(PreviewDocumentLogoRestorationResponse.parse({
      previewId: preview.id,
      companyName: company.name,
      logoUrl: companyLogoServingUrl(asset.publicId),
      expiresAt: preview.expiresAt,
      documents: fingerprintRecords.map(({ document, enquiry }) =>
        previewDocument(
          document,
          enquiry,
          latestByDocument.get(document.id) === asset.id,
        )),
    }));
  },
);

router.post(
  "/documents/logo-restoration/bulk",
  requireAuth,
  async (req, res): Promise<void> => {
    const { userId } = getAuth(req);
    const body = RestoreDocumentLogoBatchBody.safeParse(req.body);
    if (
      !body.success
      || body.data.confirmed !== true
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.data.previewId)
    ) {
      res.status(400).json({ error: "Confirm the reviewed logo restoration." });
      return;
    }

    const preview = await db.query.documentLogoRestorationPreviewsTable.findFirst({
      where: and(
        eq(documentLogoRestorationPreviewsTable.id, body.data.previewId),
        eq(documentLogoRestorationPreviewsTable.ownerUserId, userId!),
      ),
    });
    if (!preview) {
      res.status(404).json({ error: "Restoration preview not found." });
      return;
    }
    if (preview.usedAt) {
      res.status(409).json({ error: "This preview has already been used. Review the documents again." });
      return;
    }
    if (preview.expiresAt.getTime() <= Date.now()) {
      res.status(409).json({ error: "This preview expired. Review the documents again." });
      return;
    }

    const [company] = await db
      .select()
      .from(companiesTable)
      .where(and(
        eq(companiesTable.id, preview.companyId),
        eq(companiesTable.ownerUserId, userId!),
      ))
      .limit(1);
    if (!company) {
      res.status(404).json({ error: "Restoration preview not found." });
      return;
    }
    const asset = await findOwnedCompanyLogoAsset(userId!, company.id, company.logoUrl);
    if (
      !asset
      || asset.id !== preview.logoAssetId
      || !companyLogoAssetMatchesTenant(asset, userId!, company.id)
    ) {
      res.status(409).json({ error: "The saved company logo changed. Review the documents again." });
      return;
    }
    try {
      await verifyCompanyLogoAssetStorage(asset);
    } catch {
      res.status(409).json({ error: "The saved company logo could not be verified in storage. Upload it again." });
      return;
    }

    const result = await db.transaction(async (tx) => {
      const [lockedPreview] = await tx
        .select()
        .from(documentLogoRestorationPreviewsTable)
        .where(and(
          eq(documentLogoRestorationPreviewsTable.id, preview.id),
          eq(documentLogoRestorationPreviewsTable.ownerUserId, userId!),
        ))
        .for("update")
        .limit(1);
      if (!lockedPreview || lockedPreview.usedAt || lockedPreview.expiresAt.getTime() <= Date.now()) {
        return { error: "expired_or_used" as const };
      }

      const [lockedCompany] = await tx
        .select()
        .from(companiesTable)
        .where(and(
          eq(companiesTable.id, lockedPreview.companyId),
          eq(companiesTable.ownerUserId, userId!),
        ))
        .for("share")
        .limit(1);
      const currentPublicId = parseCompanyLogoPublicId(lockedCompany?.logoUrl);
      if (
        !lockedCompany
        || currentPublicId !== asset.publicId
        || lockedPreview.logoAssetId !== asset.id
      ) {
        return { error: "logo_changed" as const };
      }
      const [lockedAsset] = await tx
        .select()
        .from(companyLogoAssetsTable)
        .where(and(
          eq(companyLogoAssetsTable.id, lockedPreview.logoAssetId),
          eq(companyLogoAssetsTable.ownerUserId, userId!),
          eq(companyLogoAssetsTable.companyId, lockedCompany.id),
        ))
        .for("share")
        .limit(1);
      if (!lockedAsset) return { error: "logo_changed" as const };

      const lockedDocuments = await tx
        .select()
        .from(quotesTable)
        .where(inArray(quotesTable.id, lockedPreview.documentIds))
        .orderBy(asc(quotesTable.id))
        .for("update");
      if (
        lockedDocuments.length !== lockedPreview.documentIds.length
        || lockedDocuments.some((document) => !["quote", "invoice"].includes(document.documentType))
      ) {
        return { error: "documents_changed" as const };
      }
      const lockedEnquiryIds = [...new Set(lockedDocuments
        .filter((document) => document.documentType === "quote" && document.enquiryId != null)
        .map((document) => document.enquiryId!))];
      const lockedEnquiries = lockedEnquiryIds.length
        ? await tx
          .select({
            id: enquiriesTable.id,
            ownerUserId: enquiriesTable.ownerUserId,
          customerName: enquiriesTable.customerName,
          })
          .from(enquiriesTable)
          .where(inArray(enquiriesTable.id, lockedEnquiryIds))
          .orderBy(asc(enquiriesTable.id))
          .for("share")
        : [];
      const lockedEnquiryById = new Map(lockedEnquiries.map((enquiry) => [enquiry.id, enquiry]));
      const lockedFingerprintRecords = lockedDocuments.map((document) => ({
        document,
        enquiryOwnerUserId: document.enquiryId == null
          ? null
          : lockedEnquiryById.get(document.enquiryId)?.ownerUserId ?? null,
        enquiryCustomerName: document.enquiryId == null
          ? null
          : lockedEnquiryById.get(document.enquiryId)?.customerName ?? null,
      }));
      if (lockedFingerprintRecords.some(({ document, enquiryOwnerUserId }) =>
        !documentBelongsToOwner(document, userId!, enquiryOwnerUserId))) {
        return { error: "documents_changed" as const };
      }
      if (documentFingerprint(
        lockedFingerprintRecords,
        { id: lockedCompany.id, name: lockedCompany.name, logoAssetId: lockedAsset.id },
      ) !== lockedPreview.documentFingerprintSha256) {
        return { error: "documents_changed" as const };
      }

      const existingRestorations = await tx
        .select()
        .from(documentLogoRestorationsTable)
        .where(and(
          inArray(documentLogoRestorationsTable.quoteId, lockedPreview.documentIds),
          eq(documentLogoRestorationsTable.ownerUserId, userId!),
          eq(documentLogoRestorationsTable.companyId, lockedCompany.id),
        ))
        .orderBy(
          desc(documentLogoRestorationsTable.createdAt),
          desc(documentLogoRestorationsTable.id),
        );
      const latestByDocument = new Map<number, number>();
      for (const restoration of existingRestorations) {
        if (!latestByDocument.has(restoration.quoteId)) {
          latestByDocument.set(restoration.quoteId, restoration.logoAssetId);
        }
      }

      const restorationValues = lockedDocuments
        .filter((document) => latestByDocument.get(document.id) !== lockedAsset.id)
        .map((document) => ({
          quoteId: document.id,
          ownerUserId: userId!,
          companyId: lockedCompany.id,
          logoAssetId: lockedAsset.id,
          actorUserId: userId!,
          previousBrandingSnapshotSha256: createHash("sha256")
            .update(document.brandingSnapshot ?? "")
            .digest("hex"),
          documentStatusAtRestore: document.status,
          proposalStatusAtRestore: document.proposalStatus,
          acceptedAtAtRestore: document.acceptedAt,
        }));
      if (restorationValues.length > 0) {
        await tx.insert(documentLogoRestorationsTable).values(restorationValues);
      }
      const restoredCount = restorationValues.length;
      await tx
        .update(documentLogoRestorationPreviewsTable)
        .set({ usedAt: new Date() })
        .where(eq(documentLogoRestorationPreviewsTable.id, lockedPreview.id));
      return {
        previewId: lockedPreview.id,
        restoredCount,
        unchangedCount: lockedDocuments.length - restoredCount,
        documentIds: lockedDocuments.map((document) => document.id),
      };
    });
    if ("error" in result) {
      const message = result.error === "logo_changed"
        ? "The saved company logo changed. Review the documents again."
        : "The selected documents changed or this preview was already used. Review the documents again.";
      res.status(409).json({ error: message });
      return;
    }
    res.json(RestoreDocumentLogoBatchResponse.parse(result));
  },
);

router.post(
  "/documents/:id/logo-restoration",
  requireAuth,
  async (req, res): Promise<void> => {
    const { userId } = getAuth(req);
    const params = RestoreDocumentLogoParams.safeParse(req.params);
    const body = RestoreDocumentLogoBody.safeParse(req.body);
    if (!params.success || !body.success || body.data.confirmed !== true) {
      res.status(400).json({ error: "Confirm the logo restoration and provide a valid document ID." });
      return;
    }

    const [document] = await db
      .select()
      .from(quotesTable)
      .where(eq(quotesTable.id, params.data.id))
      .limit(1);
    if (!document || !["quote", "invoice"].includes(document.documentType)) {
      res.status(404).json({ error: "Document not found" });
      return;
    }

    let enquiryOwnerUserId: string | null = null;
    if (document.enquiryId != null && document.documentType !== "invoice") {
      const [enquiry] = await db
        .select({ id: enquiriesTable.id, ownerUserId: enquiriesTable.ownerUserId })
        .from(enquiriesTable)
        .where(and(
          eq(enquiriesTable.id, document.enquiryId),
          eq(enquiriesTable.ownerUserId, userId!),
        ))
        .limit(1);
      if (!enquiry) {
        res.status(404).json({ error: "Document not found" });
        return;
      }
      enquiryOwnerUserId = enquiry.ownerUserId;
    }
    if (!documentBelongsToOwner(document, userId!, enquiryOwnerUserId)) {
      res.status(404).json({ error: "Document not found" });
      return;
    }

    const [company] = await db
      .select()
      .from(companiesTable)
      .where(eq(companiesTable.ownerUserId, userId!))
      .limit(1);
    if (!company) {
      res.status(409).json({ error: "Set up your company profile before restoring its logo." });
      return;
    }

    const asset = await findOwnedCompanyLogoAsset(userId!, company.id, company.logoUrl);
    if (!asset || !companyLogoAssetMatchesTenant(asset, userId!, company.id)) {
      res.status(409).json({ error: "Upload and save a verified company logo before restoring it." });
      return;
    }
    try {
      await verifyCompanyLogoAssetStorage(asset);
    } catch {
      res.status(409).json({ error: "The saved company logo could not be verified in storage. Upload it again." });
      return;
    }

    const result = await db.transaction(async (tx) => {
      const [lockedDocument] = await tx
        .select()
        .from(quotesTable)
        .where(eq(quotesTable.id, document.id))
        .for("update")
        .limit(1);
      if (!lockedDocument || lockedDocument.documentType !== document.documentType) {
        return null;
      }

      let currentEnquiryOwner: string | null = null;
      if (
        lockedDocument.documentType !== "invoice"
        && lockedDocument.enquiryId != null
      ) {
        const [currentEnquiry] = await tx
          .select({ ownerUserId: enquiriesTable.ownerUserId })
          .from(enquiriesTable)
          .where(and(
            eq(enquiriesTable.id, lockedDocument.enquiryId),
            eq(enquiriesTable.ownerUserId, userId!),
          ))
          .limit(1);
        currentEnquiryOwner = currentEnquiry?.ownerUserId ?? null;
      }
      if (!documentBelongsToOwner(lockedDocument, userId!, currentEnquiryOwner)) {
        return null;
      }

      const [latest] = await tx
        .select()
        .from(documentLogoRestorationsTable)
        .where(and(
          eq(documentLogoRestorationsTable.quoteId, document.id),
          eq(documentLogoRestorationsTable.ownerUserId, userId!),
          eq(documentLogoRestorationsTable.companyId, company.id),
        ))
        .orderBy(
          desc(documentLogoRestorationsTable.createdAt),
          desc(documentLogoRestorationsTable.id),
        )
        .limit(1);
      if (latest?.logoAssetId === asset.id) {
        return { restoration: latest, document: lockedDocument, reused: true };
      }

      const [restoration] = await tx
        .insert(documentLogoRestorationsTable)
        .values({
          quoteId: lockedDocument.id,
          ownerUserId: userId!,
          companyId: company.id,
          logoAssetId: asset.id,
          actorUserId: userId!,
          previousBrandingSnapshotSha256: createHash("sha256")
            .update(lockedDocument.brandingSnapshot ?? "")
            .digest("hex"),
          documentStatusAtRestore: lockedDocument.status,
          proposalStatusAtRestore: lockedDocument.proposalStatus,
          acceptedAtAtRestore: lockedDocument.acceptedAt,
        })
        .returning();
      return { restoration, document: lockedDocument, reused: false };
    });
    if (!result) {
      res.status(404).json({ error: "Document not found" });
      return;
    }

    // The quote/invoice row is intentionally not updated. Its number, dates,
    // totals, VAT, terms, acceptance and historical branding snapshot remain
    // byte-for-byte unchanged.
    res.json(RestoreDocumentLogoResponse.parse({
      id: result.restoration.id,
      documentId: result.document.id,
      logoUrl: companyLogoServingUrl(asset.publicId),
      restoredAt: result.restoration.createdAt,
      reused: result.reused,
    }));
  },
);

export default router;
