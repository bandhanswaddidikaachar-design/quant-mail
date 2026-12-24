import { describe, expect, it } from 'vitest';
import {
  HALF_FRACTION, FLICK_VELOCITY, applyHandleAction, clampDragHeight, dragHeight, handleActions, handleValue,
  isDrag, motionPlan, scrimOpacity, settleSnap, shouldGrowForAnswer, snapForKeyboard, snapHeights, toggleSnap,
} from '../apps/mobile/src/lib/quanty-sheet.js';
import {
  MCP_CHECKING, MCP_IDLE, mcpAccessibilityLabel, mcpChipAction, shouldCheckMcp, statusFromError, statusFromManifest,
} from '../apps/mobile/src/lib/quanty-mcp-status.js';

const phone = snapHeights({ windowHeight: 800, insetTop: 47 });

describe('quanty sheet geometry', () => {
  it('half is half the window and full leaves the status bar clear', () => {
    expect(phone.closed).toBe(0);
    expect(phone.half).toBe(Math.round(800 * HALF_FRACTION));
    expect(phone.full).toBe(800 - 47 - 8);
    expect(phone.half).toBeLessThan(phone.full);
  });

  it('survives a zero or broken window height before the first layout', () => {
    for (const windowHeight of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const heights = snapHeights({ windowHeight, insetTop: 40 });
      expect(heights.half).toBeGreaterThan(0);
      expect(heights.full).toBeGreaterThanOrEqual(heights.half);
      expect(Number.isFinite(heights.full)).toBe(true);
    }
    expect(snapHeights({ windowHeight: 800, insetTop: Number.NaN }).full).toBe(792);
  });

  it('leaves a usable scroll area between controls on a short phone', () => {
    const short = snapHeights({ windowHeight: 568, insetTop: 24 });
    expect(short.half).toBe(384);
    expect(short.full).toBe(536);
    expect(settleSnap({ height: short.half, velocityUp: 0, start: 'half' }, short)).toBe('half');
    expect(settleSnap({ height: short.full, velocityUp: 0, start: 'half' }, short)).toBe('full');
  });

  it('half never exceeds full on a short window with a keyboard open', () => {
    const short = snapHeights({ windowHeight: 360, insetTop: 24 });
    expect(short.half).toBeLessThanOrEqual(short.full);
  });
});

describe('quanty sheet dragging', () => {
  it('clamps between 0 and full, with a small rubber band above full', () => {
    expect(clampDragHeight(-30, phone)).toBe(0);
    expect(clampDragHeight(300, phone)).toBe(300);
    expect(clampDragHeight(phone.full, phone)).toBe(phone.full);
    const over = clampDragHeight(phone.full + 400, phone);
    expect(over).toBeGreaterThan(phone.full);
    expect(over).toBeLessThanOrEqual(phone.full + 24);
    expect(clampDragHeight(Number.NaN, phone)).toBe(phone.half);
  });

  it('adds finger travel to the starting snap', () => {
    expect(dragHeight('half', 100, phone)).toBe(phone.half + 100);
    expect(dragHeight('half', -100, phone)).toBe(phone.half - 100);
    expect(dragHeight('full', 500, phone)).toBeLessThanOrEqual(phone.full + 24);
    expect(dragHeight('half', Number.NaN, phone)).toBe(phone.half);
  });

  it('treats small movement as a tap and larger movement as a drag', () => {
    expect(isDrag(0)).toBe(false);
    expect(isDrag(6)).toBe(false);
    expect(isDrag(-6)).toBe(false);
    expect(isDrag(7)).toBe(true);
    expect(isDrag(-40)).toBe(true);
    expect(isDrag(Number.NaN)).toBe(false);
  });
});

