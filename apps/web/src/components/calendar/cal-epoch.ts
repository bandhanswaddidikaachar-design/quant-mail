/**
 * Calendar's rebase when the suite shell force-shows the phone chrome. Kept free of React so it can be tested.
 *
 * The shell bumps `chromeEpoch` (web-6, Wave 67) each time it forces hidden bars back to shown (a sheet or
 * dialog closed, the module changed). Calendar keeps its own scroll-controller state, so without a rebase it
 * can still say `hidden: true` while the bars are visible, and scrolling down then reports no change, so the
 * bars never hide again until one scroll up and down.
 */
import { chromeEpochChanged, type ScrollChromeState } from '@/lib/scroll-chrome';

export interface EpochRebase {
  state: ScrollChromeState;
  seen: number | undefined;
}

/**
 * Call when `chromeEpoch` may have changed. Returns the same `state` object when it did not, so a plain
 * re-render never resets a scroll in progress. When the epoch moves to a different number the state becomes
 * "shown", with the pending movement cleared.
 *
 * It keeps `lastY`. The sheet that just closed did not move the list, so the last sample is still the real
 * position. Rebasing to offset 0 instead would make the next sample (for example 300 -> 280, an upward
 * scroll) look like a 280px move down and hide the bars on an upward scroll.
 *
 * Nothing is reported: the shell is already shown.
 */
export function rebaseOnEpoch(state: ScrollChromeState, seen: number | undefined, current: number | undefined): EpochRebase {
  if (!chromeEpochChanged(seen, current)) return { state, seen: current };
  const { pending: _pending, pendingAt: _pendingAt, ...rest } = state;
  return { state: { ...rest, hidden: false, accum: 0 }, seen: current };
}
