import type { CaptureMode } from "@/components/assistant/capture-modes";

export const OPEN_ASSISTANT_EVENT = "workrate:open-assistant";

export interface OpenAssistantDetail { mode?: CaptureMode }

/** Opens Ask WorkRate. An optional mode only preselects the capture selector. */
export function openAssistant(mode?: CaptureMode) {
  window.dispatchEvent(new CustomEvent<OpenAssistantDetail>(OPEN_ASSISTANT_EVENT, { detail: { mode } }));
}
