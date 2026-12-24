/**
 * Pure geometry and gesture rules for the Quanty bottom sheet. No React Native imports, so vitest
 * can load it. QuantyChatModal feeds it the window height, the safe-area insets and the touch
 * deltas; it returns heights and decisions.
 *
 * Heights are the visible sheet height in px, measured from the bottom edge of the window.
 */

export type SheetSnap = 'closed' | 'half' | 'full';

/** Preferred half snap. Short phones need space for the header, scroll area and composer. */
export const HALF_FRACTION = 0.5;
/** Dragging below this fraction of the half height, when released slowly, closes the sheet. */
export const CLOSE_BELOW_HALF_FRACTION = 0.6;
/** Flick speed (px per ms) that counts as a throw rather than a drag. 0.5 px/ms is 500 px/s. */
export const FLICK_VELOCITY = 0.5;
/** Movement below this many px is a tap on the handle, not a drag. */
export const DRAG_SLOP = 6;
/** The sheet never reaches the status bar: it stops this far below the top inset. */
export const FULL_TOP_GAP = 8;
/** Smallest window height we lay the sheet out for. Guards against a zero before first layout. */
export const MIN_WINDOW_HEIGHT = 320;

export interface SheetMetrics {
  windowHeight: number;
  /** Safe-area top inset in px. */
  insetTop: number;
}

