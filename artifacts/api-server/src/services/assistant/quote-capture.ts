import { AssistantError, mergeMeasurements, type Measurement } from "./contracts";

const units: Record<string, Measurement["unit"]> = {
  mm: "mm", millimetres: "mm", millimeters: "mm", cm: "cm", centimetres: "cm", centimeters: "cm",
  m: "m", metre: "m", metres: "m", meter: "m", meters: "m", ft: "ft", feet: "ft", foot: "ft", in: "in", inch: "in", inches: "in",
};
const numberUnit = "(\\d+(?:\\.\\d+)?)\\s*(millimetres|millimeters|centimetres|centimeters|metres|meters|metre|meter|inches|inch|feet|foot|mm|cm|ft|in|m)\\b";
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const label = (value: string) => ({ wide: "Width", width: "Width", high: "Height", height: "Height", long: "Length", length: "Length", deep: "Depth", depth: "Depth" })[value.toLowerCase()];

export function capturedContacts(source: string): { customerEmail?: string; customerPhone?: string } {
  const emails = [...new Set(source.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi) ?? [])];
  const phone = source.match(/\b(?:phone|mobile|telephone|tel)\s*:?\s*(\+?\d[\d() -]{6,24}\d)/i)?.[1]?.trim();
  return { ...(emails.length === 1 ? { customerEmail: emails[0] } : {}), ...(phone ? { customerPhone: phone } : {}) };
}

/** Recover only explicitly labelled numeric dimensions. Never infer units or prices. */
export function capturedMeasurements(text: string): Measurement[] {
  const found: Array<Measurement & { index: number }> = [];
  for (const [pattern, reverse] of [
    [`\\b(width|height|length|depth)\\s*(?::|=|is|of)?\\s*(?:approximately\\s+|about\\s+)?${numberUnit}`, false],
    [`(?<![-\\d.,])\\b${numberUnit}\\s+(wide|high|long|deep)\\b`, true],
  ] as const) {
    for (const match of text.matchAll(new RegExp(pattern, "gi"))) {
      found.push({ label: label(match[reverse ? 3 : 1])!, value: Number(match[reverse ? 1 : 2]),
        unit: units[match[reverse ? 2 : 3].toLowerCase()], source: match[0], index: match.index! });
    }
  }
  return found.sort((a, b) => a.index - b.index).map(({ index: _index, ...measurement }) => measurement);
}

/** Replace a known dimension, never every occurrence of an otherwise ambiguous number. */
export function correctCapturedDimensions(text: string, previous: Measurement[], current: Measurement[]): string {
  let result = text;
  for (const old of previous) {
    const next = current.find(item => item.label.toLowerCase() === old.label.toLowerCase());
    if (!next || (next.value === old.value && next.unit === old.unit)) continue;
    const dimension = old.label.toLowerCase();
    const suffix = ({ width: "wide", height: "high", length: "long", depth: "deep" } as Record<string, string>)[dimension];
    const aliases = Object.keys(units).filter(unit => units[unit] === old.unit).sort((a, b) => b.length - a.length).join("|");
    const oldValue = `${escape(String(old.value))}\\s*(?:${aliases})\\b`;
    result = result.replace(new RegExp(`(\\b${escape(dimension)}\\s*(?::|=|is|of)?\\s*(?:approximately\\s+|about\\s+)?)${oldValue}`, "gi"), `$1${next.value} ${next.unit}`);
    if (suffix) result = result.replace(new RegExp(`\\b${oldValue}(\\s+${suffix}\\b)`, "gi"), `${next.value} ${next.unit}$1`);
    // Older model outputs sometimes use an unlabelled exact source span.
    if (old.source && result.split(old.source).length === 2 && !/^(?:width|height|length|depth)\b/i.test(old.source)) {
      result = result.replace(old.source, `${next.value} ${next.unit}`);
    }
  }
  return result;
}

/** Existing editable description is the lossless fallback, not session-only tool metadata. */
export function quoteCaptureDescription(description: string | null | undefined, source: string, previous: Measurement[], current: Measurement[]): string {
  const dimensionsOnly = (value: string) => {
    const dimensions = capturedMeasurements(value);
    if (!dimensions.length) return false;
    let rest = value;
    for (const measurement of dimensions) rest = rest.replace(measurement.source, "");
    return !rest.replace(/\b(?:actually|please|change|correct|set|make|the|to|now|it|is|and|instead)\b/gi, "").replace(/[\s:.,;!?-]/g, "");
  };
  const base = correctCapturedDimensions(description ?? "", previous, current).trim().split("\n\n")
    .filter(paragraph => !paragraph.startsWith("Captured job details:\n") || !dimensionsOnly(paragraph.slice("Captured job details:\n".length))).join("\n\n");
  const captured = correctCapturedDimensions(source, previous, current).trim();
  // The corrected description and canonical measurement notes already hold this value.
  if (base && dimensionsOnly(captured)) return base;
  const value = !captured || base.includes(captured) ? base : [base, `Captured job details:\n${captured}`].filter(Boolean).join("\n\n");
  if (value.length > 12000) throw new AssistantError("These job details are too long for one quote. Shorten the note or use the Quote editor; nothing has been discarded.");
  const described = withCapturedMeasurements(value, current);
  if (described.length > 12000) throw new AssistantError("These job details are too long for one quote. Shorten the note or use the Quote editor; nothing has been discarded.");
  return described;
}

export function quoteMeasurements(previous: Measurement[], proposed: Measurement[], source: string): Measurement[] {
  // Explicit dimensions in the latest capture win over an older value selected by a model.
  return mergeMeasurements(previous, [...proposed, ...capturedMeasurements(source)], source);
}

function measurementSummary(measurements: Measurement[]) {
  const suffix: Record<string, string> = { width: "wide", height: "high", length: "long", depth: "deep" };
  const ordered = [...measurements].sort((a, b) => {
    const rank = (label: string) => {
      const value = ["width", "height", "length", "depth"].indexOf(label.toLowerCase());
      return value < 0 ? 4 : value;
    };
    return rank(a.label) - rank(b.label);
  });
  if (!ordered.length) return "";
  const values = ordered.map(item => `${item.value}${item.unit}${suffix[item.label.toLowerCase()] ? ` ${suffix[item.label.toLowerCase()]}` : ` ${item.label.toLowerCase()}`}`);
  return `[Captured measurements]\n${values.join(" × ")}\n[/Captured measurements]`;
}

export function withCapturedMeasurements(description: string, measurements: Measurement[]) {
  const clean = description.replace(/\n*\[Captured measurements\][\s\S]*?\[\/Captured measurements\]/g, "").trim();
  const summary = measurementSummary(measurements);
  return [clean, summary].filter(Boolean).join("\n\n");
}
