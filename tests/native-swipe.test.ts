import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SWIPE_PREFS, LONG_SWIPE_THRESHOLD, resolveSwipe, resolveSwipePrefs, SWIPE_THRESHOLD,
} from '../apps/mobile/src/lib/swipe-core.js';

const prefs = resolveSwipePrefs({ left: ['archive', 'delete'], right: ['mark_read', 'star'] });
const drag = (dx: number, cancelled = false) => resolveSwipe(prefs.left, prefs.right, dx, cancelled);

describe('native swipe preferences', () => {
  it('keeps ordered arrays through the local mirror and canonicalizes aliases', () => {
    expect(prefs).toEqual({ left: ['archive', 'trash'], right: ['toggleRead', 'toggleFlag'] });
    expect(resolveSwipePrefs(JSON.parse(JSON.stringify(prefs)))).toEqual(prefs);
    expect(resolveSwipePrefs({ left: 'pin', right: 'markRead' })).toEqual({ left: ['togglePin'], right: ['toggleRead'] });
    expect(resolveSwipePrefs({ left: ['flag', 'star', 'trash'], right: 'snooze' })).toEqual({ left: ['toggleFlag'], right: ['snooze'] });
    expect(resolveSwipePrefs(undefined)).toEqual(DEFAULT_SWIPE_PREFS);
  });

  it('keeps a disabled or unsupported primary inert', () => {
    for (const left of ['none', null, [], ['off', 'delete'], ['move', 'trash']]) {
      expect(resolveSwipePrefs({ left }).left).toEqual([]);
    }
    expect(resolveSwipe([], ['archive'], -300).commit).toBeNull();
  });

  it('previews the short action without committing below threshold', () => {
    expect(drag(SWIPE_THRESHOLD - 1)).toEqual({ preview: 'toggleRead', commit: null });
    expect(drag(0).preview).toBeNull();
    expect(drag(Infinity).commit).toBeNull();
  });

  it('uses the same decision for preview and release on either side and on retreat', () => {
    for (const [dx, action] of [
      [-SWIPE_THRESHOLD, 'archive'], [-LONG_SWIPE_THRESHOLD, 'trash'],
      [LONG_SWIPE_THRESHOLD, 'toggleFlag'], [LONG_SWIPE_THRESHOLD - 1, 'toggleRead'],
    ] as const) expect(drag(dx)).toEqual({ preview: action, commit: action });
    expect(resolveSwipe(['archive'], [], -300).commit).toBe('archive');
  });

  it('never commits a cancelled gesture', () => {
    expect(drag(300, true)).toEqual({ preview: null, commit: null });
    expect(drag(-SWIPE_THRESHOLD, true).commit).toBeNull();
  });
});
