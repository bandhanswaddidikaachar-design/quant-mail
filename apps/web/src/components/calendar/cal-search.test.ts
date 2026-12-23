import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CALENDAR_QUERY_MAX, calendarSearchSource, emptyHintAction, pillQueryText } from './cal-search';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('calendarSearchSource', () => {
  it('only a phone with a pill value drops the in-module field', () => {
    const table = (
      [
        [true, '', 'pill'],
        [true, 'standup', 'pill'],
        [true, undefined, 'field'],
        [false, '', 'field'],
        [false, 'standup', 'field'],
        [false, undefined, 'field'],
      ] as const
    ).map(([isMobile, searchQuery]) => calendarSearchSource({ isMobile, searchQuery }));
    expect(table).toEqual(['pill', 'pill', 'field', 'field', 'field', 'field']);
  });

  it('an empty pill string still counts as the pill driving search, so the field stays hidden', () => {
    expect(calendarSearchSource({ isMobile: true, searchQuery: '' })).toBe('pill');
  });
});

describe('pillQueryText', () => {
  it('passes text through, treats undefined as empty and caps the length', () => {
    expect(pillQueryText('team sync')).toBe('team sync');
    expect(pillQueryText(undefined)).toBe('');
    expect(pillQueryText('x'.repeat(CALENDAR_QUERY_MAX + 50))).toHaveLength(CALENDAR_QUERY_MAX);
  });
});

describe('emptyHintAction', () => {
  it('with the field, one button clears the text and the filters', () => {
    expect(emptyHintAction('field', true, false)).toEqual({ label: 'Clear', clearQuery: true, clearFilters: true });
    expect(emptyHintAction('field', false, true)).toEqual({ label: 'Clear', clearQuery: true, clearFilters: true });
  });

  it('with the pill, Calendar cannot clear the pill text, so it only offers to clear filters', () => {
    expect(emptyHintAction('pill', true, true)).toEqual({ label: 'Clear filters', clearQuery: false, clearFilters: true });
    expect(emptyHintAction('pill', true, false)).toEqual({ label: null, clearQuery: false, clearFilters: false });
  });

  it('shows no button when there is nothing to clear', () => {
    expect(emptyHintAction('field', false, false).label).toBeNull();
    expect(emptyHintAction('pill', false, false).label).toBeNull();
  });
});

describe('CalendarApp phone wiring (source text)', () => {
  const app = read('./CalendarApp.tsx');
  const css = read('../../styles/calendar.css');

  it('reads phoneLead and searchQuery from SuiteAppProps and derives the source from the helper', () => {
    expect(app).toMatch(/refreshToken, phoneLead, searchQuery(, chromeEpoch)? \}: SuiteAppProps/);
    expect(app).toMatch(/calendarSearchSource\(\{ isMobile, searchQuery \}\)/);
  });

  it('copies the pill text into the existing debounced query and clears it when the pill goes away', () => {
    expect(app).toMatch(/if \(searchSource !== 'pill'\) return;\s*setQuery\(pillQueryText\(searchQuery\)\);\s*return \(\) => setQuery\(''\);/);
    // The debounce effect itself is unchanged.
    expect(app).toMatch(/window\.setTimeout\(\(\) => setDebouncedQuery\(query\.trim\(\)\), 250\)/);
  });

  it('renders the account lead first in the phone header and only shows the field when it drives search', () => {
    expect(app).toMatch(/<header className="qm-cal-m-head">\s*\{phoneLead\}\s*<h1 className="qm-cal-m-title">/);
    expect(app).toMatch(/searchSource === 'field' \? <div className="qm-cal-m-search">\{searchBox\}<\/div> : null/);
  });

  it('the desktop search box is still rendered, and the lead has no style that hides the header', () => {
    expect((app.match(/\{searchBox\}/g) ?? []).length).toBe(2);
    expect(css).toMatch(/\.qm-cal-m-head > \.qm-phone-lead/);
  });
});
