export * from "./manual-quote-postgres-context";
export const plannedTurns: Array<{ reply: string; tool: string | null; input?: Record<string, unknown>; title?: string }> = [];
export const observedContexts: unknown[] = [];
export const calls = { plan: 0, audio: 0 };
export async function planTurn(_state: unknown, _text: string, context: unknown, record: unknown, saveMode?: string) {
  calls.plan++;
  observedContexts.push({ context, record, saveMode });
  return plannedTurns.shift() ?? { reply: "Which record would you like to use?", tool: null };
}
export async function transcribeChunk() { calls.audio++; return "Change width to 2460 mm"; }
