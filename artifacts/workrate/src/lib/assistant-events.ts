export const OPEN_ASSISTANT_EVENT = "workrate:open-assistant";

export function openAssistant() {
  window.dispatchEvent(new CustomEvent(OPEN_ASSISTANT_EVENT));
}
