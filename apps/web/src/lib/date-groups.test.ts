import { describe, expect, it } from 'vitest';
import { dateGroupHeaders, dateGroupLabel } from './date-groups';

// Wednesday 2026-12-16 10:00 local time.
const NOW = new Date(2026, 11, 16, 10, 0, 0);
const at = (y: number, m: number, d: number, h = 9) => new Date(y, m, d, h, 0, 0).toISOString();

describe('dateGroupLabel', () => {
  it('buckets recent dates', () => {
    expect(dateGroupLabel(at(2026, 11, 16, 8), NOW)).toBe('Today');
    expect(dateGroupLabel(at(2026, 11, 15, 23), NOW)).toBe('Yesterday');
    expect(dateGroupLabel(at(2026, 11, 14), NOW)).toBe('This week');
    expect(dateGroupLabel(at(2026, 11, 8), NOW)).toBe('Last week');
    expect(dateGroupLabel(at(2026, 11, 2), NOW)).toBe('This month');
    expect(dateGroupLabel(at(2026, 10, 3), NOW)).toBe('Last month');
    expect(dateGroupLabel(at(2026, 8, 1), NOW)).toBe('Older');
  });

  it('treats future and invalid timestamps safely', () => {
    expect(dateGroupLabel(at(2026, 11, 17), NOW)).toBe('Today');
    expect(dateGroupLabel('not a date', NOW)).toBe('Older');
    expect(dateGroupLabel(undefined, NOW)).toBe('Older');
  });

  it('prefers Yesterday over This week on a Monday', () => {
    const monday = new Date(2026, 11, 14, 10);
    expect(dateGroupLabel(at(2026, 11, 13), monday)).toBe('Yesterday');
    expect(dateGroupLabel(at(2026, 11, 12), monday)).toBe('Last week');
  });
});

describe('dateGroupHeaders', () => {
  it('emits a header only when the group changes', () => {
    const headers = dateGroupHeaders(
      [
        { lastMessageAt: at(2026, 11, 1), pinned: true },
        { lastMessageAt: at(2026, 11, 16, 9) },
        { lastMessageAt: at(2026, 11, 16, 7) },
        { lastMessageAt: at(2026, 11, 15) },
        { lastMessageAt: at(2026, 8, 1) },
        { lastMessageAt: at(2026, 7, 1) },
      ],
      NOW,
    );
    expect(headers).toEqual(['Pinned', 'Today', null, 'Yesterday', 'Older', null]);
  });

  it('returns an empty list for no items', () => {
    expect(dateGroupHeaders([], NOW)).toEqual([]);
  });
});
