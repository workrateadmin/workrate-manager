import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { pool as applicationPool } from "@workspace/db";
import * as schema from "../../../lib/db/src/schema";

export * from "../../../lib/db/src/schema";
export let db: NodePgDatabase<typeof schema>;
export const providerCalls: unknown[] = [];
export const pdfCalls: Record<string, unknown>[] = [];

export function configureTestDatabase(pool: typeof applicationPool) {
  db = drizzle(pool, { schema });
}
