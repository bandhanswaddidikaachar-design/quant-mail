import { describe, expect, it } from 'vitest';
import {
  createScrollChromeState,
  mailPaneMode,
  chromeEpochChanged,
  isChromeStale,
  nextChromeEpoch,
  resetScrollChromeState,
  SCROLL_DELTA_HIDE_PX,
  SCROLL_DELTA_SHOW_PX,
  SCROLL_NOISE_PX,
  SCROLL_TOGGLE_COOLDOWN_MS,
  stepScrollChrome,
} from './scroll-chrome';

describe('mailPaneMode', () => {
  it('gives only the foreground phone pane control, even when a hidden pane has a lock', () => {
    const shell = { module: 'mail', readerOpen: false, visible: true, phone: true, locked: false };
    expect(mailPaneMode('list', shell)).toBe('active');
    expect(mailPaneMode('reader', { ...shell, locked: true })).toBe('inactive');
    const reading = { ...shell, readerOpen: true };
    expect(mailPaneMode('list', reading)).toBe('inactive');
    expect(mailPaneMode('reader', reading)).toBe('active');
    expect(mailPaneMode('reader', { ...reading, locked: true })).toBe('locked');
    expect(mailPaneMode('reader', { ...reading, visible: false })).toBe('inactive');
    expect(mailPaneMode('reader', { ...reading, module: 'calendar' })).toBe('inactive');
    expect(mailPaneMode('list', { ...shell, module: 'files' })).toBe('inactive');
    expect(mailPaneMode('list', { ...reading, phone: false })).toBe('desktop');
  });
});

