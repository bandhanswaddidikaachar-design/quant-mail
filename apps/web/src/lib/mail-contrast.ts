/**
 * Pure colour helpers for the message reader. Mail HTML is authored against its own backdrop
 * (often a background image or a dark wrapper). When that backdrop is blocked or replaced by the
 * reader's canvas, light text can land on a light page. These helpers pick a readable text colour
 * without touching the sanitized markup.
 */

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** Dark ink used by the reader document for default text. */
export const MAIL_INK = '#16181c';
export const MAIL_PAPER = '#ffffff';

/** WCAG contrast below this is treated as unreadable for body text. */
export const MIN_TEXT_CONTRAST = 3;

const RGB_RE = /^rgba?\(\s*(\d{1,3}(?:\.\d+)?)\s*[, ]\s*(\d{1,3}(?:\.\d+)?)\s*[, ]\s*(\d{1,3}(?:\.\d+)?)\s*(?:[,/]\s*(\d*\.?\d+%?)\s*)?\)$/i;

const clamp255 = (value: number): number => Math.min(255, Math.max(0, value));

/** Parses a computed `rgb()/rgba()` string, or a `#rgb/#rrggbb` hex. Returns null otherwise. */
export function parseCssColor(input: string | null | undefined): Rgba | null {
  const text = (input ?? '').trim();
  if (!text) return null;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
  if (hex) {
    const digits = hex[1] ?? '';
    const full = digits.length === 3 ? digits.split('').map((d) => d + d).join('') : digits;
    return {
      r: Number.parseInt(full.slice(0, 2), 16),
      g: Number.parseInt(full.slice(2, 4), 16),
      b: Number.parseInt(full.slice(4, 6), 16),
      a: 1,
    };
  }
  const match = RGB_RE.exec(text);
  if (!match) return null;
  const alphaRaw = match[4];
  let a = 1;
  if (alphaRaw !== undefined) {
    a = alphaRaw.endsWith('%') ? Number.parseFloat(alphaRaw) / 100 : Number.parseFloat(alphaRaw);
  }
  return {
    r: clamp255(Number.parseFloat(match[1] ?? '0')),
    g: clamp255(Number.parseFloat(match[2] ?? '0')),
    b: clamp255(Number.parseFloat(match[3] ?? '0')),
    a: Math.min(1, Math.max(0, Number.isFinite(a) ? a : 1)),
  };
}

function channel(value: number): number {
  const s = value / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(color: Rgba): number {
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

/** WCAG contrast ratio between two opaque colours, 1 to 21. */
export function contrastRatio(a: Rgba, b: Rgba): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

/** Source-over composite of `top` onto an opaque `bottom`. */
export function composite(top: Rgba, bottom: Rgba): Rgba {
  const a = top.a;
  return {
    r: top.r * a + bottom.r * (1 - a),
    g: top.g * a + bottom.g * (1 - a),
    b: top.b * a + bottom.b * (1 - a),
    a: 1,
  };
}

/** Link colours that keep a recolored link recognisable: blue on a light page, light blue on a dark one. */
export const LINK_ON_LIGHT = '#0b72b8';
export const LINK_ON_DARK = '#8ab4f8';
/** Normal-size link text should reach WCAG AA when we choose its colour ourselves. */
export const MIN_LINK_CONTRAST = 4.5;

/** Picks a blue link colour that reads on `backdrop`, or null when neither does. */
export function readableLinkColor(backdrop: Rgba): string | null {
  const page = composite(backdrop, { r: 255, g: 255, b: 255, a: 1 });
  for (const candidate of [LINK_ON_LIGHT, LINK_ON_DARK]) {
    const parsed = parseCssColor(candidate) as Rgba;
    if (contrastRatio(parsed, page) >= MIN_LINK_CONTRAST) return candidate;
  }
  return null;
}

/**
 * Returns a replacement text colour when `text` is unreadable on `backdrop`, otherwise null.
 * The replacement is the reader ink or white, whichever contrasts more with the backdrop.
 */
export function readableTextColor(text: Rgba, backdrop: Rgba): string | null {
  const page = composite(backdrop, { r: 255, g: 255, b: 255, a: 1 });
  const ink = composite(text, page);
  if (contrastRatio(ink, page) >= MIN_TEXT_CONTRAST) return null;
  const dark = parseCssColor(MAIL_INK) as Rgba;
  const light = parseCssColor(MAIL_PAPER) as Rgba;
  return contrastRatio(dark, page) >= contrastRatio(light, page) ? MAIL_INK : MAIL_PAPER;
}

