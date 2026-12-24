import { reportChromeHidden, type ChromeVisibilityState } from './scroll-chrome';

/** Offscreen phone chrome groups that can still receive keyboard focus. */
export const KEYBOARD_CHROME_FOCUS_SELECTOR = '.qm-fab, .qm-pill, .qm-tabbar, .focus-filter-sticky';

/** Minimal element surface, so focus-visible handling can be unit tested without a DOM. */
export interface FocusElementLike {
  matches(selector: string): boolean;
  closest(selector: string): unknown;
}

/**
 * True only while keyboard-visible focus is on (or inside) one of the phone chrome groups.
 * `:focus-visible` keeps pointer/touch activation out of the guard, so taps and mouse clicks
 * still let the chrome retract. Row focus and other content never match the group selector.
 */
export function keyboardChromeFocusHoldsVisible(active: FocusElementLike | null | undefined): boolean {
  if (!active || typeof active.closest !== 'function' || typeof active.matches !== 'function') return false;
  if (!active.closest(KEYBOARD_CHROME_FOCUS_SELECTOR)) return false;
  try {
    return active.matches(':focus-visible');
  } catch {
    return false;
  }
}

/**
 * A scroll controller reported a hide while keyboard-visible focus holds the chrome open.
 * Keep the shell shown, but advance the epoch so the controller rebases at its current offset.
 * Without the epoch change, the controller would stay `hidden: true` behind a visible shell and
 * the next downward scroll after focus leaves could not report a fresh hide.
 */
export function holdChromeForKeyboardFocus(state: ChromeVisibilityState): ChromeVisibilityState {
  return { ...state, hidden: false, epoch: state.epoch + 1 };
}

/**
 * Pure shell transition for a module's chrome report, safe for React state replay. The caller computes
 * `focusHoldsVisible` once at event time, before `setChrome`, so replay never queries changing DOM.
 * Suppressed hides keep their existing held-back semantics; pointer focus never holds.
 */
export function reportChromeHiddenWithFocus(
  state: ChromeVisibilityState,
  hidden: boolean,
  focusHoldsVisible: boolean,
): ChromeVisibilityState {
  if (hidden && !state.suppressed && focusHoldsVisible) {
    return holdChromeForKeyboardFocus(state);
  }
  return reportChromeHidden(state, hidden);
}
