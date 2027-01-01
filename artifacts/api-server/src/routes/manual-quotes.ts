import { Router, type IRouter } from "express";
import { getAuth } from "@clerk/express";
import {
  and,
  desc,
  eq,
  isNull,
  or,
} from "drizzle-orm";
import {
  db,
  companiesTable,
  enquiriesTable,
  jobsTable,
  quotesTable,
} from "@workspace/db";
import {
  AttachQuoteToJobBody,
  AttachQuoteToJobParams,
  AttachQuoteToJobResponse,
  ApproveAndSendManualProposalParams,
  ApproveAndSendManualProposalResponse,
  ConvertManualQuoteToJobParams,
  ConvertManualQuoteToJobResponse,
  CreateManualQuoteBody,
  CreateManualQuoteResponse,
  GetManualQuoteParams,
  GetManualQuoteResponse,
  ListQuotesResponse,
  MarkManualQuoteDepositPaidBody,
  MarkManualQuoteDepositPaidParams,
  MarkManualQuoteDepositPaidResponse,
  ResendManualProposalEmailParams,
  ResendManualProposalEmailResponse,
  UpdateManualQuoteBody,
  UpdateManualQuoteParams,
  UpdateManualQuoteResponse,
} from "@workspace/api-zod";
import { sendProposalEmail } from "../services/customer-comms";
import { attachQuoteToJob, QuoteJobLinkError } from "../lib/quote-job-link";
import { renderQuotePdf } from "../services/invoice-pdf";
import { safeDocumentBrandingSnapshot } from "../lib/company-logo-assets";
import { getWorkRatePublicUrl } from "../lib/public-url";
import { createManualQuoteDraft, manualQuoteDraftValues, mergeManualQuoteBrandingSnapshot, JobQuoteLinkError } from "../lib/manual-quote-draft";
import { companyBrandingSnapshot } from "../lib/document-branding";
import { recordQuoteDeposit, QuoteDepositError } from "../lib/quote-deposit-authority";
import {
  calculateManualQuoteDeposit,
  calculateManualQuoteTotals,
  normalizeManualQuoteLineItems,
  quotePipelineStatus,
} from "../lib/manual-quote-financials";
import { randomBytes } from "crypto";
import {
  hasBrandingSnapshot,
  hydrateManualQuote,
  readManualQuoteDetails,
  storeManualQuoteDetails,
} from "../lib/manual-quote-storage";

const router: IRouter = Router();

