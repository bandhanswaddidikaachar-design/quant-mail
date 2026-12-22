import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { searchChipClearLabel, searchChipText } from './search-chip';

describe('searchChipText', () => {
  it('returns null for an empty or blank query', () => {
    expect(searchChipText('')).toBeNull();
    expect(searchChipText('  \n\t ')).toBeNull();
  });

  it('trims and collapses whitespace', () => {
    expect(searchChipText('  invoice   march ')).toBe('invoice march');
  });

  it('keeps short queries and cuts long ones with an ellipsis', () => {
    expect(searchChipText('a'.repeat(28))).toBe('a'.repeat(28));
    const cut = searchChipText('a'.repeat(40)) ?? '';
    expect(Array.from(cut)).toHaveLength(28);
    expect(cut.endsWith('…')).toBe(true);
  });

  it('cuts by code point, so an emoji is never split', () => {
    const cut = searchChipText('😀'.repeat(40), 10) ?? '';
    expect(cut).toBe(`${'😀'.repeat(9)}…`);
  });

  it('never returns more than max characters, even for max 1', () => {
    expect(Array.from(searchChipText('abcdef', 1) ?? '').length).toBeLessThanOrEqual(2);
  });
});

describe('searchChipClearLabel', () => {
  it('names the full query, not the cut label', () => {
    const long = 'quarterly planning review notes from the offsite';
    expect(searchChipClearLabel(` ${long} `)).toBe(`Clear search for ${long}`);
  });

  it('falls back to a plain name for a blank query', () => {
    expect(searchChipClearLabel('   ')).toBe('Clear search');
  });
});

/** Returns the body of the first `@media` block whose query text matches, by brace matching. */
function mediaBlock(css: string, query: string): string {
  const start = css.indexOf(`@media ${query}`);
  if (start < 0) return '';
  const open = css.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  return '';
}

/**
 * Walks rules in source order and returns the `display` value of the last rule for `selector`
 * that applies at `width`. Handles plain rules and `@media (max-width|min-width: Npx)` blocks,
 * which is all this stylesheet uses for these selectors. Returns null when no rule sets display.
 */
function winningDisplay(css: string, selector: string, width: number): string | null {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let winner: string | null = null;
  const visit = (block: string, applies: boolean) => {
    let i = 0;
    while (i < block.length) {
      const open = block.indexOf('{', i);
      if (open < 0) break;
      const prelude = block.slice(i, open).trim();
      let depth = 0;
      let close = open;
      for (; close < block.length; close += 1) {
        if (block[close] === '{') depth += 1;
        if (block[close] === '}') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      const body = block.slice(open + 1, close);
      if (prelude.startsWith('@media')) {
        const max = /max-width:\s*(\d+)px/.exec(prelude);
        const min = /min-width:\s*(\d+)px/.exec(prelude);
        const ok = (!max || width <= Number(max[1])) && (!min || width >= Number(min[1]));
        visit(body, applies && ok);
      } else if (applies && prelude.split(',').map((part) => part.trim()).includes(selector)) {
        const display = /(?:^|;)\s*display:\s*([^;]+);/.exec(body);
        if (display?.[1]) winner = display[1].trim();
      }
      i = close + 1;
    }
  };
  visit(text, true);
  return winner;
}

describe('phone search entry (stylesheet and component text)', () => {
  const css = readFileSync(new URL('../styles/mail.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const list = readFileSync(new URL('../components/MailList.tsx', import.meta.url), 'utf8');
  const phone = mediaBlock(css, '(max-width: 767px)');

  it('hides the list search input at phone widths', () => {
    expect(phone).toMatch(/\.list-scroll-intro > \.search \{\s*display: none;/);
  });

  it('shows the query chip only at phone widths', () => {
    // Resolve the cascade: the last matching rule at a given width wins (same specificity).
    expect(winningDisplay(css, '.search-chip', 390)).toBe('inline-flex');
    expect(winningDisplay(css, '.search-chip', 360)).toBe('inline-flex');
    expect(winningDisplay(css, '.search-chip', 768)).toBe('none');
    expect(winningDisplay(css, '.search-chip', 1440)).toBe('none');
  });

  it('hides the list search input on phones only', () => {
    expect(winningDisplay(css, '.list-scroll-intro > .search', 390)).toBe('none');
    // Above 767px this file sets no display for the input (shell.css owns that width).
    expect(winningDisplay(css, '.list-scroll-intro > .search', 1024)).toBeNull();
  });

  it('keeps the chip clear button at 44px on phones', () => {
    expect(phone).toMatch(/\.search-chip-clear \{[^}]*min-height: 44px;/);
  });

  it('renders the chip from the active query and clears through onQueryChange', () => {
    expect(list).toContain('searchChipText(query)');
    expect(list).toContain('searchChipClearLabel(query)');
    expect(list).toMatch(/className="search-chip-clear"[\s\S]{0,200}onQueryChange\(''\)/);
  });

  it('no longer keeps the dead 44px input rules for the list search', () => {
    expect(phone).not.toContain('.list-scroll-intro > .search input');
  });
});
