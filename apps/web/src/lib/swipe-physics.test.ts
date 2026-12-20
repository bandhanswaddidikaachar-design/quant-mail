import { describe, expect, it } from 'vitest';
import {
  PULL_MAX_PX,
  SWIPE_MAX_PX,
  SWIPE_TRIGGER_PX,
  computePullOffset,
  computeSwipeOffset,
  detectSwipeIntent,
  resolveSwipeAction,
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
});
