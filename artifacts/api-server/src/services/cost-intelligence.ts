import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import {
  db, enquiriesTable, jobsTable, jobLabourEntriesTable,
  jobMaterialUsagesTable, jobOtherDirectCostsTable,
} from "@workspace/db";

type IntelligenceDb = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

const jobScope = (ownerUserId: string) => or(
  eq(jobsTable.ownerUserId, ownerUserId),
  and(isNull(jobsTable.ownerUserId), eq(enquiriesTable.ownerUserId, ownerUserId)),
);
const asNumber = (value: unknown) => {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};
const average = (values: Array<number | null>) => {
  const present = values.filter((value): value is number => value != null);
  return present.length ? Math.round(present.reduce((sum, value) => sum + value, 0) / present.length * 100) / 100 : null;
};

async function evidenceForJobs(conn: IntelligenceDb, ownerUserId: string, jobIds: number[]) {
  if (!jobIds.length) return { labour: [], materials: [], direct: [] };
  const [labour, materials, direct] = await Promise.all([
    conn.select().from(jobLabourEntriesTable).where(and(
      eq(jobLabourEntriesTable.ownerUserId, ownerUserId),
      inArray(jobLabourEntriesTable.jobId, jobIds),
      eq(jobLabourEntriesTable.confirmationState, "confirmed"),
    )),
    conn.select().from(jobMaterialUsagesTable).where(and(
      eq(jobMaterialUsagesTable.ownerUserId, ownerUserId),
      inArray(jobMaterialUsagesTable.jobId, jobIds),
      eq(jobMaterialUsagesTable.confirmationState, "confirmed"),
    )),
    conn.select().from(jobOtherDirectCostsTable).where(and(
      eq(jobOtherDirectCostsTable.ownerUserId, ownerUserId),
      inArray(jobOtherDirectCostsTable.jobId, jobIds),
      eq(jobOtherDirectCostsTable.confirmationState, "confirmed"),
    )),
  ]);
  const ids = new Set(jobIds);
  return {
    labour: labour.filter(row => ids.has(row.jobId)),
    materials: materials.filter(row => ids.has(row.jobId)),
    direct: direct.filter(row => ids.has(row.jobId)),
  };
}

function summarizeJob(job: typeof jobsTable.$inferSelect, evidence: Awaited<ReturnType<typeof evidenceForJobs>>) {
  const labour = evidence.labour.filter(row => row.jobId === job.id);
  const materials = evidence.materials.filter(row => row.jobId === job.id);
  const direct = evidence.direct.filter(row => row.jobId === job.id);
  const total = (rows: Array<{ actualCost: string | null }>) =>
    rows.reduce((sum, row) => sum + (asNumber(row.actualCost) ?? 0), 0);
  const labourCost = total(labour);
  const materialCost = total(materials);
  const directCost = total(direct);
  const labourActual = labour.length ? labourCost : asNumber(job.actualLabourCost);
  const materialsActual = materials.length ? materialCost : asNumber(job.actualMaterialsCost);
  const hasCompleteCostEvidence = labour.every(row => row.actualCost != null)
    && materials.every(row => row.actualCost != null)
    && direct.every(row => row.actualCost != null);
  const actualCost = hasCompleteCostEvidence
    && (labourActual != null || materialsActual != null || direct.length > 0)
    ? (labourActual ?? 0) + (materialsActual ?? 0) + directCost : null;
  const price = asNumber(job.finalAmountCharged) ?? asNumber(job.totalWithVat);
  return {
    id: job.id,
    customerName: job.customerName,
    projectType: job.projectType,
    completedAt: job.completedAt,
    href: `/jobs/${job.id}`,
    sellingPrice: price,
    sellingPriceSource: job.finalAmountCharged != null ? "final charged" : price != null ? "quoted fallback" : "none",
    labourHours: average(labour.map(row => asNumber(row.actualHours))),
    labourCost: labourActual,
    materialsCost: materialsActual,
    actualCost: actualCost == null ? null : Math.round(actualCost * 100) / 100,
    grossProfit: price == null || actualCost == null ? null : Math.round((price - actualCost) * 100) / 100,
    grossMarginPercent: price == null || price === 0 || actualCost == null
      ? null : Math.round(((price - actualCost) / price) * 1000) / 10,
  };
}