describe('stepScrollChrome', () => {
  it('ignores sub-noise jitter and keeps chrome visible', () => {
    let state = { ...createScrollChromeState(), lastY: 49 };
    for (let i = 1; i <= 10; i += 1) {
      state = stepScrollChrome(state, 49 + i * (SCROLL_NOISE_PX - 1), { now: i * 50 });
    }
    expect(state.hidden).toBe(false);
  });

  it('hides after sustained downward scroll and shows after sustained upward scroll', () => {
    let state = createScrollChromeState();
    state = stepScrollChrome(state, 60, { now: 1000 });
    state = stepScrollChrome(state, 60 + SCROLL_DELTA_HIDE_PX, { now: 1010 });
    expect(state.hidden).toBe(true);

    const afterCooldown = 1010 + SCROLL_TOGGLE_COOLDOWN_MS;
    state = stepScrollChrome(state, 60 + SCROLL_DELTA_HIDE_PX - SCROLL_DELTA_SHOW_PX, {
      now: afterCooldown + 10,
    });
    expect(state.hidden).toBe(false);
  });

  it('reveals immediately on upward scroll but blocks re-hiding inside the cooldown window', () => {
    let state = createScrollChromeState();
    state = stepScrollChrome(state, 40, { now: 500 });
    state = stepScrollChrome(state, 120, { now: 510 });
    expect(state.hidden).toBe(true);

    // Upward scroll reveals immediately.
    state = stepScrollChrome(state, 90, { now: 530 });
    expect(state.hidden).toBe(false);

    // Downward jitter right after reveal must not hide again inside 180ms.
    state = stepScrollChrome(state, 120, { now: 550 });
    expect(state.hidden).toBe(false);

    // After cooldown elapses, sustained downward movement hides again.
    state = stepScrollChrome(state, 140, { now: 730 });
    expect(state.hidden).toBe(true);
  });

  it('keeps the reveal timestamp through multiple subthreshold, reversed and locked samples', () => {
    let state = stepScrollChrome(createScrollChromeState(), 150, { now: 1000 });
    state = stepScrollChrome(state, 130, { now: 1001 });
    for (const [i, y] of [132, 138, 133, 149, 172, 188].entries()) {
      state = stepScrollChrome(state, y, { now: 1010 + i * 20 });
      expect(state).toMatchObject({ hidden: false, lastToggleAt: 1001 });
    }
    state = stepScrollChrome(state, 210, { now: 1120, lockedVisible: true });
    expect(state).toMatchObject({ hidden: false, accum: 0, lastToggleAt: 1001 });
    state = stepScrollChrome(state, 240, { now: 1179 });
    expect(state.hidden).toBe(false);
    state = stepScrollChrome(state, 261, { now: 1001 + SCROLL_TOGGLE_COOLDOWN_MS });
    expect(state.hidden).toBe(true);
  });

  it('coalesces continuous high-resolution movement without counting alternating jitter', () => {
    let state = createScrollChromeState(90);
    for (let i = 0; i < 20; i++) state = stepScrollChrome(state, 90 + (i % 2), { now: 10 * i });
    expect(state.hidden).toBe(false);
    for (let i = 1; i <= 20; i++) state = stepScrollChrome(state, 90 + i, { now: 200 + 10 * i });
    expect(state.hidden).toBe(true);
    for (let i = 1; i <= 12; i++) state = stepScrollChrome(state, 110 - i, { now: 400 + 10 * i });
    expect(state.hidden).toBe(false);
  });

  it('rebases at the actual owner offset and retains the cooldown when an overlay closes', () => {
    const hidden = stepScrollChrome(createScrollChromeState(), 100, { now: 200 });
    const opened = resetScrollChromeState(hidden, 900, 300);
    const closed = resetScrollChromeState(opened, 860, 340);
    expect(closed).toMatchObject({ lastY: 860, lastToggleAt: 300, hidden: false, accum: 0 });
    expect(stepScrollChrome(closed, 861, { now: 600 }).hidden).toBe(false);
    expect(stepScrollChrome(closed, 915, { now: 350 }).hidden).toBe(false);
    expect(resetScrollChromeState(closed, -24).lastY).toBe(0);
    expect(createScrollChromeState(NaN).lastY).toBe(0);
  });

  it('absorbs bottom-edge overscroll bounce without toggling hidden state', () => {
    let state = createScrollChromeState();
    state = stepScrollChrome(state, 300, { maxScrollTop: 400, now: 1000 });
    state = stepScrollChrome(state, 340, { maxScrollTop: 400, now: 1020 });
    expect(state.hidden).toBe(true);

    // Rubber-band past bottom returns same state.
    const bounced = stepScrollChrome(state, 406, { maxScrollTop: 400, now: 1100 });
    expect(bounced).toBe(state);

    // Clamp back to maxScrollTop does not produce a negative delta.
    const clamped = stepScrollChrome(bounced, 400, { maxScrollTop: 400, now: 1130 });
    expect(clamped.hidden).toBe(true);
  });

  it('stays visible when container overflow is below minimum', () => {
    let state = createScrollChromeState();
    state = stepScrollChrome(state, 20, { maxScrollTop: 120, now: 1000 });
    state = stepScrollChrome(state, 100, { maxScrollTop: 120, now: 1040 });
    expect(state.hidden).toBe(false);
  });

  it('forces visible when locked or near top threshold', () => {
    let state = { hidden: true, lastY: 240, accum: 0, lastToggleAt: 0 };
    state = stepScrollChrome(state, 245, { lockedVisible: true, now: 1000 });
    expect(state.hidden).toBe(false);
    expect(state.accum).toBe(0);

    state = { hidden: true, lastY: 240, accum: 0, lastToggleAt: 0 };
    state = stepScrollChrome(state, 20, { now: 1200 });
    expect(state.hidden).toBe(false);
  });
});