const requireAuth = (req: any, res: any, next: any) => {
  const auth = getAuth(req);
  if (!auth?.userId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
};

function getProposalBaseUrl(): string {
  const configuredUrl = process.env.PROPOSAL_BASE_URL?.trim();
  return configuredUrl
    ? configuredUrl.replace(/\/+$/, "")
    : getWorkRatePublicUrl();
}

function customerDetails(name: string, email: string | null, phone: string | null) {
  return [name.trim(), email, phone].filter(Boolean).join("\n");
}

function parseStoredLineItems(value: string | null | undefined) {
  if (!value) return null;
  const items: unknown = JSON.parse(value);
  if (!Array.isArray(items)) throw new Error("Quote line items are not a list.");
  return items;
}

function parseManualQuote(quote: typeof quotesTable.$inferSelect) {
  return {
    ...hydrateManualQuote(quote),
    vatRate: Number(quote.vatRate ?? 20),
    lineItems: parseStoredLineItems(quote.lineItems),
    materialsAllowance: Number(quote.materialsAllowance ?? 0),
    labourAllowance: Number(quote.labourAllowance ?? 0),
    estimatedTotal: Number(quote.estimatedTotal ?? 0),
    vatAmount: Number(quote.vatAmount ?? 0),
    totalWithVat: Number(quote.totalWithVat ?? 0),
    depositPercent: quote.depositPercent != null ? Number(quote.depositPercent) : null,
    depositFixed: quote.depositFixed != null ? Number(quote.depositFixed) : null,
    depositAmount: quote.depositAmount != null ? Number(quote.depositAmount) : null,
    remainingBalance: quote.remainingBalance != null ? Number(quote.remainingBalance) : null,
    depositPaidAmount: quote.depositPaidAmount != null ? Number(quote.depositPaidAmount) : null,
  };
}

async function findOwnedManualQuote(id: number, userId: string) {
  const [quote] = await db
    .select()
    .from(quotesTable)
    .where(
      and(
        eq(quotesTable.id, id),
        eq(quotesTable.ownerUserId, userId),
        eq(quotesTable.documentType, "quote"),
        isNull(quotesTable.enquiryId),
      ),
    )
    .limit(1);
  return quote ? hydrateManualQuote(quote) : undefined;
}

async function getCompany(userId: string) {
  const [company] = await db
    .select()
    .from(companiesTable)
    .where(eq(companiesTable.ownerUserId, userId))
    .limit(1);
  return company;
}

function companyForComms(company: Awaited<ReturnType<typeof getCompany>>) {
  return {
    documentMode: company?.documentMode ?? "workrate",
    name: company?.name ?? "Your tradesperson",
    address: company?.address ?? null,
    email: company?.email ?? null,
    phone: company?.phone ?? null,
    website: company?.website ?? null,
    logoUrl: company?.logoUrl ?? null,
    companyRegNumber: company?.companyRegNumber ?? null,
    vatNumber: company?.vatNumber ?? null,
    brandColourPrimary: company?.brandColourPrimary ?? null,
    brandColourSecondary: company?.brandColourSecondary ?? null,
    notificationsFromEmail: company?.notificationsFromEmail ?? null,
    proposalEmailEnabled: company?.proposalEmailEnabled ?? true,
    bankPaymentDetails: company?.bankPaymentDetails ?? null,
    depositPaymentInstructions: company?.depositPaymentInstructions ?? null,
    paymentTerms: company?.paymentTerms ?? null,
    termsAndConditions: company?.termsAndConditions ?? null,
    quoteFooter: company?.quoteFooter ?? null,
    invoiceFooter: company?.invoiceFooter ?? null,
  };
}

async function snapshotBranding(userId: string, termsAndConditions: string | null) {
  const company = await getCompany(userId);
  return companyBrandingSnapshot(company as Record<string, unknown> | undefined, termsAndConditions);
}

function quoteToken() {
  return randomBytes(20).toString("base64url");
}

function toAmount(value: unknown): number {
  const amount = Number(value ?? 0);
  return Number.isFinite(amount) ? amount : 0;
}

router.get("/", requireAuth, async (req, res): Promise<void> => {
  const { userId } = getAuth(req);
  const quotes = await db
    .select({ quote: quotesTable, enquiry: enquiriesTable })
    .from(quotesTable)
    .leftJoin(enquiriesTable, eq(enquiriesTable.id, quotesTable.enquiryId))
    .where(
      and(
        eq(quotesTable.documentType, "quote"),
        or(
          eq(quotesTable.ownerUserId, userId!),
          eq(enquiriesTable.ownerUserId, userId!),
        ),
      ),
    )
    .orderBy(desc(quotesTable.updatedAt));

  const result = quotes.map(({ quote: storedQuote, enquiry }) => {
    const quote = hydrateManualQuote(storedQuote);
    return ({
    id: quote.id,
    enquiryId: quote.enquiryId,
    customerName:
      (quote.enquiryId == null ? quote.customerName : null) ??
      enquiry?.customerName ??
      quote.customerDetails?.split("\n")[0] ??
      "Customer",
    customerEmail: quote.emailRecipient ?? enquiry?.customerEmail ?? null,
    customerPhone: quote.customerPhone ?? enquiry?.customerPhone ?? null,
    projectType: quote.projectType ?? enquiry?.projectType ?? null,
    location: quote.location ?? enquiry?.location ?? null,
    projectDescription: quote.projectDescription ?? enquiry?.description ?? null,
    status: quote.status,
    pipelineStatus: quotePipelineStatus(
      enquiry?.status,
      quote.status,
      quote.proposalStatus,
    ),
    totalWithVat: toAmount(quote.totalWithVat),
    proposalStatus: quote.proposalStatus,
    createdAt: quote.createdAt,
    updatedAt: quote.updatedAt,
    });
  });

  res.json(ListQuotesResponse.parse(result));
});

router.post("/", requireAuth, async (req, res): Promise<void> => {
  res.locals.quoteCreationStage = "request_validation";
  const { userId } = getAuth(req);
  const body = CreateManualQuoteBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }
  if (!body.data.customerName.trim()) {
    res.status(400).json({ error: "Customer name is required." });
    return;
  }
  if (body.data.depositType === "percentage" && body.data.depositPercent == null) {
    res.status(400).json({ error: "Enter a deposit percentage." });
    return;
  }
  if (body.data.depositType === "fixed" && body.data.depositFixed == null) {
    res.status(400).json({ error: "Enter a fixed deposit amount." });
    return;
  }

  try {
    manualQuoteDraftValues(body.data, userId!);
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "Invalid quote." });
    return;
  }

  res.locals.quoteCreationStage = "database_insert";
  let quote;
  try {
    quote = await db.transaction((tx) => createManualQuoteDraft(tx, userId!, body.data));
  } catch (error) {
    if (error instanceof JobQuoteLinkError) { res.status(409).json({ error: error.message }); return; }
    throw error;
  }
  res.locals.createdQuoteId = quote.id;
  res.locals.quoteCreationStage = "response_validation";
  res.status(201).json(CreateManualQuoteResponse.parse(parseManualQuote(quote)));
  res.locals.quoteCreationStage = "complete";
});

