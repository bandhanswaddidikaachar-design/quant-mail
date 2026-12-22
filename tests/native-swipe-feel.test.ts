import { describe, expect, it } from 'vitest';
import { LONG_SWIPE_THRESHOLD, SWIPE_THRESHOLD, resolveSwipePrefs } from '../apps/mobile/src/lib/swipe-core.js';
import {
  FLICK_MIN_DISTANCE,
  RUBBER_BAND_MAX,
  accessibilityActionOrder,
  decideSwipe,
  isHorizontalIntent,
  isNoopSwipeAction,
  resolveRelease,
  swipeOffset,
  usableSwipeActions,
} from '../apps/mobile/src/lib/swipe-feel.js';

const left = ['archive', 'trash'];
const right = ['toggleRead', 'toggleFlag'];

describe('swipe offset (rubber band)', () => {
  it('follows the finger 1:1 up to the last usable threshold', () => {
    expect(swipeOffset(0, true)).toBe(0);
    expect(swipeOffset(-80, true)).toBe(-80);
    expect(swipeOffset(LONG_SWIPE_THRESHOLD, true)).toBe(LONG_SWIPE_THRESHOLD);
    expect(swipeOffset(SWIPE_THRESHOLD, false)).toBe(SWIPE_THRESHOLD);
  });

  it('resists past the last threshold and stops at the maximum stretch', () => {
    const soft = LONG_SWIPE_THRESHOLD;
    const mid = swipeOffset(soft + 40, true);
    expect(mid).toBeGreaterThan(soft);
    expect(mid).toBeLessThan(soft + 40);
    expect(swipeOffset(-(soft + 1000), true)).toBe(-(soft + RUBBER_BAND_MAX));
    expect(swipeOffset(SWIPE_THRESHOLD + 1000, false)).toBe(SWIPE_THRESHOLD + RUBBER_BAND_MAX);
  });

  it('is symmetric and safe for non-finite input', () => {
    expect(swipeOffset(-250, true)).toBe(-swipeOffset(250, true));
    expect(swipeOffset(Number.NaN, true)).toBe(0);
    expect(swipeOffset(Infinity, true)).toBe(0);
  });
});

describe('axis intent', () => {
  it('claims clearly horizontal drags only', () => {
    expect(isHorizontalIntent(20, 2)).toBe(true);
    expect(isHorizontalIntent(-20, 4)).toBe(true);
    expect(isHorizontalIntent(11, 0)).toBe(false);
    expect(isHorizontalIntent(30, 30)).toBe(false);
    expect(isHorizontalIntent(20, 18)).toBe(false);
  });
});

describe('arming while dragging', () => {
  it('arms at the short threshold and deepens at the long one', () => {
    expect(decideSwipe(left, right, -(SWIPE_THRESHOLD - 1))).toEqual({ preview: 'archive', armed: null });
    expect(decideSwipe(left, right, -SWIPE_THRESHOLD)).toEqual({ preview: 'archive', armed: 'archive' });
    expect(decideSwipe(left, right, -LONG_SWIPE_THRESHOLD)).toEqual({ preview: 'trash', armed: 'trash' });
  });

  it('follows the finger back down from the long action to the short one and to nothing', () => {
    expect(decideSwipe(left, right, -(LONG_SWIPE_THRESHOLD - 1))).toEqual({ preview: 'archive', armed: 'archive' });
    expect(decideSwipe(left, right, -(SWIPE_THRESHOLD - 1)).armed).toBeNull();
  });

  it('never arms from a non-finite drag or a disabled side', () => {
    expect(decideSwipe(left, right, Number.NaN)).toEqual({ preview: null, armed: null });
    expect(decideSwipe(left, right, Infinity).armed).toBeNull();
    expect(decideSwipe([], right, -300)).toEqual({ preview: null, armed: null });
  });
});

