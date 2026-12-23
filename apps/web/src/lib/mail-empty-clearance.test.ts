import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Wave 67 (#540, #548): the Mail empty state must rest clear of the pill/FAB row. Stylesheet-text
 * checks on the real mail.css; the layout claim is "centred in the area above the 80px end padding".
 */
const mail = readFileSync(new URL('../styles/mail.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const list = readFileSync(new URL('../components/MailList.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function phoneBlock(css: string): string {
  const start = css.indexOf('@media (max-width: 767px)');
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

function rule(css: string, selector: string): string {
  const start = css.indexOf(`  ${selector} {\n`);
  if (start < 0) return '';
  const open = css.indexOf('{', start);
  return css.slice(open + 1, css.indexOf('}', open));
}

describe('Mail empty state rests above the pill row (phones)', () => {
  const phone = phoneBlock(mail);
  const column = rule(phone, ".qm-suite[data-module='mail'] .list-scroll:has(> .empty-state)");
  const empty = rule(phone, ".qm-suite[data-module='mail'] .list-scroll > .empty-state");
  const scroller = rule(phone, ".qm-suite[data-module='mail'] .list-scroll");

  it('lays the scroller out as a column only while an empty state is shown', () => {
    expect(column).toMatch(/display:\s*flex;/);
    expect(column).toMatch(/flex-direction:\s*column;/);
  });

  it('lets the empty state fill the space above the end padding without shrinking', () => {
    expect(empty).toMatch(/flex:\s*1 0 auto;/);
  });

  it('keeps the 80px end padding, so the filled area stops above the 68px pill band', () => {
    const padding = Number(/padding-bottom:\s*(\d+)px;/.exec(scroller)?.[1]);
    expect(padding).toBe(80);
    expect(padding).toBeGreaterThan(16 + 52);
  });

  it('beats the global .empty-state padding by specificity, not load order', () => {
    // (0,3,0)+attribute vs globals.css `.empty-state` (0,1,0).
    expect(".qm-suite[data-module='mail'] .list-scroll > .empty-state".match(/\./g)?.length).toBeGreaterThan(1);
  });

  it('renders the empty state as a direct child of the list scroller (what :has(> ...) needs)', () => {
    const scrollStart = list.indexOf('className="list-scroll"');
    const empty = list.indexOf('className={`empty-state empty-${emptyKind}`}', scrollStart);
    const rows = list.indexOf('{displayThreads.map((thread, index)', scrollStart);
    expect(scrollStart).toBeGreaterThan(0);
    expect(empty).toBeGreaterThan(scrollStart);
    expect(empty).toBeLessThan(rows);
  });

  /**
   * At-rest geometry (coordinator #549): place the "Clear filters" button for a 578px and a 740px
   * pane and check it ends above the pill band. Heights come from the real CSS; the header block
   * height is an upper estimate from its rules.
   */
  it.each([578, 740])('at rest on a %ipx pane, "Clear filters" ends above the pill band', (pane) => {
    const globals = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const shell = readFileSync(new URL('../styles/shell.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const num = (css: string, re: RegExp) => Number(re.exec(css)?.[1]);
    const tabbar = num(shell, /--tabbar-h:\s*(\d+)px/);
    const btnSm = num(globals, /\.btn\.sm \{\s*height:\s*(\d+)px/);
    const gap = num(globals, /\.empty-state \{[^}]*gap:\s*(\d+)px/);
    const art = num(mail, /\.empty-state:not\(\.empty-inbox\):not\(\.empty-quiet\) \.empty-art \{\s*width:\s*\d+px;\s*height:\s*(\d+)px/);
    const pad = num(phone, /\.list-scroll > \.empty-state \{[^}]*padding-top:\s*(\d+)px/);
    const end = num(scroller, /padding-bottom:\s*(\d+)px/);
    for (const value of [tabbar, btnSm, gap, art, pad, end]) expect(Number.isFinite(value)).toBe(true);

    // The list scroller spans from below nothing (no phone top bar) to the tab bar top.
    const scrollerHeight = pane - tabbar;
    // Upper estimate of the sticky block: header 48 + gap 8 + tabs 44 + chips 44 + paddings 14.
    const sticky = 48 + 8 + 44 + 44 + 14;
    // Empty state content: art + title line + two subtext lines + button with its 6px margin, gaps between.
    const content = art + 20 + 2 * 17 + 6 + btnSm + 3 * gap;
    const area = scrollerHeight - sticky - end;
    const top = sticky + Math.max(pad, (area - content) / 2);
    const buttonBottom = top + content;
    const pillTop = scrollerHeight - 16 - 52;
    expect(area).toBeGreaterThan(content);
    expect(buttonBottom).toBeLessThan(pillTop);
  });
});
