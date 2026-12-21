import { describe, expect, it } from 'vitest';
import {
  createScrollChromeState,
  SCROLL_DELTA_HIDE_PX,
  SCROLL_DELTA_SHOW_PX,
  SCROLL_NOISE_PX,
  SCROLL_TOGGLE_COOLDOWN_MS,
  stepScrollChrome,
} from './scroll-chrome';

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
