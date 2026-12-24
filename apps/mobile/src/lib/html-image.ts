/**
 * QuantMail Mobile - sizing rules for remote images in the HTML reader.
 * Pure helpers (no React Native imports) so vitest can load them.
 */

/** Used until the image reports its natural size. */
export const FALLBACK_IMAGE_RATIO = 16 / 9;
export const MIN_IMAGE_RATIO = 0.25;
export const MAX_IMAGE_RATIO = 4;
export const MAX_IMAGE_HEIGHT = 480;

/** Natural size (as reported by Image onLoad) -> a bounded width/height ratio, or null when unusable. */
export function imageRatio(width: unknown, height: unknown): number | null {
  if (typeof width !== 'number' || typeof height !== 'number') return null;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return Math.min(MAX_IMAGE_RATIO, Math.max(MIN_IMAGE_RATIO, width / height));
}

/** Tracking pixels (1x1, 2x2) load fine but must not take up a row in the message. */
export function isTrackingPixel(width: unknown, height: unknown): boolean {
  return typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0 && width <= 2 && height <= 2;
}

/** A newly fetched object must not inherit consent from a duplicate or missing message ID. */
export function toggleImageConsent<T extends object>(current: ReadonlySet<T>, message: T): Set<T> {
  const next = new Set(current);
  if (next.has(message)) next.delete(message);
  else next.add(message);
  return next;
}