export async function getJobProfitability(conn: IntelligenceDb, ownerUserId: string, jobId: number) {
  const [row] = await conn.select({ job: jobsTable }).from(jobsTable)
    .leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId))
    .where(and(eq(jobsTable.id, jobId), jobScope(ownerUserId))).limit(1);
  if (!row) return null;
  const evidence = await evidenceForJobs(conn, ownerUserId, [jobId]);
  const summary = summarizeJob(row.job, evidence);
  return {
    recordedFacts: {
      jobId, customerName: row.job.customerName, projectType: row.job.projectType,
      quoteTotal: asNumber(row.job.totalWithVat),
      finalAmountCharged: asNumber(row.job.finalAmountCharged),
      labourCost: summary.labourCost, materialsCost: summary.materialsCost,
    },
    calculated: {
      actualCost: summary.actualCost, grossProfit: summary.grossProfit,
      grossMarginPercent: summary.grossMarginPercent, sellingPriceSource: summary.sellingPriceSource,
    },
    href: summary.href,
  };
}

export async function findComparableJobs(
  conn: IntelligenceDb,
  ownerUserId: string,
  query: { projectType?: string; description?: string },
) {
  const candidates = await conn.select({ job: jobsTable }).from(jobsTable)
    .leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId))
    .where(jobScope(ownerUserId))
    .orderBy(desc(jobsTable.completedAt), desc(jobsTable.updatedAt))
    .limit(200);
  const completed = candidates.map(row => row.job).filter(job =>
    job.status.toLowerCase() === "completed" || job.completedAt != null || job.finalAmountCharged != null,
  );
  const queryText = `${query.projectType ?? ""} ${query.description ?? ""}`.trim();
  const matching = queryText
    ? completed.filter(job => queryText.toLowerCase().split(/\s+/).filter(Boolean).some(token =>
      `${job.projectType ?? ""} ${job.projectDescription ?? ""} ${job.notes ?? ""}`.toLowerCase().includes(token)))
    : completed;
  const jobs = matching.slice(0, 20);
  const evidence = await evidenceForJobs(conn, ownerUserId, jobs.map(job => job.id));
  const summaries = jobs.map(job => summarizeJob(job, evidence));
  const avgPrice = average(summaries.map(item => item.sellingPrice));
  return {
    query: { projectType: query.projectType ?? null, description: query.description ?? null },
    recordedFacts: { comparableCount: jobs.length, jobs: summaries },
    calculated: {
      averageSellingPrice: avgPrice,
      averageMaterials: average(summaries.map(item => item.materialsCost)),
      averageLabourHours: average(summaries.map(item => item.labourHours)),
      averageGrossProfit: average(summaries.map(item => item.grossProfit)),
      averageGrossMarginPercent: average(summaries.map(item => item.grossMarginPercent)),
    },
    recommendation: avgPrice == null ? null : {
      decisionSupportOnly: true,
      suggestedStartingRange: {
        low: Math.round(avgPrice * 0.9 / 10) * 10,
        high: Math.round(avgPrice * 1.1 / 10) * 10,
      },
    },
    fallbackMessage: jobs.length === 0 ? "No completed comparable jobs with this description were found." : null,
  };
}

export async function getBusinessInsights(conn: IntelligenceDb, ownerUserId: string, projectType?: string) {
  return findComparableJobs(conn, ownerUserId, { projectType });
}

export async function getSupplierPriceHistory(conn: IntelligenceDb, ownerUserId: string, query: string) {
  const jobs = await conn.select({ id: jobsTable.id }).from(jobsTable)
    .leftJoin(enquiriesTable, eq(enquiriesTable.id, jobsTable.enquiryId)).where(jobScope(ownerUserId));
  const jobIds = new Set(jobs.map(row => row.id));
  if (!jobIds.size) return { query, count: 0, observations: [], disclaimer: "Historic recorded costs only; not live supplier prices." };
  const rows = await conn.select().from(jobMaterialUsagesTable).where(and(
    eq(jobMaterialUsagesTable.ownerUserId, ownerUserId),
    eq(jobMaterialUsagesTable.confirmationState, "confirmed"),
  )).orderBy(desc(jobMaterialUsagesTable.createdAt)).limit(250);
  const observations = rows.filter(row => jobIds.has(row.jobId)
    && `${row.name} ${row.supplierName ?? ""}`.toLowerCase().includes(query.toLowerCase()))
    .slice(0, 20)
    .map(row => ({
      item: row.name, supplier: row.supplierName, unit: row.unit,
      unitPrice: asNumber(row.actualUnitCost), totalCost: asNumber(row.actualCost),
      recordedAt: row.createdAt.toISOString(), href: `/jobs/${row.jobId}?tab=costs`,
    }));
  return {
    query, count: observations.length, observations,
    disclaimer: "Historic recorded costs only; not live supplier prices.",
  };
}
