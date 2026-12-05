/** Display-only cleanup for legacy missing-value strings. Never rewrites records. */
export function displayText(value: string | null | undefined, fallback = ""): string {
  const text = value?.trim() ?? "";
  return !text || /^(null|undefined)$/i.test(text) ? fallback : text;
}

export function shortRecordTitle(value: string | null | undefined): string {
  const text = displayText(value).split(/\r?\n/)[0];
  return text.length > 64 ? `${text.slice(0, 61).trimEnd()}…` : text;
}
