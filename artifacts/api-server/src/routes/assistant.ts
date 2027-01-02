import { randomUUID } from "node:crypto";
import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { getAuth } from "@clerk/express";
import multer from "multer";
import { z } from "zod/v4";
import { AssistantError, pageContextSchema } from "../services/assistant/contracts";
import {
  createSession, readSession, listSessions, processMessage, decideAction, setCapture, transcribe,
  reserveRealtimeCall, activateRealtimeCall, failRealtimeCallStart,
  markRealtimeCallEnding, finishRealtimeCall, processRealtimeTurn,
  heartbeatRealtimeCall, recoverRealtimeCall,
} from "../services/assistant/sessions";
import { getVoiceReplyPreference, setVoiceReplyPreference } from "../services/assistant/preferences";
import { buildRealtimeSessionUpdate, createRealtimeCall, DEFAULT_REALTIME_AUDIO_SETTINGS, hangupRealtimeCall, parseRealtimeSdpOffer } from "../services/assistant/realtime";

const router: IRouter = Router();
const uuid = z.string().uuid();
const sessionId = z.string().regex(/^[a-f0-9]{64}$/);
const messageSchema = z.object({ requestId: uuid, text: z.string().trim().min(1).max(12000), context: pageContextSchema }).strict();
const decisionSchema = z.object({ decision: z.enum(["approve", "cancel"]), input: z.record(z.string(), z.unknown()).optional() }).strict();
const captureSchema = z.object({ enabled: z.boolean(), quoteId: z.number().int().positive().optional() }).strict();
const voicePreferenceSchema = z.object({ voiceRepliesEnabled: z.boolean() }).strict();
const realtimeCallSchema = z.object({
  requestId: uuid,
  // Express JSON parsing preserves this string; validation must not trim SDP
  // because the exact browser offer is sent as the multipart sdp value.
  offerSdp: z.unknown().transform(parseRealtimeSdpOffer),
  context: pageContextSchema,
  audioSettings: z.object({
    voiceInputMode: z.enum(["hands_free", "push_to_talk"]),
    microphonePlacement: z.enum(["near_field", "far_field"]),
    realtimeVoice: z.enum(["marin", "cedar", "ballad"]),
  }).strict().optional(),
}).strict();
const realtimeTurnSchema = z.object({
  callId: z.string().trim().min(1).max(200),
  toolCallId: z.string().trim().min(1).max(200),
  turnId: uuid.optional(),
  text: z.string().trim().min(1).max(12000),
  context: pageContextSchema,
}).strict();
const realtimeEndSchema = z.object({ requestId: uuid.optional() }).strict();
const realtimeHeartbeatSchema = z.object({
  requestId: uuid,
  callId: z.string().trim().min(1).max(200),
}).strict();
const realtimeRecoverySchema = z.object({
  requestId: uuid,
  recoveryToken: uuid,
}).strict();
const audioTypes = new Set(["audio/webm", "audio/mp4", "audio/ogg", "audio/wav", "audio/x-wav"]);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 1 } });

router.use((req, res, next) => {
  if (!getAuth(req).userId) { res.status(401).json({ error: "Sign in to use WorkRate Assistant." }); return; }
  if (req.method !== "GET" && req.get("sec-fetch-site") === "cross-site") {
    res.status(403).json({ error: "Use WorkRate Assistant from the WorkRate website." }); return;
  }
  res.setHeader("Cache-Control", "no-store");
  next();
});
const safe = (fn: (req: Request, res: Response, owner: string) => Promise<void>) => async (req: Request, res: Response, _next: NextFunction) => {
  try { await fn(req, res, getAuth(req).userId!); }
  catch (error) {
    const reference = String(req.id ?? randomUUID());
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
    const causeCode = error && typeof error === "object" && "cause" in error && error.cause && typeof error.cause === "object" && "code" in error.cause ? String(error.cause.code) : code;
    const invalid = error instanceof z.ZodError;
    const known = error instanceof AssistantError;
    const notReady = causeCode === "42P01";
    // Never log prompts, transcripts, credentials, raw SDP, SQL, or provider response bodies.
    if (known && error.providerDiagnostics) {
      req.log?.error({
        event: "assistant_realtime_provider_failed",
        reference,
        ...error.providerDiagnostics,
      }, "OpenAI Realtime session initialization failed");
    } else {
      req.log?.error({ event: "assistant_request_failed", reference, code: causeCode, errorType: error instanceof Error ? error.name : "unknown" }, "WorkRate Assistant request failed");
    }
    res.status(invalid ? 400 : known ? error.status : notReady ? 503 : 502).json({
      error: invalid ? `Check the details: ${error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`
        : known ? error.message : notReady ? "WorkRate Assistant is not available until its database setup has been applied. Existing WorkRate features are unaffected."
          : "WorkRate Assistant could not confirm completion. Reload this conversation and check the record before retrying.",
      reference,
      ...(known && error.safeDetails ? error.safeDetails : {}),
    });
  }
};
router.get("/sessions", safe(async (_req, res, owner) => { res.json(await listSessions(owner)); }));
router.post("/sessions", safe(async (req, res, owner) => {
  const body = z.object({ requestId: uuid }).strict().parse(req.body);
  res.status(201).json(await createSession(owner, body.requestId));
}));
router.get("/sessions/:id", safe(async (req, res, owner) => { res.json(await readSession(owner, sessionId.parse(req.params.id))); }));
router.post("/sessions/:id/messages", safe(async (req, res, owner) => {
  res.json(await processMessage(owner, sessionId.parse(req.params.id), messageSchema.parse(req.body)));
}));
router.post("/sessions/:id/actions/:actionId", safe(async (req, res, owner) => {
  const body = decisionSchema.parse(req.body);
  res.json(await decideAction(owner, sessionId.parse(req.params.id), uuid.parse(req.params.actionId), body.decision, body.input));
}));
router.patch("/sessions/:id/capture", safe(async (req, res, owner) => {
  const body = captureSchema.parse(req.body);
  res.json(await setCapture(owner, sessionId.parse(req.params.id), body.enabled, body.quoteId));
}));
router.post("/sessions/:id/transcribe", (req, res, next) => {
  upload.single("audio")(req, res, (error: unknown) => {
    if (error) { res.status(413).json({ error: "Record a shorter audio clip, up to 8 MB.", reference: String(req.id ?? randomUUID()) }); return; }
    next();
  });
}, safe(async (req, res, owner) => {
  const id = sessionId.parse(req.params.id);
  const requestId = uuid.parse(req.body.requestId);
  const mime = req.file?.mimetype?.split(";")[0] ?? "";
  if (!req.file?.buffer.length || !audioTypes.has(mime)) throw new AssistantError("Record an audio clip in WebM, MP4, Ogg or WAV format.");
  res.json(await transcribe(owner, id, requestId, req.file.buffer, mime));
}));

