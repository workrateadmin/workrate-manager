import { AssistantError } from "./contracts";

export const WORKRATE_REALTIME_MODEL = "gpt-realtime-2.1";

const instructions = [
  "You are the spoken interface to WorkRate Assistant, a personal assistant for a UK sole trader.",
  "For every user utterance, call submit_workrate_turn exactly once with the user's words.",
  "Do not answer from memory or invent business data. WorkRate's existing Assistant action layer is authoritative.",
  "After the tool returns, speak its reply briefly and naturally. Never say an action is done unless the tool says it succeeded.",
  "If the tool says approval is required, explain the exact action and ask whether to proceed. A spoken yes is routed through WorkRate's existing approval flow; on-screen approve and cancel controls remain available.",
  "If the tool asks a question or reports ambiguity, ask that one concise clarification and wait.",
  "Keep names, dates, times and amounts exact. Do not read long records aloud.",
].join(" ");

export function buildRealtimeSessionConfig() {
  return {
    type: "realtime",
    model: WORKRATE_REALTIME_MODEL,
    instructions,
    output_modalities: ["audio"],
    audio: {
      input: {
        noise_reduction: { type: "near_field" },
        transcription: { model: "gpt-4o-mini-transcribe", language: "en" },
        turn_detection: {
          type: "server_vad",
          create_response: true,
          interrupt_response: true,
          prefix_padding_ms: 300,
          silence_duration_ms: 650,
          threshold: 0.5,
        },
      },
      output: { voice: "marin" },
    },
    tools: [{
      type: "function",
      name: "submit_workrate_turn",
      description: "Send the user's exact spoken or typed request to the authenticated WorkRate Assistant action layer.",
      parameters: {
        type: "object",
        properties: { text: { type: "string", minLength: 1, maxLength: 12000 } },
        required: ["text"],
        additionalProperties: false,
      },
    }],
    tool_choice: "required",
    parallel_tool_calls: false,
    max_output_tokens: 700,
    tracing: null,
  };
}

export function buildRealtimeSessionUpdate() {
  return { type: "session.update", session: buildRealtimeSessionConfig() };
}

export type RealtimeCallResult = { callId: string; answerSdp: string };
type Fetcher = typeof fetch;

export function parseRealtimeSdpOffer(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 200_000 ||
    !value.startsWith("v=0")
  ) {
    throw new AssistantError("The browser did not provide a valid SDP offer. Restart voice and try again.", 400);
  }
  return value;
}

function sanitizeProviderIdentifier(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 80) || undefined;
}

function sanitizeProviderMessage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const sanitized = value
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gi, "[REDACTED]")
    .replace(/Bearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
    .replace(/\bv=0\b[\s\S]*/i, "[SDP REDACTED]")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
  return sanitized || undefined;
}

async function readProviderDiagnostics(response: Response) {
  let providerError: Record<string, unknown> = {};
  try {
    const payload: unknown = await response.json();
    if (payload && typeof payload === "object" && "error" in payload) {
      const error = (payload as { error?: unknown }).error;
      if (error && typeof error === "object") providerError = error as Record<string, unknown>;
    }
  } catch {
    // Keep the safe status diagnostic even when the provider body is not JSON.
  }
  return {
    upstreamHttpStatus: response.status,
    openaiErrorType: sanitizeProviderIdentifier(providerError.type),
    openaiErrorCode: sanitizeProviderIdentifier(providerError.code),
    openaiErrorMessage: sanitizeProviderMessage(providerError.message),
  };
}

export async function createRealtimeCall(
  offerSdp: unknown,
  fetcher: Fetcher = fetch,
  apiKey = process.env.OPENAI_API_KEY,
): Promise<RealtimeCallResult> {
  const sdpOffer = parseRealtimeSdpOffer(offerSdp);
  if (!apiKey) throw new AssistantError("OpenAI Realtime is not configured on the WorkRate server.", 503);
  const form = new FormData();
  form.set("sdp", sdpOffer);
  form.set("session", JSON.stringify(buildRealtimeSessionConfig()));
  const response = await fetcher("https://api.openai.com/v1/realtime/calls", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/sdp",
    },
    body: form,
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new AssistantError(
      "OpenAI Realtime could not start the voice session. Try again or continue by text.",
      502,
      await readProviderDiagnostics(response),
    );
  }
  const location = response.headers.get("location");
  const callId = location?.split("/").filter(Boolean).at(-1);
  const answerSdp = await response.text();
  if (!callId || !/^[A-Za-z0-9_-]{1,200}$/.test(callId) || !answerSdp.trim()) {
    throw new AssistantError("OpenAI Realtime returned an incomplete voice-session response.", 502);
  }
  return { callId, answerSdp };
}

export async function hangupRealtimeCall(
  callId: string,
  fetcher: Fetcher = fetch,
  apiKey = process.env.OPENAI_API_KEY,
): Promise<void> {
  if (!apiKey) {
    throw new AssistantError(
      "OpenAI Realtime is not configured, so WorkRate cannot confirm that the previous voice connection ended.",
      503,
    );
  }
  const response = await fetcher(`https://api.openai.com/v1/realtime/calls/${encodeURIComponent(callId)}/hangup`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok && response.status !== 404) {
    throw new AssistantError("The voice call ended in WorkRate, but its provider connection did not confirm hang-up.", 502);
  }
}