describe('reclaimed chrome space', () => {
  it('keeps hidden chrome hidden when hiding itself shrank the overflow below the minimum', () => {
    // 200px of overflow with the chrome shown. Hiding gives back 56px, leaving 144px.
    let state = createScrollChromeState();
    state = stepScrollChrome(state, 60, { maxScrollTop: 200, now: 1000 });
    state = stepScrollChrome(state, 100, { maxScrollTop: 200, now: 1060 });
    expect(state.hidden).toBe(true);
    const after = stepScrollChrome(state, 100, { maxScrollTop: 144, now: 1120 });
    expect(after.hidden).toBe(true);
  });

  it('reveals when the list really became short', () => {
    const hidden = { hidden: true, lastY: 90, accum: 0, lastToggleAt: 0 };
    expect(stepScrollChrome(hidden, 60, { maxScrollTop: 40, now: 1000 }).hidden).toBe(false);
  });

  it('does not read the clamp caused by the grown scrollport as an upward scroll', () => {
    let state = createScrollChromeState();
    state = stepScrollChrome(state, 300, { maxScrollTop: 400, now: 1000 });
    state = stepScrollChrome(state, 400, { maxScrollTop: 400, now: 1060 });
    expect(state.hidden).toBe(true);
    // Hiding grew the scrollport by 56px, so the browser clamps scrollTop from 400 to 344.
    const clamped = stepScrollChrome(state, 344, { maxScrollTop: 344, now: 1100 });
    expect(clamped.hidden).toBe(true);
  });
});

describe('isChromeStale', () => {
  const live = { isConnected: true, clientHeight: 700, scrollHeight: 1400 };
  it('is never stale while the chrome is shown', () => {
    expect(isChromeStale(null, false)).toBe(false);
  });
  it.each([
    ['no scroller was ever seen', null],
    ['the scroller left the page', { ...live, isConnected: false }],
    ['the scroller collapsed', { ...live, clientHeight: 0 }],
    ['the content no longer overflows', { ...live, scrollHeight: 720 }],
  ])('is stale when %s', (_name, scroller) => {
    expect(isChromeStale(scroller, true)).toBe(true);
  });
  it('is not stale for a scroller that still has room to scroll back', () => {
    expect(isChromeStale(live, true)).toBe(false);
  });
  it('counts the reclaimed space at the boundary', () => {
    // overflow 124 + 56 = 180: just enough to have been allowed to hide.
    expect(isChromeStale({ ...live, scrollHeight: 824 }, true)).toBe(false);
    expect(isChromeStale({ ...live, scrollHeight: 823 }, true)).toBe(true);
  });
});

describe('chrome epoch (shell forced reveal)', () => {
  it('advances only when the chrome was hidden', () => {
    expect(nextChromeEpoch(4, true)).toBe(5);
    expect(nextChromeEpoch(4, false)).toBe(4);
  });

  it('asks a controller to rebase only on a real change, and never without a shell', () => {
    expect(chromeEpochChanged(3, 4)).toBe(true);
    expect(chromeEpochChanged(4, 4)).toBe(false);
    expect(chromeEpochChanged(undefined, 4)).toBe(false);
    expect(chromeEpochChanged(3, undefined)).toBe(false);
  });

  it('rebasing after a forced reveal makes the next 335px scroll report a hide again', () => {
    // A long list: the controller hides on scroll down.
    let state = createScrollChromeState();
    state = stepScrollChrome(state, 60, { maxScrollTop: 2900, now: 1000 });
    state = stepScrollChrome(state, 100, { maxScrollTop: 2900, now: 1060 });
    expect(state.hidden).toBe(true);
    // The shell now forces the bars back (a sheet closed). A controller reports only when its flag flips.
    const reports = (prev: typeof state, next: typeof state) => next.hidden !== prev.hidden;
    // Bug: without a rebase the flag is still true, so a further 335px scroll down reports nothing.
    const stale = stepScrollChrome(state, 435, { maxScrollTop: 2900, now: 2000 });
    expect(reports(state, stale)).toBe(false);
    // Fix: rebase at the current offset; the same scroll then reports a real hide.
    const rebased = createScrollChromeState(100);
    const fresh = stepScrollChrome(rebased, 435, { maxScrollTop: 2900, now: 2000 });
    expect(reports(rebased, fresh)).toBe(true);
    expect(fresh.hidden).toBe(true);
    // And scrolling back up reveals again.
    expect(stepScrollChrome(fresh, 300, { maxScrollTop: 2900, now: 2400 }).hidden).toBe(false);
  });
});
