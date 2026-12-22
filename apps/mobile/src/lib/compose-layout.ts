/**
 * Pure layout math for the native composer. No react-native imports so vitest can load it.
 *
 * ComposeRoute owns the bottom gesture inset. The editor measures top and side insets inside
 * its own native modal, and only adds keyboard overlap on iOS (Android uses adjustResize).
 */

/** Minimum touch target edge in points. */
export const MIN_TOUCH_TARGET = 44;

/** Breathing room between the top edge of the usable area and the header controls. */
export const HEADER_GAP = 8;

export type KeyboardStrategy = 'overlap' | 'resize';

/** iOS never resizes the window, so the composer pads itself by the measured keyboard overlap. */
export function composeKeyboardStrategy(platform: string): KeyboardStrategy {
  return platform === 'ios' ? 'overlap' : 'resize';
}

function nonNegative(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** A sheet below the notch reports zero; a full-screen modal reports the actual inset. */
export function composeHeaderTopPadding(insetTop: number): number {
  return Math.ceil(nonNegative(insetTop)) + HEADER_GAP;
}

/** Left/right padding that keeps content out of landscape cutouts and rounded corners. */
export function composeSideInsets(insets: { left: number; right: number }): { left: number; right: number } {
  return { left: Math.ceil(nonNegative(insets.left)), right: Math.ceil(nonNegative(insets.right)) };
}

export interface KeyboardFrame {
  screenY: number;
  height: number;
  width: number;
}

/**
 * Window y of the docked keyboard's top edge, or null when it is hidden, off screen or floating
 * (an iPad floating keyboard is narrower than the window and does not cover the composer).
 */
export function dockedKeyboardTop(
  frame: KeyboardFrame | null | undefined,
  windowWidth: number,
  windowHeight: number,
): number | null {
  if (!frame) return null;
  const { screenY, height, width } = frame;
  if (![screenY, height, width, windowWidth, windowHeight].every((n) => Number.isFinite(n))) return null;
  if (height <= 0 || screenY < 0 || screenY >= windowHeight) return null;
  if (width < windowWidth - 1 || screenY + height < windowHeight - 1) return null;
  return screenY;
}

/**
 * How far the bottom of the composer is hidden by the keyboard. `containerBottom` and `keyboardTop`
 * are both window coordinates (y grows downward). Measuring the container in window space is what
 * makes this correct inside an iOS sheet, where React Native's KeyboardAvoidingView is not: it
 * compares the keyboard with a parent-relative frame and leaves the sheet's top offset uncovered.
 */
export function keyboardOverlap(containerBottom: number, keyboardTop: number | null): number {
  if (keyboardTop === null || !Number.isFinite(keyboardTop) || !Number.isFinite(containerBottom)) return 0;
  return Math.max(0, Math.round(containerBottom - keyboardTop));
}