router.get("/:id", requireAuth, async (req, res): Promise<void> => {
  const { userId } = getAuth(req);
  const params = GetManualQuoteParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const quote = await findOwnedManualQuote(params.data.id, userId!);
  if (!quote) {
    res.status(404).json({ error: "Quote not found" });
    return;
  }
  const company = await getCompany(userId!);
  res.json(GetManualQuoteResponse.parse(parseManualQuote({
    ...quote,
    brandingSnapshot: await safeDocumentBrandingSnapshot({
      snapshot: quote.brandingSnapshot,
      quoteId: quote.id,
      ownerUserId: userId,
      companyId: company?.id,
      companyBranding: company,
    }),
  })));
});

router.patch("/:id", requireAuth, async (req, res): Promise<void> => {
  const { userId } = getAuth(req);
  const params = UpdateManualQuoteParams.safeParse(req.params);
  const body = UpdateManualQuoteBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({
      error: !params.success ? params.error.message : body.success ? "Invalid quote." : body.error.message,
    });
    return;
  }
  const existing = await findOwnedManualQuote(params.data.id, userId!);
  if (!existing) {
    res.status(404).json({ error: "Quote not found" });
    return;
  }
  const nextDepositType = body.data.depositType ?? existing.depositType ?? "none";
  const nextDepositPercent =
    body.data.depositPercent !== undefined
      ? body.data.depositPercent
      : existing.depositPercent == null
        ? null
        : Number(existing.depositPercent);
  const nextDepositFixed =
    body.data.depositFixed !== undefined
      ? body.data.depositFixed
      : existing.depositFixed == null
        ? null
        : Number(existing.depositFixed);
  if (nextDepositType === "percentage" && nextDepositPercent == null) {
    res.status(400).json({ error: "Enter a deposit percentage." });
    return;
  }
  if (nextDepositType === "fixed" && nextDepositFixed == null) {
    res.status(400).json({ error: "Enter a fixed deposit amount." });
    return;
  }

  const updates: Partial<typeof quotesTable.$inferInsert> = {};
  const customerName = body.data.customerName ?? existing.customerName ?? "Customer";
  const customerEmail =
    body.data.customerEmail !== undefined
      ? body.data.customerEmail.trim() || null
      : existing.emailRecipient;
  const customerPhone =
    body.data.customerPhone !== undefined
      ? body.data.customerPhone.trim() || null
      : existing.customerPhone;

  if (body.data.customerEmail !== undefined) updates.emailRecipient = customerEmail;
  if (
    body.data.customerName !== undefined ||
    body.data.customerEmail !== undefined ||
    body.data.customerPhone !== undefined
  ) {
    updates.customerDetails = customerDetails(customerName, customerEmail, customerPhone);
  } else if (body.data.customerDetails !== undefined) {
    updates.customerDetails = body.data.customerDetails;
  }
  if (body.data.projectDescription !== undefined) {
    updates.projectDescription = body.data.projectDescription;
  }
  if (body.data.notes !== undefined) updates.notes = body.data.notes;
  if (body.data.assumptions !== undefined) updates.assumptions = body.data.assumptions;
  const companySnapshot = hasBrandingSnapshot(existing.brandingSnapshot)
    ? null
    : await snapshotBranding(userId!, body.data.termsAndConditions ?? existing.termsAndConditions);
  updates.brandingSnapshot = mergeManualQuoteBrandingSnapshot(existing.brandingSnapshot, companySnapshot, {
    customerName,
    customerPhone,
    projectType: body.data.projectType !== undefined ? body.data.projectType.trim() || null : existing.projectType,
    location: body.data.location !== undefined ? body.data.location.trim() || null : existing.location,
    termsAndConditions: body.data.termsAndConditions !== undefined ? body.data.termsAndConditions : existing.termsAndConditions,
  });
  if (body.data.depositType !== undefined) updates.depositType = body.data.depositType;
  if (body.data.depositPercent !== undefined) {
    updates.depositPercent = String(body.data.depositPercent);
  }
  if (body.data.depositFixed !== undefined) {
    updates.depositFixed = String(body.data.depositFixed);
  }
  if (body.data.status !== undefined) updates.status = body.data.status;

  if (body.data.lineItems !== undefined || body.data.vatRate !== undefined) {
    try {
      const storedItems = (parseStoredLineItems(existing.lineItems) ?? []) as Array<{
        description: string;
        quantity: number;
        unit?: string;
        unitPrice: number;
      }>;
      const lineItems = normalizeManualQuoteLineItems(
        body.data.lineItems ?? storedItems,
      );
      const vatRate = body.data.vatRate ?? Number(existing.vatRate ?? 20);
      const totals = calculateManualQuoteTotals(lineItems, vatRate);
      updates.lineItems = JSON.stringify(lineItems);
      updates.vatRate = String(vatRate);
      updates.materialsAllowance = "0";
      updates.labourAllowance = "0";
      updates.estimatedTotal = String(totals.subtotal);
      updates.vatAmount = String(totals.vatAmount);
      updates.totalWithVat = String(totals.totalWithVat);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Invalid quote." });
      return;
    }
  }

  const [quote] = await db
    .update(quotesTable)
    .set(updates)
    .where(eq(quotesTable.id, existing.id))
    .returning();
  res.json(UpdateManualQuoteResponse.parse(parseManualQuote(quote)));
});

