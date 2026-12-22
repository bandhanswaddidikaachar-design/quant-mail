import { describe, expect, it } from 'vitest';
import {
  SCROLL_DELTA_HIDE_PX,
  SCROLL_DELTA_SHOW_PX,
  SCROLL_HIDE_TOP_PX,
  createScrollChromeState,
  stepScrollChrome,
} from '../apps/web/src/lib/scroll-chrome.js';

describe('scroll-chrome hysteresis', () => {
  it('stays visible near the top of the list', () => {
    let s = createScrollChromeState();
    s = stepScrollChrome(s, 0);
    expect(s.hidden).toBe(false);
    s = stepScrollChrome(s, SCROLL_HIDE_TOP_PX);
    expect(s.hidden).toBe(false);
  });

  it('ignores tiny jitter under 2px and alternating micro-movements', () => {
    let s = { hidden: false, lastY: 120, accum: 0 };
    s = stepScrollChrome(s, 121);
    expect(s.hidden).toBe(false);
    s = stepScrollChrome(s, 125); // +4
    expect(s.hidden).toBe(false);
    s = stepScrollChrome(s, 122); // -3
    expect(s.hidden).toBe(false);
    s = stepScrollChrome(s, 126); // +4
    expect(s.hidden).toBe(false);
  });

  it('hides after sustained downward scroll past hide threshold', () => {
    let s = stepScrollChrome(createScrollChromeState(), SCROLL_HIDE_TOP_PX);
    expect(s.hidden).toBe(false);
    s = stepScrollChrome(s, SCROLL_HIDE_TOP_PX + SCROLL_DELTA_HIDE_PX - 2);
    expect(s.hidden).toBe(false);
    s = stepScrollChrome(s, SCROLL_HIDE_TOP_PX + SCROLL_DELTA_HIDE_PX + 4);
    expect(s.hidden).toBe(true);
  });

  it('reveals immediately on upward scroll past show threshold', () => {
    let s = stepScrollChrome(createScrollChromeState(), 60);
    s = stepScrollChrome(s, 100);
    expect(s.hidden).toBe(true);
    s = stepScrollChrome(s, 100 - (SCROLL_DELTA_SHOW_PX - 2));
    expect(s.hidden).toBe(true);
    s = stepScrollChrome(s, 100 - (SCROLL_DELTA_SHOW_PX + 2));
    expect(s.hidden).toBe(false);
  });

  it('locks visible when selection, search focus, or overlay is active', () => {
    let s = stepScrollChrome(createScrollChromeState(), 80);
    s = stepScrollChrome(s, 200);
    expect(s.hidden).toBe(true);
    s = stepScrollChrome(s, 260, { lockedVisible: true });
    expect(s.hidden).toBe(false);
    expect(s.accum).toBe(0);
    s = stepScrollChrome(s, 360, { lockedVisible: true });
    expect(s.hidden).toBe(false);
  });

  it('handles negative iOS overscroll gracefully', () => {
    let s = stepScrollChrome(createScrollChromeState(), 80);
    s = stepScrollChrome(s, 150);
    expect(s.hidden).toBe(true);
    s = stepScrollChrome(s, -24);
    expect(s.hidden).toBe(false);
    expect(s.lastY).toBe(0);
  });

  it('supports custom top/hide/show thresholds for landing header', () => {
    let s = stepScrollChrome(createScrollChromeState(), 36, { topThreshold: 36, hideDelta: 14, showDelta: 10 });
    expect(s.hidden).toBe(false);
    s = stepScrollChrome(s, 48, { topThreshold: 36, hideDelta: 14, showDelta: 10 });
    expect(s.hidden).toBe(false);
    s = stepScrollChrome(s, 54, { topThreshold: 36, hideDelta: 14, showDelta: 10 });
    expect(s.hidden).toBe(true);
    s = stepScrollChrome(s, 42, { topThreshold: 36, hideDelta: 14, showDelta: 10 });
    expect(s.hidden).toBe(false);
  });

  it('lets locks and short content override hidden state, including beyond the new max', () => {
    const hidden = stepScrollChrome(createScrollChromeState(), 380, { now: 500, maxScrollTop: 410 });
    expect(hidden.hidden).toBe(true);
    // 40 + the 104px the hidden chrome gave back = 144 < 180, so the list is really too short to hide.
    for (const options of [{ maxScrollTop: 40 }, { maxScrollTop: 400, lockedVisible: true }]) {
      const shown = stepScrollChrome(hidden, 420, { ...options, now: 510 });
      expect(shown).toMatchObject({ hidden: false, lastY: options.maxScrollTop, lastToggleAt: 510, accum: 0 });
      expect(stepScrollChrome(shown, shown.lastY + 30, { now: 540 }).hidden).toBe(false);
    }
    const clamped = stepScrollChrome(hidden, 260, { now: 530, maxScrollTop: 260 });
    expect(clamped).toMatchObject({ hidden: true, lastY: 260, lastToggleAt: 500 });
    expect(stepScrollChrome(clamped, 0, { maxScrollTop: -3 }).lastY).toBe(0);
  });

  it('does not re-hide on the bounce after a forced top reveal', () => {
    let state = stepScrollChrome(createScrollChromeState(), 210, { now: 500 });
    state = stepScrollChrome(state, -15, { now: 501 });
    state = stepScrollChrome(state, 5, { now: 510 });
    state = stepScrollChrome(state, 82, { now: 530 });
    expect(state).toMatchObject({ hidden: false, lastToggleAt: 501 });
    expect(stepScrollChrome(state, 120, { now: 700 }).hidden).toBe(true);
  });

  it('keeps chrome visible on short lists to prevent retract-clamp bounce', () => {
    let s = stepScrollChrome(createScrollChromeState(), 60, { maxScrollTop: 141 });
    expect(s.hidden).toBe(false);
    s = stepScrollChrome(s, 110, { maxScrollTop: 141 });
    expect(s.hidden).toBe(false);
    s = stepScrollChrome(s, 60, { maxScrollTop: 400 });
    s = stepScrollChrome(s, 100, { maxScrollTop: 400 });
    expect(s.hidden).toBe(true);
  });
});
