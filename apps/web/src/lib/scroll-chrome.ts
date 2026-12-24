export const SCROLL_HIDE_TOP_PX = 48;
export const SCROLL_DELTA_HIDE_PX = 18;
export const SCROLL_DELTA_SHOW_PX = 12;
export const SCROLL_MIN_OVERFLOW_PX = 180;
export const SCROLL_NOISE_PX = 4;
/**
 * Fractional/subpixel-rounded `scrollTop` or max samples (e.g. a real 447.33px offset when the
 * integer-rounded `scrollHeight - clientHeight` max is 447) are end-of-list clamping, not an
 * elastic overscroll bounce. Stay well below the 6px bounce covered by the bounce tests, and let
 * the normal delta/hysteresis/noise rules process the clamped movement.
 */
export const SCROLL_LIMIT_TOLERANCE_PX = 1;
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

/** Everything in the shell that suppresses the hidden chrome while it is open or in focus. */
export interface ChromeSuppressors {
  navDrawerOpen: boolean;
  accountMenuOpen: boolean;
  switcherOpen: boolean;
  composeOpen: boolean;
  settingsOpen: boolean;
  /** Quanty as an overlay or sheet. A docked Quanty (a rail beside the list) does not suppress. */
  quantyOverlayOpen: boolean;
  appsOpen: boolean;
  paletteOpen: boolean;
  connectOpen: boolean;
  dialogOpen: boolean;
}

/** True while any suppressor is on, so a hide reported by a module controller must not be applied yet. */
export function chromeSuppressed(s: ChromeSuppressors): boolean {
  return (
    s.navDrawerOpen || s.accountMenuOpen || s.switcherOpen || s.composeOpen || s.settingsOpen ||
    s.quantyOverlayOpen || s.appsOpen || s.paletteOpen || s.connectOpen || s.dialogOpen
  );
}

/**
 * The attribute the shell puts on `.qm-suite`. A hide reported while something suppresses it is held back,
 * so the bars never change under an open sheet.
 */
export function chromeAttribute(reportedHidden: boolean, suppressed: boolean): 'true' | undefined {
  return reportedHidden && !suppressed ? 'true' : undefined;
}

export interface ChromeVisibilityState {
  hidden: boolean;
  epoch: number;
  suppressed: boolean;
}

export function createChromeVisibilityState(suppressed = false): ChromeVisibilityState {
  return { hidden: false, epoch: 0, suppressed };
}

/** A forced reveal is idempotent: it advances the epoch only when the chrome was actually hidden. */
export function forceChromeShown(state: ChromeVisibilityState): ChromeVisibilityState {
  if (!state.hidden) return state;
  return { ...state, hidden: false, epoch: nextChromeEpoch(state.epoch, true) };
}

/**
 * A module can report `hidden` while a suppressor is still on (a sheet was open when the list scrolled,
 * or a close animation had not finished). The attribute holds that hide back. Opening and final closing
 * both consume any pending hide once through this transition, so it can never apply later with no
 * gesture. Switching between nested suppressors keeps `suppressed` true and does not reset anything.
 */
export function syncChromeSuppression(state: ChromeVisibilityState, suppressed: boolean): ChromeVisibilityState {
  if (state.suppressed === suppressed) return state;
  return { ...forceChromeShown(state), suppressed };
}

/** Module scroll reports replace only the reported hide; an unchanged report returns the same state. */
export function reportChromeHidden(state: ChromeVisibilityState, hidden: boolean): ChromeVisibilityState {
  if (state.hidden === hidden) return state;
  return { ...state, hidden };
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
 * - Clamps negative iOS overscroll to 0 and ignores bottom-edge overscroll bounce, while
 *   tolerating subpixel fractional overshoot of an integer rounded max scroll offset.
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
  // A retracting tab bar can shrink the maximum one pixel per frame. Rebase
  // even these tiny clamps: otherwise they coalesce into a false upward pan.
  // Only the incoming DOM measurement can overshoot because of rounding.
  if (state.lastY > limit) {
    return { hidden, lastY, accum: 0, lastToggleAt };
  }
  if (rawScrollTop > limit + SCROLL_LIMIT_TOLERANCE_PX) {
    // Ignore an elastic sample when the current anchor is already valid.
    if (hidden && !state.accum && !state.pending) return state;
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
  // A single fling from the top to the end has no later sample to retry
  // the hide. It cannot be a small direction flip caused by the bar itself.
  const fullFling = state.lastY <= topThreshold && delta >= minOverflow && lastY >= limit - SCROLL_LIMIT_TOLERANCE_PX;
  if (!hidden && reached && movement > 0 && (fullFling || lastToggleAt === undefined || now - lastToggleAt >= cooldownMs)) {
    return { hidden: true, lastY, accum: 0, lastToggleAt: now };
  }
  return { hidden, lastY, accum, lastToggleAt };
}
