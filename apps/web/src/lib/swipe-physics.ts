/**
 * Pure gesture physics helpers for mobile mail swipe actions and pull-to-refresh.
 * Zero DOM dependencies so every edge case is deterministically unit-testable.
 */

export const SWIPE_LOCK_PX = 12;
export const SWIPE_TRIGGER_PX = 84;
export const SWIPE_MAX_PX = 132;
export const PULL_TRIGGER_PX = 64;
export const PULL_MAX_PX = 104;

export type SwipeIntent = 'pending' | 'horizontal' | 'vertical';
export type SwipeAction = 'none' | 'read' | 'archive' | 'trash';

/** Disambiguate horizontal row swipe from vertical list scroll. */
export function detectSwipeIntent(dx: number, dy: number): SwipeIntent {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX < SWIPE_LOCK_PX && absY < SWIPE_LOCK_PX) return 'pending';
  if (absX >= SWIPE_LOCK_PX && absX > absY * 1.3) return 'horizontal';
  return 'vertical';
}

/** Smoothly damp horizontal drag past the action threshold so rows feel springy. */
export function computeSwipeOffset(rawDx: number): number {
  if (!Number.isFinite(rawDx) || rawDx === 0) return 0;
  const sign = rawDx < 0 ? -1 : 1;
  const abs = Math.abs(rawDx);
  if (abs <= SWIPE_TRIGGER_PX) return Math.round(rawDx);
  const excess = abs - SWIPE_TRIGGER_PX;
  const damped = SWIPE_TRIGGER_PX + Math.min(SWIPE_MAX_PX - SWIPE_TRIGGER_PX, excess * 0.38);
  return Math.round(sign * damped);
}

/** Compute vertical pull-to-refresh visual displacement with resistance. */
export function computePullOffset(rawDy: number): number {
  if (!Number.isFinite(rawDy) || rawDy <= 0) return 0;
  const damped = rawDy <= PULL_TRIGGER_PX ? rawDy * 0.85 : PULL_TRIGGER_PX * 0.85 + (rawDy - PULL_TRIGGER_PX) * 0.32;
  return Math.round(Math.min(PULL_MAX_PX, damped));
}

/**
 * Resolve which action fires on release.
 * - Swipe right (>= +84px): toggle read/unread
 * - Swipe left  (<= -84px): archive (or trash when already in Archive/Trash/Spam)
 */
export function resolveSwipeAction(offsetX: number, folder: string | undefined): SwipeAction {
  if (!Number.isFinite(offsetX)) return 'none';
  if (offsetX >= SWIPE_TRIGGER_PX) return 'read';
  if (offsetX <= -SWIPE_TRIGGER_PX) {
    const normalized = (folder ?? '').toUpperCase();
    return normalized === 'ARCHIVE' || normalized === 'TRASH' || normalized === 'SPAM' ? 'trash' : 'archive';
  }
  return 'none';
}
