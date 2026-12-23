import { describe, expect, it } from 'vitest';
import {
  CLOSE_SHARE,
  FLICK_VELOCITY,
  FULL_TOP_GAP,
  SHEET_QUERY,
  TAP_SLOP_PX,
  deriveMcpStatus,
  dragHeight,
  effectiveSnap,
  handleKeyTarget,
  handleLabel,
  handleValueText,
  keyboardIsOpen,
  releaseVelocity,
  resolveRelease,
  sheetFrame,
  sheetHeight,
  snapAfterTurns,
  toolCountOf,
  withRelease,
} from './sheet';

const VH = 800;

describe('sheet heights', () => {
  it('half is 50% of the visible viewport and full leaves a 12px gap', () => {
    expect(sheetHeight('closed', VH)).toBe(0);
    expect(sheetHeight('half', VH)).toBe(400);
    expect(sheetHeight('full', VH)).toBe(VH - FULL_TOP_GAP);
  });

  it('never returns a full state shorter than half, even on a tiny viewport', () => {
    for (const vh of [0, 10, 20, 24, 30, 100]) {
      expect(sheetHeight('full', vh)).toBeGreaterThanOrEqual(sheetHeight('half', vh));
    }
  });

  it('treats a negative or zero viewport as no height', () => {
    expect(sheetHeight('half', -50)).toBe(0);
    expect(sheetHeight('full', 0)).toBe(0);
  });

  it('uses the 767px breakpoint of the stylesheets', () => {
    expect(SHEET_QUERY).toBe('(max-width: 767px)');
  });
});

describe('drag release', () => {
  const release = (from: 'half' | 'full', dragPx: number, velocity = 0) => resolveRelease({ from, dragPx, velocity, viewportH: VH });

  it('a tap or tiny movement keeps the state', () => {
    expect(release('half', 0)).toBe('half');
    expect(release('full', TAP_SLOP_PX - 1)).toBe('full');
    expect(release('half', -(TAP_SLOP_PX - 1))).toBe('half');
  });

  it('a slow drag snaps to the nearest state (midpoint between half and full is a 194px drag at 800px)', () => {
    expect(release('half', -250)).toBe('full');
    expect(release('half', -190)).toBe('half');
    expect(release('half', -60)).toBe('half');
    expect(release('full', 250)).toBe('half');
    expect(release('full', 190)).toBe('full');
    expect(release('full', 40)).toBe('full');
  });

  it('dragging the half sheet below half of its height closes it', () => {
    expect(release('half', 400 * CLOSE_SHARE + 1)).toBe('closed');
    expect(release('half', 400 * CLOSE_SHARE - 1)).toBe('half');
  });

  it('dragging the full sheet far down lands on half or closed by distance, not past it', () => {
    expect(release('full', 300)).toBe('half');
    expect(release('full', 700)).toBe('closed');
  });

  it('a fast flick decides the direction, regardless of distance', () => {
    expect(release('half', 20, FLICK_VELOCITY)).toBe('closed');
    expect(release('full', 20, FLICK_VELOCITY)).toBe('half');
    expect(release('half', -20, -FLICK_VELOCITY)).toBe('full');
    expect(release('full', -20, -FLICK_VELOCITY)).toBe('full');
  });

  it('a flick just under the threshold falls back to the distance rule', () => {
    expect(release('half', 30, FLICK_VELOCITY - 0.01)).toBe('half');
  });

  it('ignores non-finite input and an unknown viewport', () => {
    expect(release('half', Number.NaN, 0)).toBe('half');
    expect(release('full', 200, Number.POSITIVE_INFINITY)).toBe('full');
    expect(resolveRelease({ from: 'half', dragPx: 300, velocity: 0, viewportH: 0 })).toBe('half');
  });
});

describe('live drag height', () => {
  it('follows the finger and clamps to 0 and full', () => {
    expect(dragHeight('half', 0, VH)).toBe(400);
    expect(dragHeight('half', 100, VH)).toBe(300);
    expect(dragHeight('half', -100, VH)).toBe(500);
    expect(dragHeight('half', -5000, VH)).toBe(sheetHeight('full', VH));
    expect(dragHeight('full', 5000, VH)).toBe(0);
    expect(dragHeight('full', Number.NaN, VH)).toBe(sheetHeight('full', VH));
  });
});

