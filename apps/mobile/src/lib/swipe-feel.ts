import { LONG_SWIPE_THRESHOLD, resolveSwipe, SWIPE_THRESHOLD, type ThreadAction } from './swipe-core';

/**
 * Pure swipe "feel" rules for the native ThreadCard: rubber-band offset, reversal and flick intent, axis lock and folder-aware no-op filtering.
 * No React Native imports so every rule is unit-testable under Vitest.
 * The distance thresholds and the short/long action choice stay in swipe-core.ts.
 */

/** Share of the drag past the last threshold that still moves the row. */
export const RUBBER_BAND_FACTOR = 0.35;
/** Most the row may travel past the last threshold. */
export const RUBBER_BAND_MAX = 36;
/** Release speed (px/ms) against the drag direction that counts as "changed my mind". */
export const REVERSAL_VELOCITY = 0.5;
/** Release speed (px/ms) along the drag direction that commits the short action early. */
export const FLICK_VELOCITY = 0.9;
/** Least travel (px) before a flick may commit, so a stray touch never fires an action. */
export const FLICK_MIN_DISTANCE = 56;
/** A drag must be this many times wider than tall to claim the gesture from the list scroll. */
export const SWIPE_AXIS_RATIO = 1.3;
/** Actions that never commit from a flick, only from a deliberate full drag. */
export const FLICK_BLOCKED: readonly string[] = ['trash', 'delete'];

/** Row travel for a finger drag of `dx`: 1:1 up to the last usable threshold, then resisted. */
export function swipeOffset(dx: number, hasLongAction: boolean): number {
  if (!Number.isFinite(dx) || dx === 0) return 0;
  const sign = dx < 0 ? -1 : 1;
  const distance = Math.abs(dx);
  const soft = hasLongAction ? LONG_SWIPE_THRESHOLD : SWIPE_THRESHOLD;
  if (distance <= soft) return dx;
  return sign * (soft + Math.min(RUBBER_BAND_MAX, (distance - soft) * RUBBER_BAND_FACTOR));
}

/** True when the move is horizontal enough, and far enough, to take over from vertical scrolling. */
export function isHorizontalIntent(dx: number, dy: number, lockDistance = 12): boolean {
  const absX = Math.abs(dx);
  return absX >= lockDistance && absX > Math.abs(dy) * SWIPE_AXIS_RATIO;
}

export interface SwipeDecision {
  /** Key whose label and color the row reveals, or null when nothing is revealed. */
  preview: string | null;
  /** Key that would fire if the finger lifted now, or null. Always the previewed action at or past its raw threshold. */
  armed: string | null;
}

/**
 * One decision per move event. The finger may travel back and forth freely (the gesture never
 * ends on reversal), and the armed action is always the one swipe-core resolves for the current
 * distance, so what is shown as armed is exactly what a release would fire.
 */
export function decideSwipe(left: readonly string[], right: readonly string[], dx: number): SwipeDecision {
  const base = resolveSwipe(left, right, dx);
  return { preview: base.preview, armed: base.commit };
}

/**
 * Key to fire when the finger lifts, or null to cancel.
 * - A fast pull back against the drag cancels, even from an armed state (reversal intent).
 * - Otherwise the action fires only if it is still armed at the release distance: the same
 *   raw threshold the preview used, never a below-threshold retreat.
 * - A fast flick that was never armed fires the short action, only between FLICK_MIN_DISTANCE
 *   and the short threshold, and never for blocked (destructive) actions.
 */
export function resolveRelease(
  left: readonly string[],
  right: readonly string[],
  dx: number,
  vx: number,
  armed: string | null,
  flickBlocked: readonly string[] = FLICK_BLOCKED,
): string | null {
  if (!Number.isFinite(dx) || dx === 0) return null;
  const velocity = Number.isFinite(vx) ? vx : 0;
  const along = Math.sign(velocity) === Math.sign(dx);
  if (!along && Math.abs(velocity) >= REVERSAL_VELOCITY) return null;
  if (armed !== null) return decideSwipe(left, right, dx).armed === armed ? armed : null;
  const first = (dx < 0 ? left : right)[0];
  const distance = Math.abs(dx);
  if (
    first !== undefined &&
    along &&
    Math.abs(velocity) >= FLICK_VELOCITY &&
    distance >= FLICK_MIN_DISTANCE &&
    distance < SWIPE_THRESHOLD &&
    !flickBlocked.includes(first)
  ) {
    return first;
  }
  return null;
}

/** An action that would do nothing for a thread already in the target folder. */
export function isNoopSwipeAction(action: ThreadAction, folder: string | undefined): boolean {
  const name = folder?.toUpperCase();
  return (action === 'archive' && name === 'ARCHIVE') || (action === 'trash' && name === 'TRASH');
}

/**
 * Actions that may be offered for a thread in `folder`. A no-op short action disables the side
 * (the long action is never promoted into its place); a no-op long action is simply dropped.
 */
export function usableSwipeActions(actions: readonly ThreadAction[], folder: string | undefined): ThreadAction[] {
  const [first, ...rest] = actions;
  if (first === undefined || isNoopSwipeAction(first, folder)) return [];
  return [first, ...rest.filter((action) => !isNoopSwipeAction(action, folder))];
}

/** Canonical order of the screen-reader actions; the user's swipe actions are moved to the front. */
export const ALL_THREAD_ACTIONS: readonly ThreadAction[] = [
  'archive',
  'trash',
  'snooze',
  'toggleFlag',
  'togglePin',
  'toggleRead',
];

/** Screen-reader action order: configured swipe actions first, then the rest, minus folder no-ops. */
export function accessibilityActionOrder(
  left: readonly ThreadAction[],
  right: readonly ThreadAction[],
  folder: string | undefined,
): ThreadAction[] {
  const seen = new Set<ThreadAction>();
  const ordered: ThreadAction[] = [];
  for (const action of [...left, ...right, ...ALL_THREAD_ACTIONS]) {
    if (seen.has(action) || isNoopSwipeAction(action, folder)) continue;
    seen.add(action);
    ordered.push(action);
  }
  return ordered;
}
