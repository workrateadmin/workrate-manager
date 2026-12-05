import { Router, type IRouter } from "express";
import { getAuth } from "@clerk/express";
import { ConversionError, convertQuoteToInvoice } from "../lib/quote-invoice-conversion";

const router: IRouter = Router();
router.post("/quotes/:id/convert-to-invoice", async (req, res): Promise<void> => {
  const { userId } = getAuth(req);
  if (!userId) { res.status(401).json({ error: "Unauthorized" }); return; }
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) { res.status(400).json({ error: "Invalid quote id" }); return; }
  try {
    const invoice = await convertQuoteToInvoice(id, userId);
    res.json({
      ...invoice, materialsAllowance: Number(invoice.materialsAllowance), labourAllowance: Number(invoice.labourAllowance),
      estimatedTotal: Number(invoice.estimatedTotal), vatRate: Number(invoice.vatRate),
      vatAmount: Number(invoice.vatAmount), totalWithVat: Number(invoice.totalWithVat),
      depositPercent: invoice.depositPercent == null ? null : Number(invoice.depositPercent),
      depositFixed: invoice.depositFixed == null ? null : Number(invoice.depositFixed),
      depositAmount: invoice.depositAmount == null ? null : Number(invoice.depositAmount),
      depositPaidAmount: invoice.depositPaidAmount == null ? null : Number(invoice.depositPaidAmount),
      remainingBalance: invoice.remainingBalance == null ? null : Number(invoice.remainingBalance),
    });
  } catch (error) {
    if (error instanceof ConversionError) { res.status(error.status).json({ error: error.message }); return; }
    throw error;
  }
});
export default router;