function usable(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Height of the sheet at each snap. `closed` is 0. Half is never taller than full. */
export function snapHeights(metrics: SheetMetrics): Record<SheetSnap, number> {
  const windowHeight = Math.max(MIN_WINDOW_HEIGHT, usable(metrics.windowHeight, MIN_WINDOW_HEIGHT));
  const insetTop = Number.isFinite(metrics.insetTop) && metrics.insetTop > 0 ? metrics.insetTop : 0;
  const full = Math.max(MIN_WINDOW_HEIGHT * HALF_FRACTION, windowHeight - insetTop - FULL_TOP_GAP);
  // Leave a distinct expanded position even on short screens. On a 568dp phone a
  // literal half (284dp) barely fits the fixed controls and can clip the input.
  const minimumUsable = Math.min(384, full * 0.85);
  const half = Math.min(full, Math.round(Math.max(minimumUsable, windowHeight * HALF_FRACTION)));
  return { closed: 0, half, full };
}

/** Clamp a live drag height between 0 and full. Overscroll upward is resisted, not blocked. */
export function clampDragHeight(height: number, heights: Record<SheetSnap, number>): number {
  if (!Number.isFinite(height)) return heights.half;
  if (height <= 0) return 0;
  if (height <= heights.full) return height;
  // Rubber band: past full, only a quarter of the extra distance counts, capped at 24 px.
  return heights.full + Math.min(24, (height - heights.full) * 0.25);
}

/** Height while dragging: the snap it started from plus the finger travel (up is positive). */
export function dragHeight(start: SheetSnap, travelUp: number, heights: Record<SheetSnap, number>): number {
  return clampDragHeight(heights[start] + (Number.isFinite(travelUp) ? travelUp : 0), heights);
}

export interface ReleaseInput {
  /** Current dragged height in px. */
  height: number;
  /** Vertical release velocity in px per ms. Positive is UP (the sheet growing). */
  velocityUp: number;
  /** The snap the drag started from. */
  start: SheetSnap;
}

/**
 * Where the sheet settles when the finger lifts. A fast flick wins over position: a flick up
 * goes one snap up, a flick down one snap down (from half that is closed). A slow release goes to
 * the nearest snap, with a closing zone at the bottom.
 */
export function settleSnap(input: ReleaseInput, heights: Record<SheetSnap, number>): SheetSnap {
  const velocity = Number.isFinite(input.velocityUp) ? input.velocityUp : 0;
  const height = Number.isFinite(input.height) ? input.height : heights[input.start];

  if (velocity >= FLICK_VELOCITY) return input.start === 'closed' ? 'half' : 'full';
  if (velocity <= -FLICK_VELOCITY) return input.start === 'full' ? 'half' : 'closed';

  if (height < heights.half * CLOSE_BELOW_HALF_FRACTION) return 'closed';
  const toHalf = Math.abs(height - heights.half);
  const toFull = Math.abs(height - heights.full);
  return toFull < toHalf ? 'full' : 'half';
}

/** Taps on the handle toggle half and full. A closed sheet cannot be tapped. */
export function toggleSnap(snap: SheetSnap): SheetSnap {
  if (snap === 'half') return 'full';
  if (snap === 'full') return 'half';
  return snap;
}

/** True when the finger moved far enough to count as a drag. */
export function isDrag(travelPx: number): boolean {
  return Number.isFinite(travelPx) && Math.abs(travelPx) > DRAG_SLOP;
}

/**
 * The composer must stay above the keyboard. When the keyboard opens at half, the sheet grows to
 * full so the message list keeps room; closing the keyboard does not shrink it again, because the
 * user may be mid-conversation.
 */
export function snapForKeyboard(snap: SheetSnap, keyboardVisible: boolean): SheetSnap {
  return keyboardVisible && snap === 'half' ? 'full' : snap;
}

/**
 * The sheet opens at half. The first answer of a conversation grows it to full so a long reply has
 * room (the Gmail Gemini pattern). It only grows once: if the user then drags it back to half, a
 * later answer does not fight them. A closed sheet never grows.
 */
export function shouldGrowForAnswer(input: { snap: SheetSnap; alreadyGrew: boolean }): boolean {
  return input.snap === 'half' && !input.alreadyGrew;
}
export interface SheetAccessibilityAction {
  name: 'expand' | 'collapse' | 'dismiss';
  label: string;
}

/** Actions offered on the grab handle, so dragging is never the only way to resize or close. */
export function handleActions(snap: SheetSnap): SheetAccessibilityAction[] {
  if (snap === 'half') {
    return [
      { name: 'expand', label: 'Expand Quanty to full screen' },
      { name: 'dismiss', label: 'Close Quanty' },
    ];
  }
  if (snap === 'full') {
    return [
      { name: 'collapse', label: 'Make Quanty half screen' },
      { name: 'dismiss', label: 'Close Quanty' },
    ];
  }
  return [];
}

/** Applies a handle accessibility action to a snap. */
export function applyHandleAction(snap: SheetSnap, action: string): SheetSnap {
  if (action === 'expand') return snap === 'half' ? 'full' : snap;
  if (action === 'collapse') return snap === 'full' ? 'half' : snap;
  if (action === 'dismiss') return 'closed';
  return snap;
}

/** Spoken value of the handle: the current size and what a tap does. */
export function handleValue(snap: SheetSnap): string {
  if (snap === 'half') return 'Half screen. Double tap to expand.';
  if (snap === 'full') return 'Full screen. Double tap to make it half screen.';
  return 'Closed';
}

export interface MotionPlan {
  /** Animation duration in ms. 0 means jump, no animation. */
  durationMs: number;
  /** Use a spring (overshoot) instead of a plain timing curve. */
  spring: boolean;
}

/** Reduced motion: no spring and no travel animation, the sheet jumps to its height. */
export function motionPlan(reduceMotion: boolean, fromHeight: number, toHeight: number): MotionPlan {
  if (reduceMotion) return { durationMs: 0, spring: false };
  const distance = Math.abs((Number.isFinite(toHeight) ? toHeight : 0) - (Number.isFinite(fromHeight) ? fromHeight : 0));
  // 180 ms for small moves up to 280 ms for a full-height travel, so short drags do not drag on.
  return { durationMs: Math.round(Math.min(280, Math.max(180, distance * 0.4))), spring: distance < 120 };
}

/** Scrim opacity: fully dim at half and full, fading out as the sheet closes. */
export function scrimOpacity(height: number, heights: Record<SheetSnap, number>): number {
  if (!Number.isFinite(height) || heights.half <= 0) return 0;
  return Math.max(0, Math.min(1, height / heights.half));
}