describe('keyboard', () => {
  it('the half state shows as full while the keyboard is open, without changing the chosen state', () => {
    expect(effectiveSnap('half', true)).toBe('full');
    expect(effectiveSnap('half', false)).toBe('half');
    expect(effectiveSnap('full', true)).toBe('full');
    expect(effectiveSnap('closed', true)).toBe('closed');
  });

  it('detects a keyboard from the visual viewport shrinking by more than 120px', () => {
    expect(keyboardIsOpen(800, 800)).toBe(false);
    expect(keyboardIsOpen(800, 700)).toBe(false);
    expect(keyboardIsOpen(800, 480)).toBe(true);
    expect(keyboardIsOpen(0, 480)).toBe(false);
    expect(keyboardIsOpen(800, 0)).toBe(false);
  });
});

describe('handle keyboard and labels', () => {
  it('Enter and Space toggle half and full', () => {
    for (const key of ['Enter', ' ', 'Spacebar']) {
      expect(handleKeyTarget(key, 'half'), key).toBe('full');
      expect(handleKeyTarget(key, 'full'), key).toBe('half');
    }
  });

  it('arrows move one state and do nothing at the ends', () => {
    expect(handleKeyTarget('ArrowUp', 'half')).toBe('full');
    expect(handleKeyTarget('ArrowUp', 'full')).toBeNull();
    expect(handleKeyTarget('ArrowDown', 'full')).toBe('half');
    expect(handleKeyTarget('ArrowDown', 'half')).toBeNull();
  });

  it('other keys, including Escape, are left to the dialog', () => {
    for (const key of ['Escape', 'Tab', 'a', 'Home']) expect(handleKeyTarget(key, 'half'), key).toBeNull();
  });

  it('names the action the handle will take', () => {
    expect(handleLabel('half')).toBe('Expand Quanty');
    expect(handleLabel('full')).toBe('Collapse Quanty');
    expect(handleValueText('half')).toBe('Half screen');
    expect(handleValueText('full')).toBe('Full screen');
  });
});

describe('growing for an answer', () => {
  const answer = { role: 'assistant' };
  it('grows from half to full when a new real answer arrives', () => {
    expect(snapAfterTurns('half', 1, 2, answer)).toBe('full');
  });

  it('does not grow for errors, Stop notes, user turns, an unchanged count or when already full', () => {
    expect(snapAfterTurns('half', 1, 2, { role: 'assistant', error: true })).toBe('half');
    expect(snapAfterTurns('half', 1, 2, { role: 'user' })).toBe('half');
    expect(snapAfterTurns('half', 2, 2, answer)).toBe('half');
    expect(snapAfterTurns('half', 3, 2, answer)).toBe('half');
    expect(snapAfterTurns('half', 1, 2, undefined)).toBe('half');
    expect(snapAfterTurns('full', 1, 2, answer)).toBe('full');
  });
});

describe('release velocity', () => {
  it('is zero without enough samples', () => {
    expect(releaseVelocity([])).toBe(0);
    expect(releaseVelocity([{ y: 10, t: 0 }])).toBe(0);
  });

  it('is positive for a downward swipe and negative for an upward one', () => {
    expect(releaseVelocity([{ y: 0, t: 0 }, { y: 30, t: 50 }])).toBeCloseTo(0.6);
    expect(releaseVelocity([{ y: 100, t: 0 }, { y: 40, t: 60 }])).toBeCloseTo(-1);
  });

  it('only looks at the last 100ms, so a pause before lifting reads as no flick', () => {
    const samples = [{ y: 0, t: 0 }, { y: 200, t: 40 }, { y: 200, t: 400 }, { y: 201, t: 450 }];
    expect(Math.abs(releaseVelocity(samples))).toBeLessThan(FLICK_VELOCITY);
  });

  it('ignores identical or reversed timestamps and non-finite values', () => {
    expect(releaseVelocity([{ y: 0, t: 5 }, { y: 90, t: 5 }])).toBe(0);
    expect(releaseVelocity([{ y: 0, t: 9 }, { y: 90, t: 5 }])).toBe(0);
    expect(releaseVelocity([{ y: 0, t: 0 }, { y: Number.NaN, t: 40 }])).toBe(0);
  });
});