router.get("/:id/pdf", requireAuth, async (req, res): Promise<void> => {
  const { userId } = getAuth(req);
  const params = GetManualQuoteParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const quote = await findOwnedManualQuote(params.data.id, userId!);
  if (!quote) {
    res.status(404).json({ error: "Quote not found" });
    return;
  }
  const company = await getCompany(userId!);
  const pdf = await renderQuotePdf({
    documentId: quote.id,
    ownerUserId: userId!,
    companyId: company?.id,
    quoteRef: `QUOTE-${quote.id}`,
    quoteDate: quote.updatedAt.toISOString(),
    customerDetails: quote.customerDetails,
    projectDescription: quote.projectDescription,
    lineItems: quote.lineItems,
    materialsAllowance: quote.materialsAllowance,
    labourAllowance: quote.labourAllowance,
    estimatedTotal: quote.estimatedTotal,
    vatRate: quote.vatRate,
    vatAmount: quote.vatAmount,
    totalWithVat: quote.totalWithVat,
    notes: quote.notes,
    assumptions: quote.assumptions,
    termsAndConditions: quote.termsAndConditions,
    status: quote.status,
    proposalStatus: quote.proposalStatus,
    // Keep the persisted quote snapshot intact; the shared PDF branding
    // resolver handles metadata-only legacy snapshots with company fallback.
    brandingSnapshot: quote.brandingSnapshot,
    depositType: quote.depositType,
    depositPercent: quote.depositPercent,
    depositAmount: quote.depositAmount,
    remainingBalance: quote.remainingBalance,
    depositPaidAmount: quote.depositPaidAmount,
    company: companyForComms(company),
  });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="Quote-${quote.id}.pdf"`,
  );
  res.send(pdf);
});

router.post("/:id/approve-and-send", requireAuth, async (req, res): Promise<void> => {
  const { userId } = getAuth(req);
  const params = ApproveAndSendManualProposalParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const quote = await findOwnedManualQuote(params.data.id, userId!);
  if (!quote) {
    res.status(404).json({ error: "Quote not found" });
    return;
  }
  if (quote.proposalStatus !== "draft" || quote.proposalToken) {
    res.status(409).json({ error: "This quote has already been issued. Resend its proposal instead." });
    return;
  }

  let deposit;
  try {
    deposit = calculateManualQuoteDeposit(
      toAmount(quote.totalWithVat),
      quote.depositType ?? "none",
      quote.depositPercent != null ? Number(quote.depositPercent) : null,
      quote.depositFixed != null ? Number(quote.depositFixed) : null,
    );
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : "Invalid deposit." });
    return;
  }
  const token = quoteToken();
  const brandingSnapshot = storeManualQuoteDetails(
    await snapshotBranding(userId!, quote.termsAndConditions),
    readManualQuoteDetails(quote),
  );
  await db
    .update(quotesTable)
    .set({
      status: "sent",
      proposalStatus: "sent",
      proposalToken: token,
      depositAmount: String(deposit.depositAmount),
      remainingBalance: String(deposit.remainingBalance),
      brandingSnapshot,
    })
    .where(eq(quotesTable.id, quote.id));

  const company = await getCompany(userId!);
  await sendProposalEmail(
    quote.id,
    {
      customerEmail: quote.emailRecipient,
      customerName: quote.customerName,
      projectType: quote.projectType ?? quote.projectDescription,
      totalWithVat: toAmount(quote.totalWithVat),
      depositAmount: deposit.depositAmount,
      proposalToken: token,
      proposalBaseUrl: getProposalBaseUrl(),
    },
    companyForComms(company),
  );
  const [updated] = await db.select().from(quotesTable).where(eq(quotesTable.id, quote.id));
  res.json(ApproveAndSendManualProposalResponse.parse(parseManualQuote(updated)));
});

router.post("/:id/resend-proposal-email", requireAuth, async (req, res): Promise<void> => {
  const { userId } = getAuth(req);
  const params = ResendManualProposalEmailParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const quote = await findOwnedManualQuote(params.data.id, userId!);
  if (!quote) {
    res.status(404).json({ error: "Quote not found" });
    return;
  }
  if (!quote.proposalToken) {
    res.status(400).json({ error: "Issue the quote before resending its proposal." });
    return;
  }
  const company = await getCompany(userId!);
  const proposalUrl = `${getProposalBaseUrl()}/proposal/${quote.proposalToken}`;
  await sendProposalEmail(
    quote.id,
    {
      customerEmail: quote.emailRecipient,
      customerName: quote.customerName,
      projectType: quote.projectType ?? quote.projectDescription,
      totalWithVat: toAmount(quote.totalWithVat),
      depositAmount: toAmount(quote.depositAmount),
      proposalToken: quote.proposalToken,
      proposalBaseUrl: getProposalBaseUrl(),
    },
    companyForComms(company),
  );
  const [updated] = await db.select().from(quotesTable).where(eq(quotesTable.id, quote.id));
  res.json(ResendManualProposalEmailResponse.parse(parseManualQuote(updated)));
});

router.post("/:id/mark-deposit-paid", requireAuth, async (req, res): Promise<void> => {
  const { userId } = getAuth(req);
  const params = MarkManualQuoteDepositPaidParams.safeParse(req.params);
  const body = MarkManualQuoteDepositPaidBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({
      error: !params.success ? params.error.message : body.success ? "Invalid deposit." : body.error.message,
    });
    return;
  }
  const quote = await findOwnedManualQuote(params.data.id, userId!);
  if (!quote) {
    res.status(404).json({ error: "Quote not found" });
    return;
  }
  try {
    const updated = await recordQuoteDeposit(quote.id, userId!, body.data.amount);
    res.json(MarkManualQuoteDepositPaidResponse.parse(parseManualQuote(updated)));
  } catch (error) {
    if (!(error instanceof QuoteDepositError)) throw error;
    res.status(error.status).json({ error: error.message, invoiceId: error.invoiceId });
  }
});

router.post("/:id/job", requireAuth, async (req, res): Promise<void> => {
  const params = AttachQuoteToJobParams.safeParse(req.params);
  const body = AttachQuoteToJobBody.safeParse(req.body);
  if (!params.success || !body.success ||
      (body.data.jobId != null && !Number.isSafeInteger(body.data.jobId))) {
    res.status(400).json({ error: "Select a valid quote and Job." }); return;
  }
  try {
    const job = await attachQuoteToJob(params.data.id, getAuth(req).userId!, body.data.jobId);
    res.json(AttachQuoteToJobResponse.parse(job));
  } catch (error) {
    if (!(error instanceof QuoteJobLinkError)) throw error;
    res.status(error.status).json({ error: error.message });
  }
});

router.post("/:id/convert-to-job", requireAuth, async (req, res): Promise<void> => {
  const { userId } = getAuth(req);
  const params = ConvertManualQuoteToJobParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const result = await db.transaction(async (tx) => {
    const [storedQuote] = await tx
      .select()
      .from(quotesTable)
      .where(
        and(
          eq(quotesTable.id, params.data.id),
          eq(quotesTable.ownerUserId, userId!),
          eq(quotesTable.documentType, "quote"),
          isNull(quotesTable.enquiryId),
        ),
      )
      .for("update")
      .limit(1);
    if (!storedQuote) return { error: "not_found" as const };
    const quote = hydrateManualQuote(storedQuote);
    if (quote.status !== "accepted" && quote.proposalStatus !== "accepted" && quote.proposalStatus !== "deposit_paid") {
      return { error: "not_accepted" as const };
    }
    const [existingJob] = await tx
      .select()
      .from(jobsTable)
      .where(eq(jobsTable.quoteId, quote.id))
      .limit(1);
    if (existingJob) {
      await tx
        .update(quotesTable)
        .set({ jobId: existingJob.id })
        .where(eq(quotesTable.id, quote.id));
      return { job: existingJob };
    }

    const [job] = await tx
      .insert(jobsTable)
      .values({
        enquiryId: null,
        ownerUserId: userId!,
        quoteId: quote.id,
        customerName:
          quote.customerName ??
          quote.customerDetails?.split("\n")[0] ??
          "Customer",
        customerEmail: quote.emailRecipient,
        customerPhone: quote.customerPhone,
        location: quote.location,
        projectType: quote.projectType,
        projectDescription: quote.projectDescription,
        materialsAllowance: quote.materialsAllowance ?? "0",
        labourAllowance: quote.labourAllowance ?? "0",
        totalWithVat: quote.totalWithVat ?? "0",
        status: "Survey Required",
        notes: quote.notes,
      })
      .returning();
    await tx
      .update(quotesTable)
      .set({ jobId: job.id })
      .where(eq(quotesTable.id, quote.id));
    return { job };
  });

  if ("error" in result) {
    res
      .status(result.error === "not_found" ? 404 : 409)
      .json({
        error:
          result.error === "not_found"
            ? "Quote not found"
            : "The quote must be accepted before it can become a job.",
      });
    return;
  }
  res.json(ConvertManualQuoteToJobResponse.parse(result.job));
});

export default router;
