import { describe, expect, it } from 'vitest';
import {
  HIGHLIGHT_MAX_TERMS,
  HIGHLIGHT_MAX_TEXT,
  SEARCH_SCOPE_CHIPS,
  SEARCH_SCOPED_LIMIT,
  formatResultTime,
  highlightTerms,
  resultSummary,
  scopeLabel,
  scopeLimit,
  splitHighlight,
} from './search-highlight';

const joined = (parts: ReturnType<typeof splitHighlight>) => parts.map((p) => p.text).join('');
const marked = (parts: ReturnType<typeof splitHighlight>) => parts.filter((p) => p.match).map((p) => p.text);

describe('highlightTerms', () => {
  it('lowercases, dedupes, strips quotes, drops one-letter terms and sorts longest first', () => {
    expect(highlightTerms('  Parking "street"  a PARKING st ')).toEqual(['parking', 'street', 'st']);
    expect(highlightTerms('')).toEqual([]);
    expect(highlightTerms('a b c')).toEqual([]);
  });

  it('caps the number of terms', () => {
    const many = Array.from({ length: 20 }, (_, i) => `term${i}`).join(' ');
    expect(highlightTerms(many)).toHaveLength(HIGHLIGHT_MAX_TERMS);
  });
});

describe('splitHighlight', () => {
  it('marks every case-insensitive occurrence and keeps the original text intact', () => {
    const parts = splitHighlight('Street PARKING near the parking lot', 'parking');
    expect(joined(parts)).toBe('Street PARKING near the parking lot');
    expect(marked(parts)).toEqual(['PARKING', 'parking']);
  });

  it('prefers the longest term and merges adjacent runs', () => {
    const parts = splitHighlight('invoice invoices', 'invoice invoices');
    expect(parts).toEqual([
      { text: 'invoice', match: true },
      { text: ' ', match: false },
      { text: 'invoices', match: true },
    ]);
    expect(splitHighlight('abab', 'ab')).toEqual([{ text: 'abab', match: true }]);
  });

  it('treats regex characters literally', () => {
    expect(marked(splitHighlight('Q1 (draft) + notes.*', '(draft) .*'))).toEqual(['(draft)', '.*']);
    expect(marked(splitHighlight('aaaa', '.*'))).toEqual([]);
  });

  it('returns plain text when nothing can match, and nothing for empty text', () => {
    expect(splitHighlight('Hello', '')).toEqual([{ text: 'Hello', match: false }]);
    expect(splitHighlight('Hello', 'zz')).toEqual([{ text: 'Hello', match: false }]);
    expect(splitHighlight('', 'hello')).toEqual([]);
  });

  it('does not drift on characters whose lowercase form is longer', () => {
    const parts = splitHighlight('İstanbul trip', 'trip');
    expect(joined(parts)).toBe('İstanbul trip');
    expect(marked(parts)).toEqual(['trip']);
  });

  it('only scans a bounded head of long text but returns all of it', () => {
    const text = `${'x'.repeat(HIGHLIGHT_MAX_TEXT)}needle`;
    const parts = splitHighlight(text, 'needle');
    expect(joined(parts)).toBe(text);
    expect(marked(parts)).toEqual([]);
  });
});

describe('scopes', () => {
  it('offers All plus the four backend scopes in a stable order', () => {
    expect(SEARCH_SCOPE_CHIPS.map((chip) => chip.scope)).toEqual(['all', 'mail', 'calendar', 'people', 'files']);
    expect(scopeLabel('calendar')).toBe('Events');
    expect(scopeLabel('all')).toBe('All');
  });

  it('shows more results when one source is chosen', () => {
    expect(scopeLimit('all', 5)).toBe(5);
    expect(scopeLimit('mail', 5)).toBe(SEARCH_SCOPED_LIMIT);
    expect(scopeLimit('mail', 20)).toBe(20);
  });

  it('summarises results for screen readers', () => {
    expect(resultSummary(0, 'all', 'tax')).toBe('No results for tax.');
    expect(resultSummary(1, 'mail', 'tax')).toBe('1 result in Mail.');
    expect(resultSummary(7, 'calendar', 'tax')).toBe('7 results in Events.');
  });
});

describe('formatResultTime', () => {
  const now = new Date(2026, 5, 15, 18, 0);

  it('uses a time today, a short date this year and a year for older items', () => {
    const today = formatResultTime(new Date(2026, 5, 15, 9, 30).toISOString(), now);
    const thisYear = formatResultTime(new Date(2026, 1, 3, 9, 30).toISOString(), now);
    const older = formatResultTime(new Date(2019, 1, 3, 9, 30).toISOString(), now);
    expect(today).toMatch(/\d/);
    expect(today).not.toContain('2026');
    expect(thisYear).not.toContain('2026');
    expect(thisYear).not.toBe(today);
    expect(older).toContain('2019');
  });

  it('returns an empty string for missing or invalid dates', () => {
    expect(formatResultTime(undefined, now)).toBe('');
    expect(formatResultTime('not a date', now)).toBe('');
  });
});
