import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { listEndClearance, restGapAboveRow, type FabGeometry } from './fab-clearance';
import { SCROLL_MIN_OVERFLOW_PX, createScrollChromeState, stepScrollChrome } from './scroll-chrome';

const shell = readFileSync(new URL('../styles/shell.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const mail = readFileSync(new URL('../styles/mail.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const app = readFileSync(new URL('../components/MailApp.tsx', import.meta.url), 'utf8');
const list = readFileSync(new URL('../components/MailList.tsx', import.meta.url), 'utf8');

/** Body of the first rule whose selector line is exactly `selector {` (two-space indent in media). */
function ruleBody(css: string, selector: string): string {
  const start = css.indexOf(`  ${selector} {\n`);
  if (start < 0) return '';
  const open = css.indexOf('{', start);
  return css.slice(open + 1, css.indexOf('}', open));
}

function px(body: string, prop: string): number {
  const match = new RegExp(`(?:^|\\n)\\s*${prop}:\\s*(\\d+)px;`).exec(body);
  return match?.[1] ? Number(match[1]) : Number.NaN;
}

/** Vertical FAB geometry read from the live shell.css phone rule. */
function fabFromSource(): FabGeometry {
  const fab = ruleBody(shell, '.qm-fab');
  const offset = /bottom:\s*calc\(var\(--tabbar-h\)\s*\+\s*(\d+)px/.exec(fab)?.[1];
  return { height: px(fab, 'height'), offset: Number(offset) };
}

/** Body of the first `@media (max-width: 767px)` block, by brace matching. */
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

describe('fab clearance math', () => {
  it('clears the fixed row plus a margin under the last item', () => {
    expect(listEndClearance({ height: 52, offset: 16 })).toBe(80);
    expect(listEndClearance({ height: 52, offset: 16 }, 0)).toBe(68);
  });

  it('leaves the pager and last row clear of the pill/FAB row at rest at the end', () => {
    const fab = { height: 52, offset: 16 };
    expect(restGapAboveRow(fab, listEndClearance(fab))).toBe(12);
    expect(restGapAboveRow(fab, 60)).toBeLessThan(0);
  });
});

describe('mail.css matches the live FAB geometry', () => {
  const fab = fabFromSource();
  const phone = phoneBlock(mail);
  const scroller = ruleBody(phone, ".qm-suite[data-module='mail'] .list-scroll");

  it('reads real numbers from shell.css', () => {
    expect(fab).toEqual({ height: 52, offset: 16 });
  });

  it('pads the end of the phone mail list by exactly the clearance', () => {
    expect(px(scroller, 'padding-bottom')).toBe(listEndClearance(fab));
    expect(px(scroller, 'scroll-padding-bottom')).toBe(listEndClearance(fab));
  });

  it('only renders the FAB where the padding applies (mail, reader closed)', () => {
    expect(app).toMatch(/\{view === 'mail' && !readerOpen \? \(\s*<button type="button" className="qm-fab"/);
  });

  it('keeps the clearance constant: no chrome-state padding swap and no reclaim override (#501)', () => {
    expect(/data-chrome-hidden='true'\][^{]*\.list-scroll\s*\{/.test(phone)).toBe(false);
    expect(list.includes('data-chrome-reclaim')).toBe(false);
    const owner = readFileSync(new URL('./mail-scroll-owner.ts', import.meta.url), 'utf8');
    expect(owner).toMatch(/stepScrollChrome\(prev, el\.scrollTop, \{ maxScrollTop: el\.scrollHeight - el\.clientHeight \}\)/);
    expect(owner.includes('reclaimPx')).toBe(false);
  });

  it('is end-of-list room only: the scroller still runs to the viewport bottom (no margin or fixed height)', () => {
    expect(/margin-bottom|height:|max-height/.test(scroller)).toBe(false);
    expect(/position:\s*fixed/.test(ruleBody(shell, '.qm-fab'))).toBe(true);
  });

  it('does not oscillate on a list with 180-244px of overflow (constant padding, shell reclaim only)', () => {
    const now = (ms: number) => ({ now: ms });
    for (const overflow of [180, 200, 244]) {
      let state = createScrollChromeState();
      const toggles: boolean[] = [];
      // Scroll to the end and sit there with tiny bounces, as iOS does.
      const samples = [60, 120, overflow, overflow - 2, overflow, overflow - 1, overflow];
      samples.forEach((y, index) => {
        const next = stepScrollChrome(state, y, { maxScrollTop: overflow, ...now(1000 + index * 50) });
        if (next.hidden !== state.hidden) toggles.push(next.hidden);
        state = next;
      });
      // At most one hide; never hide-show-hide while resting at the end.
      expect(toggles.length).toBeLessThanOrEqual(1);
      expect(overflow).toBeGreaterThanOrEqual(SCROLL_MIN_OVERFLOW_PX);
    }
  });
});

describe('pager placement (Wave 66: pager scrolls with the list on phones)', () => {
  const phone = phoneBlock(mail);

  it('renders the pager once inside the scroller and once as the fixed footer', () => {
    const inside = list.slice(list.indexOf('className="list-scroll"'), list.indexOf("renderPager('list-foot')"));
    expect(inside).toContain("renderPager('list-foot list-foot-inline')");
    expect(list.match(/renderPager\('/g)).toHaveLength(2);
  });

  it('shows only the in-scroller pager on phones', () => {
    expect(ruleBody(phone, ".qm-suite[data-module='mail'] .list > .list-foot")).toMatch(/display:\s*none;/);
    expect(ruleBody(phone, ".qm-suite[data-module='mail'] .list-foot-inline")).toMatch(/display:\s*flex;/);
  });

  it('hides the in-scroller pager from 768px up', () => {
    const wide = mail.slice(mail.lastIndexOf('@media (min-width: 768px)'));
    // The hide may be a grouped selector (".mail-phone-head,\n  .list-foot-inline {").
    expect(wide).toMatch(/\.list-foot-inline\s*(?:,[^{]*)?\{\s*display:\s*none;/);
  });

  it('drops the old 184px right padding that kept the pager beside the FAB', () => {
    expect(phone.includes('padding-right: 184px')).toBe(false);
  });
});
