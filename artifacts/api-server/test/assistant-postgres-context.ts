export * from "./manual-quote-postgres-context";
export const plannedTurns: Array<{ reply: string; tool: string | null; input?: Record<string, unknown>; title?: string }> = [];
export const observedContexts: unknown[] = [];
export const calls = { plan: 0, audio: 0 };
export let transcribedText = "Change width to 2460 mm";
export let generatedQuoteData = {
  projectDescription: "Enquiry generated synthetic work",
  materialsAllowance: 500,
  labourAllowance: 300,
  notes: "Synthetic generated notes",
  assumptions: "",
};
export function setTranscribedText(text: string) { transcribedText = text; }
export function setGeneratedQuoteData(value: typeof generatedQuoteData) { generatedQuoteData = value; }
export async function planTurn(_state: unknown, _text: string, context: unknown, record: unknown) {
  calls.plan++;
  observedContexts.push({ context, record });
  return plannedTurns.shift() ?? { reply: "Which record would you like to use?", tool: null };
}
export async function transcribeChunk() { calls.audio++; return transcribedText; }
