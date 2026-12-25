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


/* ------------------------------------------------------------------ */
/* Dark reading mode: map a mail authored for white paper to dark.     */
/* ------------------------------------------------------------------ */

export interface Hsl {
  h: number;
  s: number;
  l: number;
}

/** Canvas, text and link colours of the dark reading surface (close to Gmail's dark message view). */
export const DARK_CANVAS = '#131314';
export const DARK_INK = '#e8eaed';
export const DARK_LINK = '#8ab4f8';
export const DARK_QUOTE_RULE = '#444746';
export const DARK_QUOTE_TEXT = '#9aa0a6';

/** The reader is dark unless the user chose the light theme explicitly (system and dark both render dark). */
export function isDarkThemeAttribute(attr: string | null | undefined): boolean {
  return attr !== 'light';
}

export function rgbToHsl(color: Rgba): Hsl {
  const r = color.r / 255;
  const g = color.g / 255;
  const b = color.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: h * 60, s, l };
}

export function hslToRgb(color: Hsl, a = 1): Rgba {
  const { h, s, l } = color;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hp < 1) [r1, g1, b1] = [c, x, 0];
  else if (hp < 2) [r1, g1, b1] = [x, c, 0];
  else if (hp < 3) [r1, g1, b1] = [0, c, x];
  else if (hp < 4) [r1, g1, b1] = [0, x, c];
  else if (hp < 5) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  const m = l - c / 2;
  return { r: (r1 + m) * 255, g: (g1 + m) * 255, b: (b1 + m) * 255, a };
}

export function toHex(color: Rgba): string {
  const part = (value: number): string => Math.round(clamp255(value)).toString(16).padStart(2, '0');
  return `#${part(color.r)}${part(color.g)}${part(color.b)}`;
}

function toCssColor(color: Rgba): string {
  if (color.a >= 1) return toHex(color);
  const part = (value: number): number => Math.round(clamp255(value));
  return `rgba(${part(color.r)}, ${part(color.g)}, ${part(color.b)}, ${Math.round(color.a * 1000) / 1000})`;
}

/**
 * Dark equivalent of a background painted by the mail, or null to leave it alone.
 * White, grey and pastel panels turn dark with their hue kept faintly. Dark backgrounds and
 * saturated mid-tone brand colours (buttons, banners) are kept as the sender designed them.
 */
export function darkBackgroundFor(bg: Rgba): string | null {
  if (bg.a < 0.05) return null;
  const { h, s, l } = rgbToHsl(bg);
  const lightPanel = l >= 0.8 || (l >= 0.5 && s < 0.4);
  if (!lightPanel) return null;
  return toCssColor(hslToRgb({ h, s: Math.min(s * 0.6, 0.35), l: 0.08 + (1 - l) * 0.7 }, bg.a));
}

/**
 * Readable replacement for text on `backdrop` in the dark reader, or null when it already reads.
 * Neutral text is lightness-inverted so hierarchy survives (dark grey becomes light grey). Coloured
 * text such as links keeps its hue and gets lighter. Text on a very dark backdrop needs AA (4.5:1);
 * on brand-coloured backdrops the author's own pairing is trusted down to 3:1.
 */
export function darkTextFor(text: Rgba, backdrop: Rgba): string | null {
  const page = composite(backdrop, { r: 255, g: 255, b: 255, a: 1 });
  const ink = composite(text, page);
  const need = relativeLuminance(page) < 0.05 ? 4.5 : MIN_TEXT_CONTRAST;
  if (contrastRatio(ink, page) >= need) return null;
  const { h, s, l } = rgbToHsl(ink);
  const candidate =
    s < 0.3
      ? hslToRgb({ h, s, l: Math.min(0.93, Math.max(0.62, 1 - l + 0.05)) })
      : hslToRgb({ h, s: Math.min(s, 0.8), l: 0.75 });
  if (contrastRatio(candidate, page) >= need) return toHex(candidate);
  return relativeLuminance(page) < 0.4 ? DARK_INK : MAIL_INK;
}
