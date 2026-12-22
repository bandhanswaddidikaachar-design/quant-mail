import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./FilesApp.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('../../styles/files.css', import.meta.url), 'utf8');

/** Body of the first `@media (max-width: 767px)` block, matched by brace depth. */
function phoneBlock(text: string): string {
  const start = text.indexOf('@media (max-width: 767px)');
  expect(start).toBeGreaterThan(-1);
  const open = text.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  throw new Error('unterminated media block');
}

function ruleBody(text: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|[\\s,}])${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(text);
  expect(match, `rule for ${selector}`).not.toBeNull();
  return match![1]!;
}

describe('FilesApp semantics', () => {
  it('uses a list of row buttons, not buttons pretending to be table rows', () => {
    expect(source).not.toMatch(/role="(row|cell|columnheader|table)"/);
    expect(source).toContain('<ul className="qf-rows" aria-label="Files">');
    expect(source).toMatch(/<div className="qf-row qf-head" aria-hidden="true">/);
    expect(source).toContain('aria-label={fileRowLabel(');
  });

  it('opens the real thread for Open message and keeps the subject search only as a fallback', () => {
    expect(source).toContain("onNavigate?.('mail', { target: { kind: 'mail', threadId: selected.threadId } })");
  });

  it('moves focus to the preview heading on phones and announces the count politely', () => {
    expect(source).toMatch(/<h2 ref=\{previewHeadingRef\} tabIndex=\{-1\}/);
    expect(source).toContain('<span className="qf-count" role="status">');
  });

  it('shows the Download fallback for PDFs where the browser has no inline viewer', () => {
    expect(source).toContain("previewKind(selected) === 'pdf' && !pdfInline");
  });

  it('loads more from the scroll handler and still reports chrome changes from it', () => {
    expect(source).toContain('onScroll={handleListScroll}');
    expect(source).toMatch(/const handleListScroll = useCallback\([\s\S]*handleFilesScroll\(event\)/);
  });
});

describe('files.css phone layout', () => {
  const phone = phoneBlock(css);

  it('has one sort control on phones: the combined menu shows, the desktop pair hides', () => {
    expect(ruleBody(css, '.qf-sort-phone')).toMatch(/display:\s*none/);
    expect(ruleBody(phone, '.qf-sort')).toMatch(/display:\s*none/);
    expect(ruleBody(phone, '.qf-sort-phone')).toMatch(/display:\s*inline-flex/);
    // The phone rules come after the base rules, so they win at equal specificity.
    expect(css.indexOf('.qf-sort-phone { display: none; }')).toBeLessThan(css.indexOf('@media (max-width: 767px)'));
  });

  it('keeps every phone control at least 44px tall and inputs at 16px (no iOS zoom)', () => {
    expect(ruleBody(phone, '.qf-sort-phone select')).toMatch(/height:\s*44px/);
    expect(ruleBody(phone, '.qf-sort-phone select')).toMatch(/font-size:\s*16px/);
    expect(ruleBody(phone, '.qf-seg button')).toMatch(/min-height:\s*44px/);
    expect(ruleBody(phone, '.qf-chip')).toMatch(/min-height:\s*44px/);
    expect(phone).toMatch(/\.qf-icon-btn, \.qf-back \{[^}]*min-height:\s*44px/);
    expect(ruleBody(phone, '.qf-search input')).toMatch(/font-size:\s*16px/);
  });

  it('keeps list and preview content clear of the home indicator when the tab bar collapses', () => {
    expect(phone).toMatch(/\.qf-list,\s*\.qf-preview \{ padding-bottom: calc\(16px \+ env\(safe-area-inset-bottom, 0px\)\); \}/);
    expect(phone).toContain('.qf-skeleton li:nth-child(n + 7) { display: none; }');
  });

  it('lets the toolbar wrap rather than clip on narrow phones', () => {
    expect(ruleBody(css, '.qf-toolbar')).toMatch(/flex-wrap:\s*wrap/);
    expect(ruleBody(phone, '.qf-seg')).not.toMatch(/min-width:\s*0/);
  });

  it('styles the row list without bullets and keeps colors on tokens', () => {
    expect(ruleBody(css, '.qf-rows')).toMatch(/list-style:\s*none/);
    for (const body of [ruleBody(phone, '.qf-sort-phone select'), ruleBody(css, '.qf-rows')]) {
      expect(body).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
  });
});
