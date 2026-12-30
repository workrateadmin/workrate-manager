export * from "./manual-quote-postgres-context";
export const plannedTurns: Array<{
  reply: string;
  tool: string | null;
  input?: Record<string, unknown> | ((state: any) => Record<string, unknown>);
  title?: string;
  throwError?: boolean;
  waitFor?: Promise<void>;
  onStart?: () => void;
}> = [];
export const observedContexts: unknown[] = [];
export const calls = { plan: 0, synthesize: 0, audio: 0 };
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
export async function planTurn(_state: unknown, _text: string, context: unknown, record: unknown, trace?: unknown[], options?: unknown) {
  calls.plan++;
  observedContexts.push({ context, record, trace, options });
  const next = plannedTurns.shift();
  next?.onStart?.();
  if (next?.waitFor) await next.waitFor;
  if (next?.throwError) throw new Error("Synthetic provider failure");
  if (!next) {
    if (Array.isArray(trace) && trace.length > 0) return undefined as never;
    return { reply: "Which record would you like to use?", tool: null };
  }
  // A function input lets a test use only what the server actually hands the model.
  return { ...next, input: typeof next.input === "function" ? next.input(structuredClone(_state)) : next.input };
}
export async function synthesizeTurn(_state: unknown, _text: string, context: unknown, record: unknown, trace?: unknown[]) {
  calls.synthesize++;
  observedContexts.push({ context, record, trace, kind: "synthesize" });
  const next = plannedTurns.shift();
  if (next?.throwError) throw new Error("Synthetic synthesis failure");
  return next?.reply ?? "";
}
export async function transcribeChunk() { calls.audio++; return transcribedText; }