describe('quanty sheet settling', () => {
  it('a slow release goes to the nearest snap', () => {
    expect(settleSnap({ height: phone.half + 10, velocityUp: 0, start: 'half' }, phone)).toBe('half');
    expect(settleSnap({ height: phone.full - 10, velocityUp: 0, start: 'half' }, phone)).toBe('full');
    const mid = (phone.half + phone.full) / 2;
    expect(settleSnap({ height: mid + 1, velocityUp: 0, start: 'half' }, phone)).toBe('full');
    expect(settleSnap({ height: mid - 1, velocityUp: 0, start: 'full' }, phone)).toBe('half');
  });

  it('dragging far below half closes it, and a short pull down does not', () => {
    expect(settleSnap({ height: phone.half * 0.5, velocityUp: 0, start: 'half' }, phone)).toBe('closed');
    expect(settleSnap({ height: phone.half * 0.7, velocityUp: 0, start: 'half' }, phone)).toBe('half');
    expect(settleSnap({ height: 0, velocityUp: 0, start: 'full' }, phone)).toBe('closed');
  });

  it('a flick wins over position, one snap at a time', () => {
    expect(settleSnap({ height: phone.half, velocityUp: FLICK_VELOCITY, start: 'half' }, phone)).toBe('full');
    expect(settleSnap({ height: phone.half, velocityUp: FLICK_VELOCITY * 2, start: 'closed' }, phone)).toBe('half');
    expect(settleSnap({ height: phone.half, velocityUp: -FLICK_VELOCITY, start: 'half' }, phone)).toBe('closed');
    expect(settleSnap({ height: phone.full, velocityUp: -FLICK_VELOCITY, start: 'full' }, phone)).toBe('half');
    // Just under the threshold is not a flick.
    expect(settleSnap({ height: phone.half, velocityUp: FLICK_VELOCITY - 0.01, start: 'half' }, phone)).toBe('half');
  });

  it('ignores broken input', () => {
    expect(settleSnap({ height: Number.NaN, velocityUp: Number.NaN, start: 'half' }, phone)).toBe('half');
  });

  it('a tap on the handle toggles half and full only', () => {
    expect(toggleSnap('half')).toBe('full');
    expect(toggleSnap('full')).toBe('half');
    expect(toggleSnap('closed')).toBe('closed');
  });
});

describe('quanty sheet keyboard and answers', () => {
  it('opening the keyboard at half grows to full; it never shrinks or reopens', () => {
    expect(snapForKeyboard('half', true)).toBe('full');
    expect(snapForKeyboard('full', true)).toBe('full');
    expect(snapForKeyboard('half', false)).toBe('half');
    expect(snapForKeyboard('full', false)).toBe('full');
    expect(snapForKeyboard('closed', true)).toBe('closed');
  });

  it('the first answer grows a half sheet once, and never a closed or already grown one', () => {
    expect(shouldGrowForAnswer({ snap: 'half', alreadyGrew: false })).toBe(true);
    expect(shouldGrowForAnswer({ snap: 'half', alreadyGrew: true })).toBe(false);
    expect(shouldGrowForAnswer({ snap: 'full', alreadyGrew: false })).toBe(false);
    expect(shouldGrowForAnswer({ snap: 'closed', alreadyGrew: false })).toBe(false);
  });
});

describe('quanty sheet accessibility and motion', () => {
  it('offers resize and close actions so dragging is never the only way', () => {
    expect(handleActions('half').map((a) => a.name)).toEqual(['expand', 'dismiss']);
    expect(handleActions('full').map((a) => a.name)).toEqual(['collapse', 'dismiss']);
    expect(handleActions('closed')).toEqual([]);
    for (const action of [...handleActions('half'), ...handleActions('full')]) expect(action.label.length).toBeGreaterThan(3);
  });

  it('applies the actions', () => {
    expect(applyHandleAction('half', 'expand')).toBe('full');
    expect(applyHandleAction('full', 'collapse')).toBe('half');
    expect(applyHandleAction('half', 'dismiss')).toBe('closed');
    expect(applyHandleAction('full', 'dismiss')).toBe('closed');
    expect(applyHandleAction('full', 'expand')).toBe('full');
    expect(applyHandleAction('half', 'collapse')).toBe('half');
    expect(applyHandleAction('half', 'unknown')).toBe('half');
  });

  it('speaks the current size', () => {
    expect(handleValue('half')).toContain('Half screen');
    expect(handleValue('full')).toContain('Full screen');
  });

  it('reduced motion jumps with no duration and no spring', () => {
    expect(motionPlan(true, 0, 400)).toEqual({ durationMs: 0, spring: false });
    expect(motionPlan(true, 400, 0)).toEqual({ durationMs: 0, spring: false });
  });

  it('normal motion is bounded and uses a spring only for short moves', () => {
    const long = motionPlan(false, 0, 700);
    expect(long.durationMs).toBeLessThanOrEqual(280);
    expect(long.durationMs).toBeGreaterThanOrEqual(180);
    expect(long.spring).toBe(false);
    expect(motionPlan(false, 400, 440).spring).toBe(true);
    expect(motionPlan(false, Number.NaN, Number.NaN).durationMs).toBeGreaterThanOrEqual(180);
  });

  it('the scrim fades out as the sheet closes', () => {
    expect(scrimOpacity(0, phone)).toBe(0);
    expect(scrimOpacity(phone.half / 2, phone)).toBeCloseTo(0.5);
    expect(scrimOpacity(phone.half, phone)).toBe(1);
    expect(scrimOpacity(phone.full, phone)).toBe(1);
    expect(scrimOpacity(Number.NaN, phone)).toBe(0);
  });
});

