import { and, eq, isNull, or } from "drizzle-orm";
import { enquiriesTable, jobsTable, quotesTable } from "@workspace/db";

export const owner = (userId: string) => eq(enquiriesTable.ownerUserId, userId);

export const quoteScope = (userId: string) => or(
  eq(quotesTable.ownerUserId, userId),
  and(isNull(quotesTable.ownerUserId), eq(enquiriesTable.ownerUserId, userId)),
);

export const jobScope = (userId: string) => or(
  eq(jobsTable.ownerUserId, userId),
  and(isNull(jobsTable.ownerUserId), eq(enquiriesTable.ownerUserId, userId)),
);
