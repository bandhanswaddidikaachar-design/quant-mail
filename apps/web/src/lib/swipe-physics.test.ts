import { describe, expect, it } from 'vitest';
import {
  PULL_MAX_PX,
  PULL_TRIGGER_PX,
  SWIPE_MAX_PX,
  SWIPE_TRIGGER_PX,
  computePullOffset,
  computeSwipeOffset,
  detectSwipeIntent,
  finishMailGesture,
  resolveSwipeAction,
  resolveSwipePreferences,
  startMailGesture,
  stepMailGesture,
} from './swipe-physics';

describe('swipe-physics', () => {
  it('waits until movement exceeds lock threshold', () => {
    expect(detectSwipeIntent(4, 3)).toBe('pending');
    expect(detectSwipeIntent(-11, 8)).toBe('pending');
  });

  it('locks horizontal swipes and yields vertical scrolling', () => {
    expect(detectSwipeIntent(24, 6)).toBe('horizontal');
    expect(detectSwipeIntent(-30, 10)).toBe('horizontal');
    expect(detectSwipeIntent(10, 24)).toBe('vertical');
    expect(detectSwipeIntent(16, 16)).toBe('vertical');
  });

  it('applies damped resistance past threshold and clamps at SWIPE_MAX_PX', () => {
    expect(computeSwipeOffset(0)).toBe(0);
    expect(computeSwipeOffset(50)).toBe(50);
    expect(computeSwipeOffset(-50)).toBe(-50);
    expect(computeSwipeOffset(SWIPE_TRIGGER_PX + 40)).toBeGreaterThan(SWIPE_TRIGGER_PX);
    expect(computeSwipeOffset(SWIPE_TRIGGER_PX + 40)).toBeLessThan(SWIPE_TRIGGER_PX + 40);
    expect(computeSwipeOffset(999)).toBe(SWIPE_MAX_PX);
    expect(computeSwipeOffset(-999)).toBe(-SWIPE_MAX_PX);
  });

  it('computes bounded pull-to-refresh offsets', () => {
    expect(computePullOffset(-20)).toBe(0);
    expect(computePullOffset(0)).toBe(0);
    expect(computePullOffset(40)).toBeGreaterThan(20);
    expect(computePullOffset(500)).toBe(PULL_MAX_PX);
  });

  it('resolves right swipe to read toggle and left swipe to archive or trash', () => {
    expect(resolveSwipeAction(40, 'INBOX')).toBe('none');
    expect(resolveSwipeAction(-40, 'INBOX')).toBe('none');
    expect(resolveSwipeAction(SWIPE_TRIGGER_PX, 'INBOX')).toBe('read');
    expect(resolveSwipeAction(-SWIPE_TRIGGER_PX, 'INBOX')).toBe('archive');
    expect(resolveSwipeAction(-SWIPE_TRIGGER_PX, 'ARCHIVE')).toBe('trash');
    expect(resolveSwipeAction(-SWIPE_TRIGGER_PX, 'TRASH')).toBe('trash');
    expect(resolveSwipeAction(-SWIPE_TRIGGER_PX, 'SPAM')).toBe('trash');
  });

  it('uses the primary legacy action, including disabled sides, unless explicitly overridden', () => {
    expect(resolveSwipePreferences()).toEqual({ left: 'archive', right: 'read' });
    expect(resolveSwipePreferences({ swipeActions: { left: ['trash', 'archive'], right: 'markRead' } }))
      .toEqual({ left: 'trash', right: 'read' });
    expect(resolveSwipePreferences({ swipeActions: { left: 'star', right: ['mark_unread'] } }))
      .toEqual({ left: 'flag', right: 'read' });
    for (const left of [[], '', 'none', 'disabled', ['none', 'trash'], 'pin', 'unknown']) {
      expect(resolveSwipePreferences({ swipeActions: { left } }).left).toBe('none');
    }
    expect(resolveSwipePreferences({ swipeLeft: 'none', swipeRight: 'flag', swipeActions: { left: 'trash', right: [] } }))
      .toEqual({ left: 'none', right: 'flag' });
  });

  it('never substitutes trash for a configured archive or moves to the current folder', () => {
    const sides = resolveSwipePreferences({ swipeRight: 'delete' });
    expect(resolveSwipeAction(-100, 'ARCHIVE', sides)).toBe('none');
    expect(resolveSwipeAction(-100, 'SPAM', sides)).toBe('archive');
    expect(resolveSwipeAction(100, 'TRASH', sides)).toBe('none');
    expect(resolveSwipeAction(100, 'SPAM', sides)).toBe('trash');
    expect(resolveSwipeAction(-100, 'DRAFTS', sides)).toBe('none');
  });
});

