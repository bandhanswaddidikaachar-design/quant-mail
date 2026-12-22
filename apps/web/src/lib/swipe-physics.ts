/**
 * Pure gesture physics helpers for mobile mail swipe actions and pull-to-refresh.
 * Zero DOM dependencies so every edge case is deterministically unit-testable.
 */

import type { SwipeAction as SwipePreference } from './api-mail';

export const SWIPE_LOCK_PX = 12;
export const SWIPE_TRIGGER_PX = 84;
export const SWIPE_MAX_PX = 132;
export const PULL_TRIGGER_PX = 64;
export const PULL_MAX_PX = 104;

export type SwipeIntent = 'pending' | 'horizontal' | 'vertical';
export type SwipeAction = Exclude<SwipePreference, 'delete'> | 'trash';

export interface SwipePreferences {
  swipeLeft?: SwipePreference;
  swipeRight?: SwipePreference;
  swipeActions?: { left?: string | string[]; right?: string | string[] };
}

type SwipeSides = { left: SwipeAction; right: SwipeAction };

function swipeSide(value: string | string[] | undefined, fallback: SwipeAction): SwipeAction {
  if (value === undefined) return fallback;
  const primary = Array.isArray(value) ? value[0] : value;
  switch (primary?.trim().toLowerCase().replace(/[-_ ]/g, '')) {
    case 'archive': return 'archive';
    case 'trash': case 'delete': return 'trash';
    case 'star': case 'starred': case 'flag': case 'toggleflag': case 'togglestar': return 'flag';
    case 'read': case 'unread': case 'markread': case 'markunread': case 'toggleread': case 'readtoggle': return 'read';
    case 'move': return 'move';
    case 'snooze': return 'snooze';
    default: return 'none';
  }
}

/** An explicit typed preference wins. Only missing sides inherit defaults, never empty ones. */
export function resolveSwipePreferences(prefs: SwipePreferences = {}): SwipeSides {
  return {
    left: swipeSide(prefs.swipeLeft ?? prefs.swipeActions?.left, 'archive'),
    right: swipeSide(prefs.swipeRight ?? prefs.swipeActions?.right, 'read'),
  };
}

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
  if (abs <= SWIPE_TRIGGER_PX) return Math.trunc(rawDx);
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

/** The old two-argument helper retains its folder fallback. MailList always supplies resolved sides. */
export function resolveSwipeAction(offsetX: number, folder: string | undefined, sides?: SwipeSides): SwipeAction {
  const normalized = folder?.toUpperCase();
  if (!Number.isFinite(offsetX) || Math.abs(offsetX) < SWIPE_TRIGGER_PX || normalized === 'DRAFTS') return 'none';
  if (!sides) {
    if (offsetX > 0) return 'read';
    return normalized === 'ARCHIVE' || normalized === 'TRASH' || normalized === 'SPAM' ? 'trash' : 'archive';
  }
  const action = offsetX > 0 ? sides.right : sides.left;
  // A move to the current folder must neither hide the row nor turn into a different action.
  if ((action === 'archive' && normalized === 'ARCHIVE') || (action === 'trash' && normalized === 'TRASH')) return 'none';
  return action;
}

interface Contact {
  identifier: number;
  clientX: number;
  clientY: number;
}

export interface MailGesture {
  start: Contact;
  scrollTop: number;
  threadId?: string;
  sides: SwipeSides;
  intent: SwipeIntent;
  /** Signed, undamped travel from the touch start along the locked axis. It may shrink on a reversal. */
  distance: number;
  /** Retain the first locked direction even as travel crosses zero inside the dead zone. */
  direction?: -1 | 1;
  offset: number;
  action: SwipeAction | 'refresh';
  ready: boolean;
}

/** A row and its list share one contact and one axis lock, never two release handlers. */
export function startMailGesture(
  touches: ArrayLike<Contact>,
  scrollTop: number,
  sides: SwipeSides,
  row?: { threadId: string; folder: string },
): MailGesture | null {
  const touch = touches[0];
  if (touches.length !== 1 || !touch || !Number.isFinite(touch.identifier) || !Number.isFinite(scrollTop) || scrollTop < 0 ||
      !Number.isFinite(touch.clientX) || !Number.isFinite(touch.clientY)) return null;
  const threadId = row?.folder.toUpperCase() === 'DRAFTS' ? undefined : row?.threadId;
  if (!threadId && scrollTop !== 0) return null;
  return {
    start: { identifier: touch.identifier, clientX: touch.clientX, clientY: touch.clientY },
    scrollTop,
    threadId,
    sides: {
      left: resolveSwipeAction(-SWIPE_TRIGGER_PX, row?.folder, sides),
      right: resolveSwipeAction(SWIPE_TRIGGER_PX, row?.folder, sides),
    },
    intent: 'pending', distance: 0, offset: 0, action: 'none', ready: false,
  };
}

/**
 * Null is terminal until a fresh touchstart. Never switch axes or sides mid-gesture.
 *
 * Dragging back toward the origin is not a cancel. The gesture stays alive and `ready` follows the finger:
 * it drops as soon as the preview is back below the trigger, and re-arms when the finger passes the
 * trigger again. Crossing to the other side or the other axis still ends the gesture.
 */
export function stepMailGesture(
  gesture: MailGesture | null,
  touches: ArrayLike<Contact>,
  scrollTop: number,
): MailGesture | null {
  const touch = touches[0];
  if (!gesture || !touch || touches.length !== 1 || touch.identifier !== gesture.start.identifier ||
      scrollTop !== gesture.scrollTop) return null;
  const dx = touch.clientX - gesture.start.clientX;
  const dy = touch.clientY - gesture.start.clientY;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  const detected = detectSwipeIntent(dx, dy);
  // A locked gesture dragged back near its origin keeps its axis lock; only the other axis ends it.
  const retreating = gesture.intent !== 'pending' && detected === 'pending';
  const intent = retreating ? gesture.intent : detected;
  if (gesture.intent !== 'pending' && gesture.intent !== intent) return null;
  if (intent === 'pending') return gesture;

  const horizontal = intent === 'horizontal';
  if (horizontal ? !gesture.threadId : scrollTop !== 0 || (!retreating && dy <= Math.abs(dx) * 1.3)) return null;
  const distance = horizontal ? dx : dy;
  // The side is fixed by the first lock. Travel is measured along it, so the other side reads negative.
  const side = gesture.direction ?? (horizontal && dx < 0 ? -1 : 1);
  const along = distance * side;
  if (along < 0 && !retreating) return null;
  const travel = Math.max(0, along);
  const action = horizontal ? (side > 0 ? gesture.sides.right : gesture.sides.left) : 'refresh';
  if (action === 'none') return null;
  const offset = horizontal ? computeSwipeOffset(side * travel) : computePullOffset(travel);
  const ready = horizontal ? Math.abs(offset) >= SWIPE_TRIGGER_PX : offset >= PULL_TRIGGER_PX;
  return { ...gesture, intent, direction: side, distance, action, offset, ready };
}

/** Release must still match a previously armed preview; touchcancel never calls this. */
export function finishMailGesture(
  gesture: MailGesture | null,
  remainingTouches: number,
  changedTouches: ArrayLike<Contact>,
  scrollTop: number,
): MailGesture | null {
  if (!gesture?.ready || remainingTouches !== 0) return null;
  const end = stepMailGesture(gesture, changedTouches, scrollTop);
  return end?.ready && end.action === gesture.action ? gesture : null;
}
