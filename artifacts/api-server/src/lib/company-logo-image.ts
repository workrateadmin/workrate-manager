import sharp from "sharp";

const MAX_LOGO_BYTES = 5 * 1024 * 1024;

/**
 * Return a bounded PNG for PDF embedding and public image display. SVGs with
 * external resources, scripts, entities, or embedded active content fail closed.
 */
export async function rasterizeCompanyLogo(
  source: Buffer,
  contentType: string,
): Promise<Buffer | null> {
  if (!source.length || source.length > MAX_LOGO_BYTES) return null;
  const svgText = source.toString("utf8");
  const isSvg = contentType.toLowerCase().includes("svg")
    || /^\uFEFF?\s*(?:<\?xml\b|<!--|<svg\b|<!DOCTYPE\b)/i.test(svgText);
  if (isSvg && hasUnsafeSvgReferences(source)) {
    return null;
  }
  try {
    return await sharp(source, { limitInputPixels: 40_000_000 })
      .png()
      .toBuffer();
  } catch {
    return null;
  }
}

export function hasUnsafeSvgReferences(source: Buffer): boolean {
  const svg = source.toString("utf8").replace(
    /&#(?:x([0-9a-f]+)|([0-9]+));/gi,
    (_reference, hex: string | undefined, decimal: string | undefined) => {
      const codePoint = Number.parseInt(hex ?? decimal ?? "", hex ? 16 : 10);
      if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
        return "\uFFFD";
      }
      return String.fromCodePoint(codePoint);
    },
  );
  return /<\?xml-stylesheet\b|<!DOCTYPE\b|<!ENTITY\b|<\s*(?:script|foreignObject|iframe|object|embed|audio|video|source|canvas|animate|animateTransform|animateMotion|set)\b|@import\b|@font-face\b|@namespace\b|expression\s*\(|-moz-binding|behavior\s*:|image-set\s*\(|cross-fade\s*\(|element\s*\(|paint\s*\(|\\|\/\*|\*\//i.test(svg)
    || /(?:^|[\s:])(?:href|src)\s*=\s*(["'])(?!#|data:image\/(?:png|jpeg|webp);base64,)[^"']*\1/i.test(svg)
    || /url\s*\(\s*(?!["']?#)[^)]*\)/i.test(svg);
}
