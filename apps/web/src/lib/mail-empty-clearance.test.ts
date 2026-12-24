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
   * Budget against the 175px sticky header measured in the browser, plus an active
   * filter strip when present. The live browser check also measures the actual button.
   */
  it.each([[578, 175], [578, 227], [740, 227]] as const)('on a %ipx pane with a %ipx header the clear action ends above the pill', (pane, sticky) => {
    const globals = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const shell = readFileSync(new URL('../styles/shell.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const num = (css: string, re: RegExp) => Number(re.exec(css)?.[1]);
    const tabbar = num(shell, /--tabbar-h:\s*(\d+)px/);
    const btnSm = num(phone, /\.list-scroll > \.empty-state \.btn \{\s*min-height:\s*(\d+)px/);
    expect(btnSm).toBeGreaterThanOrEqual(44);
    const gap = num(globals, /\.empty-state \{[^}]*gap:\s*(\d+)px/);
    const art = num(phone, /\.list-scroll > \.empty-state \.empty-art \{\s*width:\s*\d+px;\s*height:\s*(\d+)px/);
    const pad = num(phone, /\.list-scroll > \.empty-state \{[^}]*padding-top:\s*(\d+)px/);
    const end = num(scroller, /padding-bottom:\s*(\d+)px/);
    for (const value of [tabbar, btnSm, gap, art, pad, end]) expect(Number.isFinite(value)).toBe(true);

    // The list scroller spans from below nothing (no phone top bar) to the tab bar top.
    const scrollerHeight = pane - tabbar;
    // Include the icon's bottom margin, two rounded copy lines and the action's margin.
    const content = art + 4 + 20 + 2 * 18 + 6 + btnSm + 3 * gap;
    const area = scrollerHeight - sticky - end;
    const top = sticky + Math.max(pad, (area - content) / 2);
    const buttonBottom = top + content;
    const pillTop = scrollerHeight - 16 - 52;
    expect(area).toBeGreaterThanOrEqual(content + 2 * pad);
    expect(buttonBottom).toBeLessThan(pillTop);
  });
});
