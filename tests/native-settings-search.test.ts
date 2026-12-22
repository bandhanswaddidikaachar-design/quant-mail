import { describe, expect, it } from 'vitest';
import {
  matchesSettingsQuery, normalizeSettingsText, settingsQueryTokens, settingsResultSummary,
} from '../apps/mobile/src/lib/settings-search.js';

describe('native settings search', () => {
  it('matches everything for an empty or blank query', () => {
    expect(matchesSettingsQuery('', ['signature'])).toBe(true);
    expect(matchesSettingsQuery('   ', [])).toBe(true);
  });

  it('keeps the old substring behavior for single words', () => {
    expect(matchesSettingsQuery('sig', ['signature'])).toBe(true);
    expect(matchesSettingsQuery('dark', ['appearance', 'dark mode'])).toBe(true);
    expect(matchesSettingsQuery('undo send', ['undo send', 'delay'])).toBe(true);
    expect(matchesSettingsQuery('swipe', ['labels', 'folders'])).toBe(false);
  });

  it('requires every word, each in any keyword', () => {
    const notifications = ['Mail', 'notifications', 'alerts', 'push', 'sound'];
    expect(matchesSettingsQuery('notifications sound', notifications)).toBe(true);
    expect(matchesSettingsQuery('sound push', notifications)).toBe(true);
    expect(matchesSettingsQuery('notifications password', notifications)).toBe(false);
  });

  it('ignores case, accents, punctuation and repeated words', () => {
    expect(matchesSettingsQuery('SÉCURITY', ['security'])).toBe(true);
    expect(matchesSettingsQuery('  sign-out!! ', ['sign out', 'log out'])).toBe(true);
    expect(settingsQueryTokens('Dark dark DARK')).toEqual(['dark']);
    expect(normalizeSettingsText('Display & appearance')).toBe('display appearance');
  });

  it('keeps email addresses searchable', () => {
    expect(matchesSettingsQuery('alex@quantmail.in', ['alex@quantmail.in', 'account'])).toBe(true);
    expect(matchesSettingsQuery('quantmail.in', ['alex@quantmail.in'])).toBe(true);
  });

  it('bounds the number of tokens', () => {
    expect(settingsQueryTokens(Array.from({ length: 20 }, (_, i) => `w${i}`).join(' '))).toHaveLength(8);
  });

  it('summarizes result counts', () => {
    expect(settingsResultSummary('', 3)).toBe('');
    expect(settingsResultSummary(' sig ', 0)).toBe('No settings match \u201csig\u201d.');
    expect(settingsResultSummary('sig', 1)).toBe('1 setting found');
    expect(settingsResultSummary('mail', 7)).toBe('7 settings found');
  });
});
