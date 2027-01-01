/**
 * Issued documents retain their invoice-compatible company snapshot.
 * Manual quote metadata alone is not a company branding snapshot.
 */
export function resolveDocumentBranding<T extends object>(
  company: T,
  snapshot?: string | null,
): T {
  if (snapshot) {
    try {
      const parsed = JSON.parse(snapshot);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)
        && Object.keys(parsed).some((key) => key !== "manualQuoteDetails")) {
        return parsed as T;
      }
    } catch {
      // Invalid or metadata-only snapshots use the existing company settings.
    }
  }
  return company;
}

/** Serialize the existing company settings into the document snapshot shape. */
export function companyBrandingSnapshot(
  company: Record<string, unknown> | null | undefined,
  termsAndConditions?: string | null,
): string | null {
  if (!company) return null;
  const rawLogoUrl = company.logoUrl;
  const logoUrl = typeof rawLogoUrl === "string"
    && /^\/api\/company-logos\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rawLogoUrl)
    ? rawLogoUrl
    : null;
  return JSON.stringify({
    documentMode: company.documentMode ?? "workrate",
    name: company.name,
    address: company.address,
    phone: company.phone,
    email: company.email,
    website: company.website,
    companyRegNumber: company.companyRegNumber,
    vatNumber: company.vatNumber,
    bankPaymentDetails: company.bankPaymentDetails,
    depositPaymentInstructions: company.depositPaymentInstructions,
    brandColourPrimary: company.brandColourPrimary,
    brandColourSecondary: company.brandColourSecondary,
    paymentTerms: company.paymentTerms,
    termsAndConditions: termsAndConditions ?? company.termsAndConditions,
    quoteFooter: company.quoteFooter,
    invoiceFooter: company.invoiceFooter,
    logoUrl,
  });
}
