import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { searchEscapeAction, shortQuery } from './search-entry';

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

describe('shortQuery', () => {
  it('trims, flattens whitespace and truncates', () => {
    expect(shortQuery('  from:  sam \n report ')).toBe('from: sam report');
    const long = 'x'.repeat(100);
    expect(shortQuery(long)).toHaveLength(40);
    expect(shortQuery(long).endsWith('\u2026')).toBe(true);
    expect(shortQuery('   ')).toBe('');
  });
});

describe('wiring', () => {
  // The repo checks out CRLF on Windows (core.autocrlf), so compare on LF.
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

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

  it('SuiteSearch lets the caller word the Enter hint', () => {
    const source = read('../components/shell/SuiteSearch.tsx');
    expect(source).toContain('enterHint?: (query: string) => string');
    expect(source).toContain('enterHint ? enterHint(query)');
  });
});
