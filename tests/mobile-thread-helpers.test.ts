import { describe, expect, it } from 'vitest';
import {
  dateGroupLabel,
  emptyFolderPath,
  isSystemSender,
  normalizeReplySuggestions,
  withDateHeaders,
} from '../apps/mobile/src/lib/thread-groups.js';

// Wednesday 2026-12-16 10:00 local time.
const NOW = new Date(2026, 11, 16, 10, 0, 0);
const at = (y: number, m: number, d: number, h = 9) => new Date(y, m, d, h, 0, 0).toISOString();

describe('mobile dateGroupLabel', () => {
  it('buckets dates relative to now with Monday week start', () => {
    expect(dateGroupLabel(at(2026, 11, 16, 1), NOW)).toBe('Today');
    expect(dateGroupLabel(at(2026, 11, 15), NOW)).toBe('Yesterday');
    expect(dateGroupLabel(at(2026, 11, 14), NOW)).toBe('This week');
    expect(dateGroupLabel(at(2026, 11, 13), NOW)).toBe('Last week');
    expect(dateGroupLabel(at(2026, 11, 2), NOW)).toBe('This month');
    expect(dateGroupLabel(at(2026, 10, 3), NOW)).toBe('Last month');
    expect(dateGroupLabel(at(2026, 8, 3), NOW)).toBe('Older');
  });

  it('treats future dates as Today and bad input as Older', () => {
    expect(dateGroupLabel(at(2026, 11, 20), NOW)).toBe('Today');
    expect(dateGroupLabel('not a date', NOW)).toBe('Older');
    expect(dateGroupLabel(undefined, NOW)).toBe('Older');
  });
});

describe('withDateHeaders', () => {
  it('inserts a header whenever the group changes and keeps order', () => {
    const items = [
      { id: 'p', pinned: true, lastMessageAt: at(2026, 8, 1) },
      { id: 'a', lastMessageAt: at(2026, 11, 16, 8) },
      { id: 'b', lastMessageAt: at(2026, 11, 16, 7) },
      { id: 'c', lastMessageAt: at(2026, 11, 15) },
    ];
    const rows = withDateHeaders(items, (item) => item.id, NOW);
    expect(rows.map((row) => (row.kind === 'header' ? `#${row.label}` : row.item.id))).toEqual([
      '#Pinned',
      'p',
      '#Today',
      'a',
      'b',
      '#Yesterday',
      'c',
    ]);
    const keys = rows.filter((row) => row.kind === 'header').map((row) => (row.kind === 'header' ? row.key : ''));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('returns no rows for an empty list', () => {
    expect(withDateHeaders([], () => 'x', NOW)).toEqual([]);
  });
});

describe('isSystemSender', () => {
  it('flags automated senders', () => {
    expect(isSystemSender('noreply@github.com')).toBe(true);
    expect(isSystemSender('GitHub <no-reply@github.com>')).toBe(true);
    expect(isSystemSender({ address: 'MAILER-DAEMON@quantmail.in' })).toBe(true);
    expect(isSystemSender('founder@quantmail.in')).toBe(true);
    expect(isSystemSender('')).toBe(true);
  });

  it('allows people', () => {
    expect(isSystemSender('Asha <asha@example.com>')).toBe(false);
    expect(isSystemSender({ address: 'replyguy@example.com' })).toBe(false);
  });
});

describe('normalizeReplySuggestions', () => {
  it('trims, dedupes and caps the server suggestions', () => {
    const res = { ok: true, suggestions: ['  Thanks!  ', 'thanks!', 'Sounds good', 7, '', 'Will do', 'Extra'] };
    expect(normalizeReplySuggestions(res)).toEqual(['Thanks!', 'Sounds good', 'Will do']);
  });

  it('returns an empty list for unexpected shapes', () => {
    expect(normalizeReplySuggestions(undefined)).toEqual([]);
    expect(normalizeReplySuggestions({ suggestions: 'nope' })).toEqual([]);
  });
});

describe('emptyFolderPath', () => {
  it('matches the server route', () => {
    expect(emptyFolderPath('TRASH')).toBe('/v1/mail/folders/TRASH/empty');
    expect(emptyFolderPath('SPAM')).toBe('/v1/mail/folders/SPAM/empty');
  });
});
