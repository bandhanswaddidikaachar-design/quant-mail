import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { hasActiveSearch, mobileSearchEntry, mobileSearchLabel, searchEscapeAction, shortQuery } from './search-entry';

describe('mobileSearchEntry', () => {
  it('gives mail the top-bar sheet and every other module its own field', () => {
    expect(mobileSearchEntry('mail')).toBe('sheet');
    for (const module of ['calendar', 'people', 'files']) expect(mobileSearchEntry(module)).toBe('module');
  });

  it('covers every suite module, so a new one must pick a side', () => {
    const modules = ['mail', 'calendar', 'people', 'files'];
    expect(modules.filter((m) => mobileSearchEntry(m) === 'sheet')).toEqual(['mail']);
  });
});

describe('searchEscapeAction', () => {
  it('closes the list first, in the sheet and on desktop', () => {
    expect(searchEscapeAction(true, true)).toBe('close-list');
    expect(searchEscapeAction(true, false)).toBe('close-list');
  });

  it('keeps the query when the mobile sheet is dismissed', () => {
    expect(searchEscapeAction(false, true)).toBe('dismiss-sheet');
  });

  it('still clears and submits on desktop', () => {
    expect(searchEscapeAction(false, false)).toBe('clear-and-submit');
  });
});

describe('query labels', () => {
  it('trims, flattens whitespace and truncates', () => {
    expect(shortQuery('  from:  sam \n report ')).toBe('from: sam report');
    const long = 'x'.repeat(100);
    expect(shortQuery(long)).toHaveLength(40);
    expect(shortQuery(long).endsWith('\u2026')).toBe(true);
    expect(shortQuery('   ')).toBe('');
  });

  it('names the current search on the button only when one is set', () => {
    expect(mobileSearchLabel('')).toBe('Search workspace');
    expect(mobileSearchLabel('   ')).toBe('Search workspace');
    expect(mobileSearchLabel('tax 2026')).toBe('Search workspace, current search tax 2026');
    expect(hasActiveSearch(' a ')).toBe(true);
    expect(hasActiveSearch('  ')).toBe(false);
  });
});

describe('wiring', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

  it('SuiteSearch asks the helper what Escape does and only clears on the desktop branch', () => {
    const source = read('../components/shell/SuiteSearch.tsx');
    expect(source).toContain('searchEscapeAction(open, Boolean(onEscape))');
    const dismiss = source.indexOf("action === 'dismiss-sheet'");
    const clear = source.indexOf("onChange('');", dismiss);
    const early = source.indexOf('onEscape?.();', dismiss);
    expect(dismiss).toBeGreaterThan(0);
    // The sheet branch returns before the clearing call.
    expect(early).toBeGreaterThan(dismiss);
    expect(early).toBeLessThan(clear);
  });

  it('search.css marks the mobile search button while a query is set', () => {
    const css = read('../styles/search.css');
    expect(css).toContain('.qm-topbar-mobile-search.has-query');
    expect(css).toContain('.qm-topbar-mobile-search.has-query::after');
  });

  it('TopBar renders the search button and sheet only where the sheet is the entry', () => {
    const source = read('../components/shell/TopBar.tsx');
    expect(source.match(/mobileSearchEntry\(module\) === 'sheet'/g)).toHaveLength(2);
  });

  it('TopBar labels the search button with the current query', () => {
    const source = read('../components/shell/TopBar.tsx');
    expect(source).toContain('mobileSearchLabel(searchValue)');
    expect(source).toContain('hasActiveSearch(searchValue)');
  });
});
