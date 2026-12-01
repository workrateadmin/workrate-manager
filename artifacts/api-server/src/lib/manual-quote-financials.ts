export type ManualQuoteLineItemInput = {
  description: string;
  quantity: number;
  unit?: string | null;
  unitPrice: number;
};

export type ManualQuoteLineItem = ManualQuoteLineItemInput & {
  unit?: string | null;
  lineTotal: number;
};

export type ManualQuoteDeposit = {
  depositAmount: number;
  remainingBalance: number;
};

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function normalizeManualQuoteLineItems(
  items: ManualQuoteLineItemInput[],
): ManualQuoteLineItem[] {
  if (!items.length) throw new Error("Add at least one quote line item.");
  return items.map((item) => {
    const description = item.description.trim();
    if (!description) throw new Error("Each quote line item needs a description.");
    if (!Number.isFinite(item.quantity) || item.quantity <= 0) {
      throw new Error("Line item quantities must be greater than zero.");
    }
    if (!Number.isFinite(item.unitPrice) || item.unitPrice < 0) {
      throw new Error("Line item prices must be zero or greater.");
    }
    return {
      description,
      quantity: item.quantity,
      unit: item.unit?.trim() || null,
      unitPrice: roundMoney(item.unitPrice),
      lineTotal: roundMoney(item.quantity * item.unitPrice),
    };
  });
}

export function calculateManualQuoteTotals(
  items: ManualQuoteLineItem[],
  vatRate: number,
): { subtotal: number; vatAmount: number; totalWithVat: number } {
  if (!Number.isFinite(vatRate) || vatRate < 0 || vatRate > 100) {
    throw new Error("VAT rate must be between 0 and 100.");
  }
  const subtotal = roundMoney(
    items.reduce((total, item) => total + item.lineTotal, 0),
  );
  const vatAmount = roundMoney(subtotal * (vatRate / 100));
  return {
    subtotal,
    vatAmount,
    totalWithVat: roundMoney(subtotal + vatAmount),
  };
}

export function calculateManualQuoteDeposit(
  total: number,
  depositType: string,
  depositPercent: number | null,
  depositFixed: number | null,
): ManualQuoteDeposit {
  if (!Number.isFinite(total) || total < 0) {
    throw new Error("Quote total must be zero or greater.");
  }
  if (depositType === "none") {
    return { depositAmount: 0, remainingBalance: roundMoney(total) };
  }
  if (depositType === "fixed") {
    if (
      depositFixed == null ||
      !Number.isFinite(depositFixed) ||
      depositFixed < 0
    ) {
      throw new Error("Enter a valid fixed deposit amount.");
    }
    const depositAmount = roundMoney(Math.min(depositFixed, total));
    return {
      depositAmount,
      remainingBalance: roundMoney(total - depositAmount),
    };
  }
  if (depositType === "percentage") {
    if (
      depositPercent == null ||
      !Number.isFinite(depositPercent) ||
      depositPercent < 0 ||
      depositPercent > 100
    ) {
      throw new Error("Deposit percentage must be between 0 and 100.");
    }
    const depositAmount = roundMoney(total * (depositPercent / 100));
    return {
      depositAmount,
      remainingBalance: roundMoney(total - depositAmount),
    };
  }
  throw new Error("Deposit type must be none, percentage, or fixed.");
}

export function quotePipelineStatus(
  enquiryStatus: string | null | undefined,
  quoteStatus: string,
  proposalStatus: string,
): "reviewing" | "survey_required" | "quote_sent" | "won" | "lost" {
  if (
    enquiryStatus === "reviewing" ||
    enquiryStatus === "survey_required" ||
    enquiryStatus === "quote_sent" ||
    enquiryStatus === "won" ||
    enquiryStatus === "lost"
  ) {
    return enquiryStatus;
  }
  if (
    proposalStatus === "accepted" ||
    proposalStatus === "deposit_paid" ||
    quoteStatus === "accepted"
  ) {
    return "won";
  }
  if (proposalStatus === "declined") return "lost";
  if (proposalStatus !== "draft" || quoteStatus === "sent") return "quote_sent";
  return "reviewing";
}
