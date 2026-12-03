import { customFetch, type AssistantPageContext, type AssistantMessage as ApiAssistantMessage,
  type AssistantAction as ApiAssistantAction, type AssistantSessionState } from "@workspace/api-client-react";

export type AssistantContext = AssistantPageContext;
export type AssistantMessage = ApiAssistantMessage;
export type AssistantAction = ApiAssistantAction;
export type AssistantSession = AssistantSessionState;
export type SaveMode = "quotes" | "enquiries" | "invoices";
const api = "/api/assistant";
export const assistantApi = {
  list: () => customFetch<Array<{ id: string; title: string; updatedAt: string }>>(`${api}/sessions`),
  create: (requestId: string) => customFetch<AssistantSession>(`${api}/sessions`, { method: "POST", body: JSON.stringify({ requestId }) }),
  get: (id: string) => customFetch<AssistantSession>(`${api}/sessions/${encodeURIComponent(id)}`),
  /** saveMode (optional) asks the server to prepare a Save into that section; enforced server-side. */
  message: (id: string, input: { requestId: string; text: string; context: AssistantContext; saveMode?: SaveMode }) =>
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