describe('release intent', () => {
  it('fires the armed action on a slow release at its own threshold', () => {
    expect(resolveRelease(left, right, -SWIPE_THRESHOLD, 0, 'archive')).toBe('archive');
    expect(resolveRelease(left, right, -LONG_SWIPE_THRESHOLD, -0.1, 'trash')).toBe('trash');
  });

  it('cancels a retreat below the raw threshold, for short and long trash (release-only retreat)', () => {
    const t = resolveSwipePrefs({ left: ['trash'], right: ['archive'] });
    expect(resolveRelease(t.left, t.right, -SWIPE_THRESHOLD, 0, 'trash')).toBe('trash');
    expect(resolveRelease(t.left, t.right, -(SWIPE_THRESHOLD - 12), 0, 'trash')).toBeNull();
    expect(resolveRelease(left, right, -(LONG_SWIPE_THRESHOLD - 12), 0, 'trash')).toBeNull();
  });

  it('cancels when the finger retreats then re-arms a different action than the one released on', () => {
    // armed long trash, released where only short archive is armed: never fire either by surprise
    expect(resolveRelease(left, right, -(LONG_SWIPE_THRESHOLD - 1), 0, 'trash')).toBeNull();
    // retreat to short, re-advance to long: released on long fires long
    expect(resolveRelease(left, right, -LONG_SWIPE_THRESHOLD, 0, 'archive')).toBeNull();
    expect(resolveRelease(left, right, -LONG_SWIPE_THRESHOLD, 0, 'trash')).toBe('trash');
  });

  it('cancels when the finger snaps back against the drag, even if armed', () => {
    expect(resolveRelease(left, right, -LONG_SWIPE_THRESHOLD, 0.8, 'trash')).toBeNull();
    expect(resolveRelease(left, right, SWIPE_THRESHOLD + 10, -0.6, 'toggleRead')).toBeNull();
  });

  it('cancels when nothing is armed and there is no flick', () => {
    expect(resolveRelease(left, right, -(SWIPE_THRESHOLD - 1), 0, null)).toBeNull();
    expect(resolveRelease(left, right, 0, 0, null)).toBeNull();
  });

  it('commits the short action on a deliberate fast flick between the minimum and the threshold', () => {
    expect(resolveRelease(left, right, -(FLICK_MIN_DISTANCE + 4), -1.2, null)).toBe('archive');
    expect(resolveRelease(left, right, FLICK_MIN_DISTANCE + 4, 1.2, null)).toBe('toggleRead');
  });

  it('never fires an unpreviewed action from a flick past the threshold', () => {
    expect(resolveRelease(left, right, -(LONG_SWIPE_THRESHOLD + 20), -1.5, null)).toBeNull();
    expect(resolveRelease(left, right, -SWIPE_THRESHOLD, -1.5, null)).toBeNull();
  });

  it('ignores a flick that is too short, too slow, or disabled', () => {
    expect(resolveRelease(left, right, -(FLICK_MIN_DISTANCE - 1), -1.5, null)).toBeNull();
    expect(resolveRelease(left, right, -80, -0.4, null)).toBeNull();
    expect(resolveRelease([], right, -90, -1.5, null)).toBeNull();
  });

  it('never fires a destructive action from a flick', () => {
    const destructive = resolveSwipePrefs({ left: ['delete'], right: ['trash'] });
    expect(resolveRelease(destructive.left, destructive.right, -90, -1.5, null)).toBeNull();
    expect(resolveRelease(destructive.left, destructive.right, 90, 1.5, null)).toBeNull();
    expect(resolveRelease(destructive.left, destructive.right, -SWIPE_THRESHOLD, -0.1, 'trash')).toBe('trash');
  });

  it('treats non-finite velocity as zero', () => {
    expect(resolveRelease(left, right, -SWIPE_THRESHOLD, Number.NaN, 'archive')).toBe('archive');
    expect(resolveRelease(left, right, -80, Infinity, null)).toBeNull();
  });
});
describe('preference model (user preference: left delete/flag, right unread/archive)', () => {
  it('drives the same machinery without changing defaults', () => {
    const mine = resolveSwipePrefs({ left: ['trash', 'flag'], right: ['read', 'archive'] });
    expect(mine).toEqual({ left: ['trash', 'toggleFlag'], right: ['toggleRead', 'archive'] });
    expect(decideSwipe(mine.left, mine.right, -SWIPE_THRESHOLD).armed).toBe('trash');
    expect(decideSwipe(mine.left, mine.right, -LONG_SWIPE_THRESHOLD).armed).toBe('toggleFlag');
    expect(decideSwipe(mine.left, mine.right, LONG_SWIPE_THRESHOLD).armed).toBe('archive');
    expect(resolveSwipePrefs(undefined)).toEqual({ left: ['archive'], right: ['toggleRead'] });
  });
});

describe('folder-aware actions', () => {
  it('flags only moves into the folder the thread is already in', () => {
    expect(isNoopSwipeAction('archive', 'ARCHIVE')).toBe(true);
    expect(isNoopSwipeAction('trash', 'trash')).toBe(true);
    expect(isNoopSwipeAction('archive', 'INBOX')).toBe(false);
    expect(isNoopSwipeAction('toggleRead', 'TRASH')).toBe(false);
  });

  it('drops a no-op long action but never promotes it into a disabled short action', () => {
    expect(usableSwipeActions(['archive', 'trash'], 'TRASH')).toEqual(['archive']);
    expect(usableSwipeActions(['archive', 'trash'], 'ARCHIVE')).toEqual([]);
    expect(usableSwipeActions(['toggleRead', 'archive'], 'ARCHIVE')).toEqual(['toggleRead']);
    expect(usableSwipeActions(['archive'], undefined)).toEqual(['archive']);
    expect(usableSwipeActions([], 'INBOX')).toEqual([]);
  });
});

describe('screen reader actions', () => {
  it('lists configured swipe actions first, then every other action once', () => {
    expect(accessibilityActionOrder(['trash', 'toggleFlag'], ['toggleRead', 'archive'], 'INBOX')).toEqual([
      'trash',
      'toggleFlag',
      'toggleRead',
      'archive',
      'snooze',
      'togglePin',
    ]);
  });

  it('keeps all six actions reachable with defaults and hides folder no-ops', () => {
    expect(accessibilityActionOrder(['archive'], ['toggleRead'], 'INBOX')).toHaveLength(6);
    expect(accessibilityActionOrder(['archive'], ['toggleRead'], 'ARCHIVE')).not.toContain('archive');
    expect(accessibilityActionOrder([], [], 'TRASH')).not.toContain('trash');
    expect(accessibilityActionOrder([], [], 'TRASH')).toHaveLength(5);
  });
});
