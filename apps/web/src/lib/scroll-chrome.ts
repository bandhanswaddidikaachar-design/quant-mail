export const SCROLL_HIDE_TOP_PX = 48;
export const SCROLL_DELTA_HIDE_PX = 18;
export const SCROLL_DELTA_SHOW_PX = 12;
export const SCROLL_MIN_OVERFLOW_PX = 180;
export const SCROLL_NOISE_PX = 4;
export const SCROLL_TOGGLE_COOLDOWN_MS = 180;

export interface ScrollChromeState {
  hidden: boolean;
  lastY: number;
  accum: number;
  lastToggleAt?: number;
}

export interface ScrollChromeOptions {
  lockedVisible?: boolean;
  topThreshold?: number;
  hideDelta?: number;
  showDelta?: number;
  /** Current container max scroll offset (scrollHeight - clientHeight). Prevents retract-clamp bounce on short lists. */
  maxScrollTop?: number;
  /** Minimum overflow required before hiding chrome when not already hidden. */
  minOverflowToHide?: number;
  /** Ignore sub-pixel/scroll-bounce jitter smaller than this in px. */
  noiseThreshold?: number;
  /** Minimum time in ms after a reveal before chrome may hide again (stops rubber-band flicker). */
  toggleCooldownMs?: number;
  /** Monotonic clock override (ms) for deterministic tests. */
  now?: number;
}

export function createScrollChromeState(): ScrollChromeState {
  return { hidden: false, lastY: 0, accum: 0, lastToggleAt: 0 };
}

/**
 * Hysteresis controller for retracting mobile top/bottom chrome on scroll.
 * - Stays visible near top or when locked (selection mode, search focus, overlays).
 * - Clamps negative iOS overscroll to 0 and ignores bottom-edge overscroll bounce.
 * - Ignores sub-4px noise and requires sustained directional movement before hiding.
 * - Reveals immediately on upward scroll, then enforces a short cooldown before
 *   hiding again so rapid direction flips cannot oscillate the top bar or tab bar.
 */
export function stepScrollChrome(
  state: ScrollChromeState,
  rawScrollTop: number,
  options?: ScrollChromeOptions,
): ScrollChromeState {
  const topThreshold = options?.topThreshold ?? SCROLL_HIDE_TOP_PX;
  const hideDelta = options?.hideDelta ?? SCROLL_DELTA_HIDE_PX;
  const showDelta = options?.showDelta ?? SCROLL_DELTA_SHOW_PX;
  const minOverflow = options?.minOverflowToHide ?? SCROLL_MIN_OVERFLOW_PX;
  const noise = options?.noiseThreshold ?? SCROLL_NOISE_PX;
  const cooldownMs = options?.toggleCooldownMs ?? SCROLL_TOGGLE_COOLDOWN_MS;
  const now = options?.now ?? Date.now();
  const lastToggleAt = state.lastToggleAt ?? 0;
  const scrollTop = Number.isFinite(rawScrollTop) ? Math.max(0, rawScrollTop) : 0;
  const maxScrollTop = options?.maxScrollTop;
  const hasMax =
    typeof maxScrollTop === 'number' &&
    Number.isFinite(maxScrollTop) &&
    maxScrollTop >= 0;

  // Absorb bottom-edge overscroll / rubber-band clamp: never treat the clamp
  // back to maxScrollTop as a reverse scroll that would re-show chrome.
  if (hasMax && scrollTop > maxScrollTop + 1 && scrollTop > state.lastY) {
    return state;
  }

  if (options?.lockedVisible || scrollTop <= topThreshold) {
    return { hidden: false, lastY: scrollTop, accum: 0, lastToggleAt };
  }

  if (!state.hidden && hasMax && maxScrollTop < minOverflow) {
    return { hidden: false, lastY: scrollTop, accum: 0, lastToggleAt };
  }

  const delta = scrollTop - state.lastY;
  if (Math.abs(delta) < noise) {
    return { ...state, lastY: scrollTop };
  }

  if (delta > 0) {
    const accum = state.accum > 0 ? state.accum + delta : delta;
    if (!state.hidden && accum >= hideDelta && now - lastToggleAt >= cooldownMs) {
      return { hidden: true, lastY: scrollTop, accum: 0, lastToggleAt: now };
    }
    return { hidden: state.hidden, lastY: scrollTop, accum };
  }

  const accum = state.accum < 0 ? state.accum + delta : delta;
  if (state.hidden && -accum >= showDelta) {
    return { hidden: false, lastY: scrollTop, accum: 0, lastToggleAt: now };
  }
  return { hidden: state.hidden, lastY: scrollTop, accum };
}