describe('visible-area frame (#493: keyboard and browser chrome)', () => {
  it('covers exactly the visible area, so the sheet bottom is the visible bottom', () => {
    // Layout viewport 844 tall, keyboard open: the visible area is 500 tall and starts 40px down.
    const frame = sheetFrame({ top: 40, height: 500 });
    expect(frame).toEqual({ top: 40, height: 500 });
    // Bottom of the overlay in layout coordinates is top + height, which must equal the visible bottom (540),
    // not the layout bottom (844) that `inset: 0` would give.
    expect(frame.top + frame.height).toBe(540);
    expect(frame.top + frame.height).toBeLessThan(844);
  });

  it('rounds, clamps negatives and ignores non-finite values', () => {
    expect(sheetFrame({ top: 12.6, height: 499.5 })).toEqual({ top: 13, height: 500 });
    expect(sheetFrame({ top: -30, height: 400 })).toEqual({ top: 0, height: 400 });
    expect(sheetFrame({ top: Number.NaN, height: Number.POSITIVE_INFINITY })).toEqual({ top: 0, height: 0 });
  });

  it('a sheet sized from the frame height never extends past the visible bottom', () => {
    const frame = sheetFrame({ top: 40, height: 500 });
    for (const snap of ['half', 'full'] as const) {
      expect(frame.top + sheetHeight(snap, frame.height)).toBeLessThanOrEqual(frame.top + frame.height);
    }
  });
});

describe('release sample (#493: pointerup)', () => {
  it('appends the pointerup position and time as the last sample', () => {
    expect(withRelease([{ y: 0, t: 0 }], 40, 30)).toEqual([{ y: 0, t: 0 }, { y: 40, t: 30 }]);
  });

  it('a fast move followed by a pause before lifting is not a flick', () => {
    const moves = [{ y: 0, t: 0 }, { y: 120, t: 40 }];
    // Without the release sample the last two move samples read as 3 px/ms: a stale flick that would dismiss.
    expect(Math.abs(releaseVelocity(moves))).toBeGreaterThanOrEqual(FLICK_VELOCITY);
    // The finger then rests 300ms and lifts at the same spot.
    const released = withRelease(moves, 120, 340);
    expect(Math.abs(releaseVelocity(released))).toBeLessThan(FLICK_VELOCITY);
    expect(resolveRelease({ from: 'half', dragPx: 120, velocity: releaseVelocity(released), viewportH: VH })).toBe('half');
  });

  it('a fast move that lifts right away is still a flick', () => {
    const released = withRelease([{ y: 0, t: 0 }, { y: 100, t: 40 }], 130, 60);
    expect(releaseVelocity(released)).toBeGreaterThanOrEqual(FLICK_VELOCITY);
    expect(resolveRelease({ from: 'half', dragPx: 130, velocity: releaseVelocity(released), viewportH: VH })).toBe('closed');
  });

  it('ignores a non-finite release and keeps the samples untouched', () => {
    const moves = [{ y: 0, t: 0 }, { y: 50, t: 20 }];
    expect(withRelease(moves, Number.NaN, 30)).toEqual(moves);
    expect(withRelease(moves, 60, Number.NaN)).toEqual(moves);
    expect(withRelease(moves, 60, 30)).not.toBe(moves);
  });
});

describe('MCP status', () => {
  it('reads Checking until a probe finishes, whatever else is set', () => {
    expect(deriveMcpStatus({ phase: 'idle' }).kind).toBe('checking');
    expect(deriveMcpStatus({ phase: 'loading', ok: true, toolCount: 9 }).kind).toBe('checking');
  });

  it('reads Connected only for a successful call that returned tools', () => {
    expect(deriveMcpStatus({ phase: 'done', ok: true, toolCount: 11 })).toEqual({ kind: 'connected', label: 'Connected \u00b7 11 tools' });
    expect(deriveMcpStatus({ phase: 'done', ok: true, toolCount: 1 }).label).toBe('Connected \u00b7 1 tool');
  });

  it.each([
    [{ phase: 'done' as const, ok: false, toolCount: 11 }],
    [{ phase: 'done' as const, ok: true, toolCount: 0 }],
    [{ phase: 'done' as const, ok: true }],
    [{ phase: 'done' as const, ok: true, toolCount: -2 }],
    [{ phase: 'done' as const, ok: true, toolCount: 2.5 }],
    [{ phase: 'done' as const, ok: true, toolCount: Number.NaN }],
    [{ phase: 'done' as const }],
  ])('never reads Connected for %j', (probe) => {
    expect(deriveMcpStatus(probe)).toEqual({ kind: 'not-connected', label: 'Not connected' });
  });

  it('counts tools without trusting the result shape', () => {
    expect(toolCountOf({ tools: [{}, {}, {}] })).toBe(3);
    for (const bad of [undefined, null, 'x', 5, {}, { tools: 'many' }, { tools: { length: 4 } }]) {
      expect(toolCountOf(bad), JSON.stringify(bad)).toBe(0);
    }
  });
});
