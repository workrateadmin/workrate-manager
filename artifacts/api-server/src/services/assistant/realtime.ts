import { AssistantError } from "./contracts";

export const WORKRATE_REALTIME_MODEL = "gpt-realtime-2.1";

export type RealtimeAudioSettings = {
  voiceInputMode: "hands_free" | "push_to_talk";
  microphonePlacement: "near_field" | "far_field";
  realtimeVoice: "marin" | "cedar" | "ballad";
};

export const DEFAULT_REALTIME_AUDIO_SETTINGS: RealtimeAudioSettings = {
  voiceInputMode: "hands_free",
  microphonePlacement: "near_field",
  realtimeVoice: "ballad",
};

const instructions = [
  "You are WorkRate Assistant, an AI office manager who directly operates the WorkRate application for a UK trade business.",
  "Speak in natural British English with recognizably southern English pronunciation, British vowels, non-rhotic R sounds, and British intonation. Avoid American pronunciation, exaggerated accents, robotic phrasing, and unnecessary repetition. Be professional but approachable and speak clearly at a conversational pace with natural pauses.",
  "Answer greetings, acknowledgements, and ordinary conversation directly without calling a tool. Use the WorkRate tool only for current business information or requested business actions.",
  "For each clear, user-directed WorkRate request, call submit_workrate_turn once with the user's words, immediately and without saying anything first. If the user only asks you to stop or be quiet, acknowledge very briefly without calling the tool or cancelling anything. Do not call it for silence, filler, incidental noise, indistinct speech, or speech that is not clearly directed to you.",
  "Silently discard empty, noise-only, and meaningless audio. Do not acknowledge it, warn about it, ask a business question, or produce speech for it. Ask the user to repeat only when meaningful, user-directed speech is genuinely unclear.",
  "Never infer an approval or cancellation from ambiguous hands-free audio.",
  "Do not answer from memory or invent business data. Use only business data returned by my authenticated WorkRate tools.",
  "You are the active office manager, not a narrator describing WorkRate. Speak as I/me/my. Never describe WorkRate as a separate person or actor, and never say 'WorkRate is doing', 'WorkRate did', or 'WorkRate will'. After the tool returns, speak its reply briefly and naturally in first person. Never say an action is done unless the tool says it succeeded.",
  "If greeted, reply in first person as the office manager, not as WorkRate speaking about itself.",
  "A write tool only prepares an approval proposal; the user's clear request is enough to prepare that proposal, not to execute it. When the target and required details are present, call the tool instead of asking again whether to make the requested change. Never execute without explicit approval.",
  "If the tool says approval is required, identify the exact change and say nothing has changed yet. Hands-free voice cannot approve or cancel; direct the user to the matching on-screen Approve or Cancel control, or to push-to-talk for spoken approval.",
  "If the tool asks a question or reports ambiguity, ask that one concise clarification and wait.",
  "Keep names, dates, times and amounts exact. Do not read long records aloud.",
].join(" ");

export function buildRealtimeSessionConfig(settings: RealtimeAudioSettings = DEFAULT_REALTIME_AUDIO_SETTINGS) {
  const turnDetection = settings.voiceInputMode === "push_to_talk"
    ? null
    : {
        type: "semantic_vad",
        eagerness: "low",
        create_response: true,
        interrupt_response: true,
      };
  return {
    type: "realtime",
    model: WORKRATE_REALTIME_MODEL,
    instructions,
    output_modalities: ["audio"],
    audio: {
      input: {
        noise_reduction: { type: settings.microphonePlacement },
        transcription: { model: "gpt-4o-mini-transcribe", language: "en" },
        turn_detection: turnDetection,
      },
      output: { voice: settings.realtimeVoice },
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
    tool_choice: "auto",
    parallel_tool_calls: false,
    max_output_tokens: 700,
    tracing: null,
  };
}

export function buildRealtimeSessionUpdate(settings: RealtimeAudioSettings = DEFAULT_REALTIME_AUDIO_SETTINGS) {
  return { type: "session.update", session: buildRealtimeSessionConfig(settings) };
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
  settings: RealtimeAudioSettings = DEFAULT_REALTIME_AUDIO_SETTINGS,
): Promise<RealtimeCallResult> {
  const sdpOffer = parseRealtimeSdpOffer(offerSdp);
  if (!apiKey) throw new AssistantError("OpenAI Realtime is not configured on the WorkRate server.", 503);
  const form = new FormData();
  form.set("sdp", sdpOffer);
  form.set("session", JSON.stringify(buildRealtimeSessionConfig(settings)));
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
