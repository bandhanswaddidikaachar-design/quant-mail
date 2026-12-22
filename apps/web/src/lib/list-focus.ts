/** Pure helpers for roving keyboard focus in the thread list and its focus tabs. */

/** Next row index after moving `delta` rows, clamped to the list. Returns -1 for an empty list. */
export function nextRowIndex(current: number, delta: number, length: number): number {
  if (length <= 0) return -1;
  const base = current < 0 ? (delta > 0 ? -1 : 0) : Math.min(current, length - 1);
  return Math.max(0, Math.min(length - 1, base + delta));
}

/**
 * Roving tabindex: exactly one row is a Tab stop. It is the active row, or the first row
 * while nothing is active yet (or the active index is stale after the list shrank).
 */
export function rovingTabIndex(index: number, activeIndex: number, length: number): 0 | -1 {
  const stop = activeIndex >= 0 && activeIndex < length ? activeIndex : 0;
  return index === stop ? 0 : -1;
}

/** Target tab for a key press on a tablist (WAI-ARIA tabs pattern), or null if the key is not handled. */
export function tabKeyTarget(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === 'ArrowRight') return (index + 1) % count;
  if (key === 'ArrowLeft') return (index - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

/**
 * Compact tab count: exact up to `cap`, then "<cap>+", the capped-count pattern on
 * Superhuman Mail's focus tabs (mobbin 15245f27). Non-finite or negative input renders nothing.
 */
export function compactCount(count: number | undefined, cap = 99): string | null {
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) return null;
  const whole = Math.floor(count);
  return whole > cap ? `${cap}+` : String(whole);
}
