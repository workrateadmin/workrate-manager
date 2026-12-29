import { customFetch, type AssistantPageContext, type AssistantMessage as ApiAssistantMessage,
  getAssistantVoicePreference, updateAssistantVoicePreference, startAssistantRealtimeCall,
  sendAssistantRealtimeTurn, endAssistantRealtimeCall, heartbeatAssistantRealtimeCall,
  recoverAssistantRealtimeCall, type AssistantAction as ApiAssistantAction,
  type AssistantSessionState, type AssistantVoicePreference, type AssistantRealtimeCallInput,
  type AssistantVoicePreferenceInput, type AssistantRealtimeAudioSettings, type AssistantRealtimeTurnInput,
  type AssistantVoiceConflict } from "@workspace/api-client-react";

export type AssistantContext = AssistantPageContext;
export type AssistantMessage = ApiAssistantMessage;
export type AssistantAction = ApiAssistantAction;
export type AssistantSession = AssistantSessionState;
export type { AssistantVoicePreference, AssistantVoicePreferenceInput };
export type AssistantVoiceAudioPreferences = AssistantRealtimeAudioSettings;
export type AssistantVoiceRecoveryConflict = AssistantVoiceConflict;
const api = "/api/assistant";
export const assistantApi = {
  list: () => customFetch<Array<{ id: string; title: string; updatedAt: string }>>(`${api}/sessions`),
  create: (requestId: string) => customFetch<AssistantSession>(`${api}/sessions`, { method: "POST", body: JSON.stringify({ requestId }) }),
  get: (id: string) => customFetch<AssistantSession>(`${api}/sessions/${encodeURIComponent(id)}`),
  message: (id: string, input: { requestId: string; text: string; context: AssistantContext }) =>
    customFetch<AssistantSession>(`${api}/sessions/${id}/messages`, { method: "POST", body: JSON.stringify(input) }),
  decide: (id: string, actionId: string, decision: "approve" | "cancel", input?: Record<string, unknown>) =>
    customFetch<AssistantSession>(`${api}/sessions/${id}/actions/${actionId}`, { method: "POST", body: JSON.stringify({ decision, input }) }),
  capture: (id: string, enabled: boolean, quoteId?: number) =>
    customFetch<AssistantSession>(`${api}/sessions/${id}/capture`, { method: "PATCH", body: JSON.stringify({ enabled, quoteId }) }),
  transcribe: async (id: string, blob: Blob, requestId: string) => {
    const data = new FormData();
    data.append("audio", blob, blob.type.includes("mp4") ? "capture.mp4" : "capture.webm");
    data.append("requestId", requestId);
    return customFetch<{ text: string; session?: AssistantSession }>(`${api}/sessions/${id}/transcribe`, { method: "POST", body: data });
  },
  voicePreference: () => getAssistantVoicePreference(),
  setVoicePreference: (input: AssistantVoicePreferenceInput) => updateAssistantVoicePreference(input),
  startRealtime: (id: string, input: AssistantRealtimeCallInput) => startAssistantRealtimeCall(id, input),
  realtimeTurn: (id: string, input: AssistantRealtimeTurnInput) => sendAssistantRealtimeTurn(id, input),
  heartbeatRealtime: (id: string, requestId: string, callId: string) =>
    heartbeatAssistantRealtimeCall(id, { requestId, callId }),
  recoverRealtime: (id: string, recoveryToken: string, requestId: string) =>
    recoverAssistantRealtimeCall(id, { recoveryToken, requestId }),
  endRealtime: (id: string, requestId: string) => endAssistantRealtimeCall(id, { requestId }),
};

/** No names guessed from a URL: IDs are checked again by each server tool. */
export function assistantPageContext(path: string): AssistantContext {
  const rules: Array<[RegExp, AssistantContext["type"]]> = [
    [/^\/quotes\/manual\/(\d+)$/, "quote"], [/^\/quotes\/(\d+)$/, "enquiry"],
    [/^\/enquiries\/(\d+)$/, "enquiry"], [/^\/jobs\/(\d+)$/, "job"], [/^\/invoices\/(\d+)$/, "invoice"],
  ];
  for (const [pattern, type] of rules) {
    const match = path.match(pattern);
    if (match) return { type, id: Number(match[1]), page: path };
  }
  return { type: "page", page: path.split("?")[0] };
}
