export const SCROLL_HIDE_TOP_PX = 48;
export const SCROLL_DELTA_HIDE_PX = 18;
export const SCROLL_DELTA_SHOW_PX = 12;
export const SCROLL_MIN_OVERFLOW_PX = 180;
export const SCROLL_NOISE_PX = 4;
export const SCROLL_TOGGLE_COOLDOWN_MS = 180;
/**
 * Space a hidden phone tab bar (56px) hands back to the scroller. The phone top bar no longer exists
 * (Wave 66), so only the tab bar collapses. Hiding it grows the scrollport by this much, so overflow
 * measured while hidden is this much smaller. shell/chrome-layout.test.ts ties this to --tabbar-h.
 */
export const SCROLL_RECLAIM_PX = 56;
// Coalesce sub-noise samples from the same pan (including 30 Hz devices), not isolated jitter.
const CONTINUOUS_SAMPLE_MS = 40;

/**
 * The suite shell shows the chrome by force: a sheet, dialog, drawer or module change closes over a list.
 * The module scroll controllers each keep their own `hidden` flag. If one still says hidden after the shell
 * forced the bars back, the next scroll down changes nothing (next.hidden equals prev.hidden) and the bars
 * never hide again until one scroll up and down. The shell therefore counts every forced reveal in an
 * epoch (SuiteAppProps.chromeEpoch) and each controller rebases when it changes.
 *
 * Returns the next epoch: it advances only when the chrome was actually hidden, so an ordinary re-render
 * of the shell never resets a controller in the middle of a scroll.
 */
export function nextChromeEpoch(epoch: number, wasHidden: boolean): number {
  return wasHidden ? epoch + 1 : epoch;
}

/** True when a controller must rebase because the shell forced the chrome back. Undefined means no shell. */
export function chromeEpochChanged(seen: number | undefined, current: number | undefined): boolean {
  return current !== undefined && seen !== undefined && current !== seen;
}

export interface ScrollChromeState {
  hidden: boolean;
  lastY: number;
  accum: number;
  lastToggleAt?: number;
  pending?: number;
  pendingAt?: number;
}

export interface ScrollChromeOptions {
  lockedVisible?: boolean;
  topThreshold?: number;
  hideDelta?: number;
  showDelta?: number;
  /** Current container max scroll offset (scrollHeight - clientHeight). Prevents retract-clamp bounce on short lists. */
  maxScrollTop?: number;
  /** Below this overflow the chrome is always visible. */
  minOverflowToHide?: number;
  /** Ignore sub-pixel/scroll-bounce jitter smaller than this in px. */
  noiseThreshold?: number;
  /** Minimum time in ms after a reveal before chrome may hide again (stops rubber-band flicker). */
  toggleCooldownMs?: number;
  /** Monotonic clock override (ms) for deterministic tests. */
  now?: number;
  /** Scrollport growth while the chrome is hidden. Defaults to SCROLL_RECLAIM_PX. */
  reclaimPx?: number;
}

/**
 * True when hidden chrome has no scroller left that could bring it back: the last scroller is gone,
 * collapsed, or no longer overflows enough (counting the space the hidden chrome gave back).
 */
export function isChromeStale(
  scroller: { isConnected: boolean; clientHeight: number; scrollHeight: number } | null,
  hidden: boolean,
  reclaimPx = SCROLL_RECLAIM_PX,
  minOverflow = SCROLL_MIN_OVERFLOW_PX,
): boolean {
  if (!hidden) return false;
  if (!scroller || !scroller.isConnected || scroller.clientHeight <= 0) return true;
  return scroller.scrollHeight - scroller.clientHeight + reclaimPx < minOverflow;
}

/** Only the foreground phone pane reports chrome changes. Split panes still accept touch input. */
export function mailPaneMode(
  pane: 'list' | 'reader',
  shell: { module?: string; readerOpen: boolean; visible: boolean; phone: boolean; locked: boolean },
): 'inactive' | 'desktop' | 'locked' | 'active' {
  if (!shell.visible || shell.module !== 'mail') return 'inactive';
  if (!shell.phone) return shell.locked ? 'inactive' : 'desktop';
  if (shell.readerOpen !== (pane === 'reader')) return 'inactive';
  return shell.locked ? 'locked' : 'active';
}

export function createScrollChromeState(offset = 0): ScrollChromeState {
  return { hidden: false, lastY: Number.isFinite(offset) ? Math.max(0, offset) : 0, accum: 0 };
}

/** Rebase a changed scroll owner or lock at its real position, without losing a reveal cooldown. */
export function resetScrollChromeState(
  state: ScrollChromeState,
  offset: number,
  now = Date.now(),
): ScrollChromeState {
  return { ...createScrollChromeState(offset), lastToggleAt: state.hidden ? now : state.lastToggleAt };
}

/**
 * Hysteresis controller for retracting mobile top/bottom chrome on scroll.
 * - Stays visible near top or when locked (selection mode, search focus, overlays).
 * - Clamps negative iOS overscroll to 0 and ignores bottom-edge overscroll bounce.
 * - Coalesces continuous small deltas but ignores isolated jitter.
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
  const reclaim = options?.reclaimPx ?? SCROLL_RECLAIM_PX;
  const noise = options?.noiseThreshold ?? SCROLL_NOISE_PX;
  const cooldownMs = options?.toggleCooldownMs ?? SCROLL_TOGGLE_COOLDOWN_MS;
  const now = options?.now ?? Date.now();
  const { hidden, lastToggleAt } = state;
  const max = options?.maxScrollTop;
  const limit = max !== undefined && Number.isFinite(max) ? Math.max(0, max) : Infinity;
  const lastY = Number.isFinite(rawScrollTop) ? Math.min(limit, Math.max(0, rawScrollTop)) : 0;

  // A lock, top bounce or newly short list must reveal even during elastic overscroll.
  // Hidden chrome already gave its space back, so the same list measures `reclaim` shorter.
  if (options?.lockedVisible || lastY <= topThreshold || limit + (hidden ? reclaim : 0) < minOverflow) {
    return resetScrollChromeState(state, lastY, now);
  }
  if (rawScrollTop > limit || state.lastY > limit) {
    // Ignore an elastic sample when the current anchor is already valid. Never
    // interpret a reduced content height as movement in the opposite direction.
    if (hidden && state.lastY <= limit && !state.accum && !state.pending) return state;
    return { hidden, lastY, accum: 0, lastToggleAt };
  }

  const delta = lastY - state.lastY;
  if (delta === 0) return state;
  // Never subtract the tail of a downward pan from the first upward samples (or vice versa).
  const pending = state.pending ?? 0;
  const continuous = state.pendingAt !== undefined && now - state.pendingAt <= CONTINUOUS_SAMPLE_MS &&
    Math.sign(pending) === Math.sign(delta);
  const movement = continuous ? pending + delta : delta;
  const advancing = hidden ? movement < 0 : movement > 0;
  const accum = advancing ? state.accum + movement : 0;
  const reached = hidden ? -accum >= showDelta : accum >= hideDelta;
  if (Math.abs(movement) < noise && !reached) {
    return { hidden, lastY, accum: state.accum, lastToggleAt, pending: movement, pendingAt: now };
  }

  if (hidden && reached) return resetScrollChromeState(state, lastY, now);
  if (!hidden && reached && movement > 0 && (lastToggleAt === undefined || now - lastToggleAt >= cooldownMs)) {
    return { hidden: true, lastY, accum: 0, lastToggleAt: now };
  }
  return { hidden, lastY, accum, lastToggleAt };
}
