import { describe, expect, it } from 'vitest';
import {
  createMobileScrollChromeState as start,
  stepMobileScrollChrome as step,
  MOBILE_SCROLL_COOLDOWN_MS,
} from '../apps/mobile/src/lib/scroll-chrome-core.js';

const tall = { contentHeight: 1100, layoutHeight: 600 };
const hidden = step(start(), 150, { ...tall, now: 100 });

describe('native scroll chrome', () => {
  it('requires sustained travel and resets on a direction flip', () => {
    let s = step(start(80), 92, tall);
    expect(s.hidden).toBe(false);
    s = step(s, 85, tall);
    s = step(s, 98, tall);
    expect(s.hidden).toBe(false);
    s = step(s, 103, tall);
    expect(s.hidden).toBe(true);
    expect(step(s, 92, tall).hidden).toBe(true);
    expect(step(s, 91, tall).hidden).toBe(false);
  });

  it('coalesces small pan samples but ignores isolated jitter', () => {
    let pan = start(60);
    let noise = start(60);
    for (let i = 1; i <= 12; i++) {
      pan = step(pan, 60 + i * 2, { ...tall, now: i * 33 });
      noise = step(noise, 60 + i * 2, { ...tall, now: i * 50 });
    }
    expect(pan.hidden).toBe(true);
    expect(noise.hidden).toBe(false);
  });

  it('reveals immediately but blocks rapid retraction', () => {
    const up = step(hidden, 132, { ...tall, now: 110 });
    expect(up.hidden).toBe(false);
    const down = step(up, 190, { ...tall, now: 120 });
    expect(down.hidden).toBe(false);
    expect(step(down, 210, { ...tall, now: 110 + MOBILE_SCROLL_COOLDOWN_MS }).hidden).toBe(true);
  });

  it('clamps negative overscroll, nonfinite offsets, and bottom bounce', () => {
    expect(step(hidden, -100, tall)).toMatchObject(start());
    expect(step(hidden, NaN, tall)).toMatchObject(start());
    expect(step(hidden, 48, tall).hidden).toBe(false);
    const bottom = step(hidden, 500, tall);
    expect(step(step(bottom, 570, tall), 500, tall).hidden).toBe(true);
    expect(step(start(480), 560, tall).hidden).toBe(false);
    expect(step(bottom, 300, { ...tall, contentHeight: 900 }).hidden).toBe(true);
  });

  it('reveals on short content, including an unmeasured viewport', () => {
    expect(step(hidden, 170, { ...tall, contentHeight: 779 }).hidden).toBe(false);
    expect(step(hidden, 200, { ...tall, layoutHeight: 0 }).hidden).toBe(false);
    expect(step(start(), 150, { ...tall, contentHeight: 780 }).hidden).toBe(true);
  });

  it('rebases under lock instead of replaying movement after unlock', () => {
    const locked = step(hidden, 400, { ...tall, lockedVisible: true, now: 200 });
    expect(locked).toMatchObject(start(400));
    expect(step(locked, 405, { ...tall, now: 500 }).hidden).toBe(false);
  });
});
