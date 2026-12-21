export const SCROLL_HIDE_TOP_PX = 48;
export const SCROLL_DELTA_HIDE_PX = 18;
export const SCROLL_DELTA_SHOW_PX = 12;
export const SCROLL_MIN_OVERFLOW_PX = 180;

export interface ScrollChromeState {
  hidden: boolean;
  lastY: number;
  accum: number;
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
}

export function createScrollChromeState(): ScrollChromeState {
  return { hidden: false, lastY: 0, accum: 0 };
}

/**
 * Hysteresis controller for retracting mobile top/bottom chrome on scroll.
 * - Stays visible near top or when locked (selection mode, search focus, overlays).
 * - Clamps negative iOS overscroll to 0.
 * - Ignores sub-2px noise and requires sustained directional movement before toggling.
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
  const scrollTop = Number.isFinite(rawScrollTop) ? Math.max(0, rawScrollTop) : 0;

  if (options?.lockedVisible || scrollTop <= topThreshold) {
    return { hidden: false, lastY: scrollTop, accum: 0 };
  }

  if (
    !state.hidden &&
    typeof options?.maxScrollTop === 'number' &&
    Number.isFinite(options.maxScrollTop) &&
    options.maxScrollTop < minOverflow
  ) {
    return { hidden: false, lastY: scrollTop, accum: 0 };
  }

  const delta = scrollTop - state.lastY;
  if (Math.abs(delta) < 2) {
    return state;
  }

  if (delta > 0) {
    const accum = state.accum > 0 ? state.accum + delta : delta;
    if (!state.hidden && accum >= hideDelta) {
      return { hidden: true, lastY: scrollTop, accum: 0 };
    }
    return { hidden: state.hidden, lastY: scrollTop, accum };
  }

  const accum = state.accum < 0 ? state.accum + delta : delta;
  if (state.hidden && -accum >= showDelta) {
    return { hidden: false, lastY: scrollTop, accum: 0 };
  }
  return { hidden: state.hidden, lastY: scrollTop, accum };
}