describe('quanty connection status', () => {
  it('is reachable only when the public manifest lists tools, and never claims a session connection', () => {
    expect(statusFromManifest({ service: 'quantmail-mcp', tools: [{ name: 'a' }, { name: 'b' }] })).toMatchObject({
      state: 'reachable', tools: 2, label: 'MCP reachable \u00b7 2 tools',
    });
    expect(statusFromManifest({ tools: [{ name: 'a' }] }).label).toBe('MCP reachable \u00b7 1 tool');
    // GET /mcp is public, so no label may say the user's session is connected.
    for (const body of [{ tools: [{}] }, { tools: [{}, {}] }, { tools: [] }]) {
      expect(statusFromManifest(body).label).not.toMatch(/connected/i);
    }
    expect(statusFromManifest({ tools: [] }).state).toBe('unknown');
  });

  it('never invents a connection from a bad body', () => {
    for (const body of [null, undefined, 'ok', 42, [], {}, { tools: 'many' }, { tools: null }]) {
      expect(statusFromManifest(body).state).toBe('unknown');
    }
  });

  it('maps failures to offline, signed-out or unknown', () => {
    expect(statusFromError(new Error('Network request failed')).state).toBe('offline');
    expect(statusFromError({ status: 401 }).state).toBe('signed-out');
    expect(statusFromError({ status: 403 }).state).toBe('signed-out');
    expect(statusFromError({ status: 500 }).state).toBe('unknown');
    expect(statusFromError(null).state).toBe('offline');
  });

  it('checks at most once per open and never while a check is running', () => {
    expect(shouldCheckMcp({ open: true, checkedThisOpen: false, inFlight: false })).toBe(true);
    expect(shouldCheckMcp({ open: true, checkedThisOpen: true, inFlight: false })).toBe(false);
    expect(shouldCheckMcp({ open: true, checkedThisOpen: false, inFlight: true })).toBe(false);
    expect(shouldCheckMcp({ open: false, checkedThisOpen: false, inFlight: false })).toBe(false);
  });

  it('offers a retry or a settings visit only when it can help', () => {
    expect(mcpChipAction(statusFromError(new Error('x')))).toBe('retry');
    expect(mcpChipAction(statusFromManifest({}))).toBe('retry');
    expect(mcpChipAction(statusFromError({ status: 401 }))).toBe('settings');
    expect(mcpChipAction(statusFromManifest({ tools: [{}] }))).toBe('none');
    expect(mcpChipAction(MCP_CHECKING)).toBe('none');
    expect(mcpChipAction(MCP_IDLE)).toBe('none');
  });

  it('describes the status for screen readers without leaking anything else', () => {
    expect(mcpAccessibilityLabel(MCP_CHECKING)).toBe('Checking Quanty connection');
    expect(mcpAccessibilityLabel(statusFromManifest({ tools: [{}] }))).toBe('Quanty connection: MCP reachable \u00b7 1 tool');
    for (const status of [MCP_IDLE, MCP_CHECKING, statusFromError({ status: 401 }), statusFromManifest({ tools: [{}] })]) {
      expect(JSON.stringify(status)).not.toMatch(/key|token|secret|bearer/i);
    }
  });
});