router.get("/preferences/voice", safe(async (_req, res, owner) => {
  res.json(await getVoiceReplyPreference(owner));
}));
router.patch("/preferences/voice", safe(async (req, res, owner) => {
  const body = voicePreferenceSchema.parse(req.body);
  res.json(await setVoiceReplyPreference(owner, body.voiceRepliesEnabled));
}));
router.post("/sessions/:id/realtime", safe(async (req, res, owner) => {
  const id = sessionId.parse(req.params.id);
  const body = realtimeCallSchema.parse(req.body);
  const preference = await getVoiceReplyPreference(owner);
  if (!preference.voiceRepliesEnabled) {
    throw new AssistantError("Turn on Voice replies before starting a voice conversation.", 409);
  }
  const audioSettings = body.audioSettings ?? DEFAULT_REALTIME_AUDIO_SETTINGS;
  await reserveRealtimeCall(owner, id, body.requestId, body.context, { inputMode: audioSettings.voiceInputMode });
  let providerCallId: string | undefined;
  try {
    const call = await createRealtimeCall(body.offerSdp, fetch, undefined, audioSettings);
    providerCallId = call.callId;
    await activateRealtimeCall(owner, id, body.requestId, call.callId);
    res.json({ ...call, sessionUpdate: buildRealtimeSessionUpdate(audioSettings) });
  } catch (error) {
    if (providerCallId) await hangupRealtimeCall(providerCallId).catch(() => undefined);
    await failRealtimeCallStart(owner, id, body.requestId).catch(() => undefined);
    throw error;
  }
}));
router.post("/sessions/:id/realtime/turns", safe(async (req, res, owner) => {
  const id = sessionId.parse(req.params.id);
  const body = realtimeTurnSchema.parse(req.body);
  if (!(await getVoiceReplyPreference(owner)).voiceRepliesEnabled) {
    throw new AssistantError("Voice replies are off. End this voice conversation or turn replies back on.", 409);
  }
  res.json(await processRealtimeTurn(owner, id, body));
}));
router.post("/sessions/:id/realtime/heartbeat", safe(async (req, res, owner) => {
  const id = sessionId.parse(req.params.id);
  const body = realtimeHeartbeatSchema.parse(req.body);
  res.json(await heartbeatRealtimeCall(owner, id, body.requestId, body.callId));
}));
router.post("/sessions/:id/realtime/recover", safe(async (req, res, owner) => {
  const id = sessionId.parse(req.params.id);
  const body = realtimeRecoverySchema.parse(req.body);
  res.json(await recoverRealtimeCall(owner, id, body.recoveryToken, body.requestId));
}));
router.post("/sessions/:id/realtime/end", safe(async (req, res, owner) => {
  const id = sessionId.parse(req.params.id);
  const body = realtimeEndSchema.parse(req.body ?? {});
  const ending = await markRealtimeCallEnding(owner, id, body.requestId);
  if (ending.providerCallId) await hangupRealtimeCall(ending.providerCallId);
  res.json(await finishRealtimeCall(owner, id, ending.resolvedRequestId, ending.providerCallId));
}));

export default router;
