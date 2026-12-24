import { describe, expect, it } from 'vitest';
import {
  SETTINGS_ROW_KEYWORDS,
  matchesSettingsQuery,
  normalizeSettingsText,
  settingsBackAction,
  settingsQueryTokens,
  settingsResultSummary,
  settingsSubmitMatch,
} from '../apps/mobile/src/lib/settings-search.js';

const ALL_ROWS = Object.entries(SETTINGS_ROW_KEYWORDS).map(([id, keywords]) => ({
  id,
  keywords: [...keywords],
}));

/** Rows in SettingsScreen that have an onActivate handler for keyboard submit. */
const NAVIGABLE_IDS = new Set([
  'addAccount',
  'manageAccounts',
  'quantyChat',
  'manifest',
  'notifications',
  'signature',
  'swipe',
  'autoReply',
  'undo',
  'labels',
  'calendar',
  'appearance',
  'security',
  'password',
  'blocked',
  'feedback',
  'server',
]);
const SUBMIT_ROWS = ALL_ROWS.map((row) => ({ ...row, navigable: NAVIGABLE_IDS.has(row.id) }));

const visibleRow = (query: string): string[] =>
  ALL_ROWS.filter((row) => matchesSettingsQuery(query, row.keywords)).map((row) => row.id);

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

  it('finds visible labels, directions and providers from the W68 audit', () => {
    expect(visibleRow('HIGH CONTRAST')).toEqual(['appearance']);
    expect(visibleRow('high contrast theme')).toEqual(['appearance']);
    expect(visibleRow('swipe left')).toEqual(['swipe']);
    expect(visibleRow('swipe right')).toEqual(['swipe']);
    expect(visibleRow('swipe actions')).toEqual(['swipe']);
    expect(visibleRow('dark-mode')).toEqual(['appearance']);
    expect(visibleRow('hours work')).toEqual(['calendar']);
    expect(visibleRow('Open Quanty chat')).toEqual(['quantyChat']);
    expect(visibleRow('Calendar preferences')).toEqual(['calendar']);
    expect(visibleRow('About QuantMail')).toEqual(['version']);
    for (const provider of ['gmail', 'outlook', 'icloud', 'yahoo', 'imap']) {
      expect(visibleRow(`add account ${provider}`)).toEqual(['addAccount']);
    }
  });

  it('opens a single navigable match on keyboard submit and stays put when empty, ambiguous or non-navigable', () => {
    expect(settingsSubmitMatch('mcp', SUBMIT_ROWS)).toBe('manifest');
    expect(settingsSubmitMatch('vacation', SUBMIT_ROWS)).toBe('autoReply');
    expect(settingsSubmitMatch('swipe left', SUBMIT_ROWS)).toBe('swipe');
    expect(settingsSubmitMatch('high contrast', SUBMIT_ROWS)).toBe('appearance');
    expect(settingsSubmitMatch('preferences', SUBMIT_ROWS)).toBe('calendar');
    expect(settingsSubmitMatch('', SUBMIT_ROWS)).toBeNull();
    expect(settingsSubmitMatch('   ', SUBMIT_ROWS)).toBeNull();
    // Two visible matches (Signature + Hide signatures) stay put instead of guessing.
    expect(settingsSubmitMatch('signature', SUBMIT_ROWS)).toBeNull();
    expect(settingsSubmitMatch('security', SUBMIT_ROWS)).toBeNull();
    expect(settingsSubmitMatch('zzz no match', SUBMIT_ROWS)).toBeNull();
    // Non-navigable rows (switches/export/about) never auto-activate on submit.
    expect(settingsSubmitMatch('focused', SUBMIT_ROWS)).toBeNull();
    expect(settingsSubmitMatch('export my data', SUBMIT_ROWS)).toBeNull();
    expect(settingsSubmitMatch('about quantmail', SUBMIT_ROWS)).toBeNull();
  });

  it('lets Android Back close an in-place sub-screen before leaving Settings', () => {
    expect(settingsBackAction(true)).toBe('close-page');
    expect(settingsBackAction(false)).toBe('navigator');
  });
});
