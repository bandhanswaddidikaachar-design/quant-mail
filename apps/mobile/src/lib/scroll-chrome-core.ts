/** Native counterpart to the web chrome controller. No platform dependencies. */
export const MOBILE_SCROLL_HIDE_TOP_PX = 48;
export const MOBILE_SCROLL_DELTA_HIDE_PX = 18;
export const MOBILE_SCROLL_DELTA_SHOW_PX = 12;
export const MOBILE_SCROLL_MIN_OVERFLOW_PX = 180;
export const MOBILE_SCROLL_NOISE_PX = 4;
export const MOBILE_SCROLL_COOLDOWN_MS = 180;
const CONTINUOUS_SAMPLE_MS = 40;

export interface MobileScrollChromeState {
  hidden: boolean;
  lastY: number;
  accum: number;
  lastToggleAt?: number;
  pending?: number;
  pendingAt?: number;
}

export interface MobileScrollOptions {
  lockedVisible?: boolean;
  contentHeight?: number;
  layoutHeight?: number;
  now?: number;
}

export function createMobileScrollChromeState(offset = 0): MobileScrollChromeState {
  return { hidden: false, lastY: Number.isFinite(offset) ? Math.max(0, offset) : 0, accum: 0 };
}

export function stepMobileScrollChrome(
  state: MobileScrollChromeState,
  rawOffsetY: number,
  options: MobileScrollOptions | boolean = {},
): MobileScrollChromeState {
  const { lockedVisible, contentHeight, layoutHeight, now = Date.now() } =
    typeof options === 'boolean' ? { lockedVisible: options } : options;
  const max = contentHeight === undefined && layoutHeight === undefined ? Infinity
    : layoutHeight && layoutHeight > 0 && Number.isFinite(contentHeight)
      ? Math.max(0, (contentHeight ?? 0) - layoutHeight) : 0;
  const lastY = Number.isFinite(rawOffsetY) ? Math.max(0, Math.min(max, rawOffsetY)) : 0;
  const { hidden, lastToggleAt } = state;
  const reveal = (): MobileScrollChromeState => ({
    ...createMobileScrollChromeState(lastY), lastToggleAt: hidden ? now : lastToggleAt,
  });
  if (lockedVisible || lastY <= MOBILE_SCROLL_HIDE_TOP_PX || max < MOBILE_SCROLL_MIN_OVERFLOW_PX) return reveal();
  // Neither elastic bounce nor content shrinking is a change of scroll direction.
  if (rawOffsetY > max || state.lastY > max) {
    if (hidden && state.lastY <= max && !state.accum && !state.pending) return state;
    return { hidden, lastY, accum: 0, lastToggleAt };
  }
  const delta = lastY - state.lastY;
  if (!delta) return state;
  const pending = state.pending ?? 0;
  const continuous = state.pendingAt !== undefined && now - state.pendingAt <= CONTINUOUS_SAMPLE_MS &&
    Math.sign(pending) === Math.sign(delta);
  const movement = continuous ? pending + delta : delta;
  const advancing = hidden ? movement < 0 : movement > 0;
  const accum = advancing ? state.accum + movement : 0;
  const reached = hidden ? -accum >= MOBILE_SCROLL_DELTA_SHOW_PX : accum >= MOBILE_SCROLL_DELTA_HIDE_PX;
  if (Math.abs(movement) < MOBILE_SCROLL_NOISE_PX && !reached) {
    return { hidden, lastY, accum: state.accum, lastToggleAt, pending: movement, pendingAt: now };
  }
  if (hidden && reached) return reveal();
  if (!hidden && reached && (lastToggleAt === undefined || now - lastToggleAt >= MOBILE_SCROLL_COOLDOWN_MS)) {
    return { hidden: true, lastY, accum: 0, lastToggleAt: now };
  }
  return { hidden, lastY, accum, lastToggleAt };
}