describe('mail touch arbitration', () => {
  const point = (clientX: number, clientY: number, identifier = 7) => ({ clientX, clientY, identifier });
  const row = { threadId: 'row', folder: 'INBOX' };
  const start = startMailGesture([point(0, 0)], 0, resolveSwipePreferences(), row);
  const armed = stepMailGesture(start, [point(-100, 0)], 0);

  it.each(['archive', 'delete', 'flag', 'read', 'move', 'snooze'] as const)('previews and commits the same %s action on either side', (pref) => {
    const sides = resolveSwipePreferences({ swipeLeft: pref, swipeRight: pref });
    const initial = startMailGesture([point(0, 0)], 25, sides, row);
    for (const sign of [-1, 1]) {
      const preview = stepMailGesture(initial, [point(sign * 36, 1)], 25);
      expect(preview?.action).toBe(pref === 'delete' ? 'trash' : pref);
      const end = point(sign * SWIPE_TRIGGER_PX, 2);
      expect(finishMailGesture(preview, 0, [end], 25)).toBeNull();
      const ready = stepMailGesture(preview, [end], 25);
      expect(finishMailGesture(ready, 0, [end], 25)?.action).toBe(preview?.action);
    }
  });

  it('cannot arm a disabled swipe, a draft, empty space or an ambiguous drag', () => {
    const disabled = resolveSwipePreferences({ swipeLeft: 'none' });
    const sides = resolveSwipePreferences();
    for (const initial of [
      startMailGesture([point(0, 0)], 0, disabled, row),
      startMailGesture([point(0, 0)], 0, sides, { ...row, folder: 'DRAFTS' }),
      startMailGesture([point(0, 0)], 0, sides),
    ]) expect(stepMailGesture(initial, [point(-100, 0)], 0)).toBeNull();
    expect(stepMailGesture(start, [point(100, 100)], 0)).toBeNull();
    expect(stepMailGesture(start, [point(0, -120)], 0)).toBeNull();
  });

  it('does not round an under-threshold drag into an action or accept invalid coordinates', () => {
    for (const sign of [-1, 1]) {
      const almost = point(sign * (SWIPE_TRIGGER_PX - 0.1), 0);
      const drag = stepMailGesture(start, [almost], 0);
      expect(drag?.ready).toBe(false);
      expect(finishMailGesture(drag, 0, [almost], 0)).toBeNull();
    }
    expect(startMailGesture([point(1, 1, NaN)], 0, resolveSwipePreferences(), row)).toBeNull();
    expect(stepMailGesture(start, [point(Infinity, 0)], 0)).toBeNull();
  });

  it('disarms on cancel, contact replacement, multi-touch, scrolling, reversal or axis crossing', () => {
    const second = point(-100, 0, 9);
    const end = point(-100, 0);
    expect(startMailGesture([end, second], 0, resolveSwipePreferences(), row)).toBeNull();
    expect(finishMailGesture(null, 0, [end], 0)).toBeNull();
    expect(finishMailGesture(armed, 1, [end], 0)).toBeNull();
    expect(finishMailGesture(armed, 0, [end], 1)).toBeNull();
    for (const touches of [[], [end, second], [second], [point(100, 0)], [point(-95, 0)], [point(-100, 120)]]) {
      expect(finishMailGesture(armed, 0, touches, 0)).toBeNull();
      expect(stepMailGesture(stepMailGesture(armed, touches, 0), [end], 0)).toBeNull();
    }
    const clamped = stepMailGesture(armed, [point(-300, 0)], 0);
    expect(stepMailGesture(clamped, [point(-280, 0)], 0)).toBeNull();
  });

  it('shares one pull threshold between preview and release and cannot restart a rejected pull', () => {
    const below = stepMailGesture(start, [point(0, 91)], 0);
    const end = point(0, 94);
    const ready = stepMailGesture(below, [end], 0);
    expect(below?.offset).toBeLessThan(PULL_TRIGGER_PX);
    expect(finishMailGesture(below, 0, [end], 0)).toBeNull();
    expect(ready?.offset).toBe(PULL_TRIGGER_PX);
    expect(finishMailGesture(ready, 0, [end], 0)?.action).toBe('refresh');
    expect(finishMailGesture(ready, 0, [end], 1)).toBeNull();
    expect(stepMailGesture(ready, [point(0, 93)], 0)).toBeNull();
    expect(stepMailGesture(ready, [point(170, 100)], 0)).toBeNull();
    expect(stepMailGesture(stepMailGesture(ready, [end], 1), [end], 0)).toBeNull();
    const scrolled = startMailGesture([point(0, 0)], 2, resolveSwipePreferences(), row);
    expect(stepMailGesture(scrolled, [end], 2)).toBeNull();
  });
});
