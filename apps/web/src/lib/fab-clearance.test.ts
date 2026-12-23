import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { footFits, footRightClearance, listEndClearance, type FabGeometry } from './fab-clearance';

const shell = readFileSync(new URL('../styles/shell.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const mail = readFileSync(new URL('../styles/mail.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const app = readFileSync(new URL('../components/MailApp.tsx', import.meta.url), 'utf8');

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

/** FAB geometry read from the live shell.css phone rule and the MailApp icon size. */
function fabFromSource(): FabGeometry {
  const fab = ruleBody(shell, '.qm-fab');
  const label = ruleBody(shell, '.qm-fab-label');
  const offset = /bottom:\s*calc\(var\(--tabbar-h\)\s*\+\s*(\d+)px/.exec(fab)?.[1];
  const pad = /padding:\s*0\s+(\d+)px\s+0\s+(\d+)px;/.exec(fab);
  const icon = /<button type="button" className="qm-fab"[\s\S]{0,200}<ComposeIcon size=\{(\d+)\}/.exec(app)?.[1];
  return {
    height: px(fab, 'height'),
    offset: Number(offset),
    right: px(fab, 'right'),
    maxWidth: Number(pad?.[1]) + Number(pad?.[2]) + Number(icon) + px(fab, 'gap') + px(label, 'max-width'),
  };
}

describe('fab clearance math', () => {
  const fab: FabGeometry = { height: 52, offset: 16, right: 16, maxWidth: 160 };

  it('clears the FAB plus a margin under the last row', () => {
    expect(listEndClearance(fab)).toBe(80);
    expect(listEndClearance(fab, 0)).toBe(68);
  });

  it('keeps the pager left of the widest FAB', () => {
    expect(footRightClearance(fab)).toBe(184);
  });

  it('fits the pager (range text + two 30px buttons) at the narrowest phone widths', () => {
    // "51–100" in 11px mono is about 40px; the two pager buttons are 30px each with a 2px gap.
    const content = 40 + 8 + 62;
    for (const width of [320, 360, 390]) expect(footFits(width, content, 12, fab)).toBe(true);
    expect(footFits(280, content, 12, fab)).toBe(false);
  });
});

describe('mail.css matches the live FAB geometry', () => {
  const fab = fabFromSource();
  const phoneStart = mail.indexOf('@media (max-width: 767px)');
  const list = ruleBody(mail.slice(phoneStart), ".qm-suite[data-module='mail'] .list-scroll");
  const foot = ruleBody(mail.slice(phoneStart), ".qm-suite[data-module='mail'] .list-foot");

  it('reads real numbers from shell.css and MailApp', () => {
    expect(fab).toEqual({ height: 52, offset: 16, right: 16, maxWidth: 160 });
  });

  it('pads the end of the phone mail list by exactly the clearance', () => {
    expect(px(list, 'padding-bottom')).toBe(listEndClearance(fab));
    expect(px(list, 'scroll-padding-bottom')).toBe(listEndClearance(fab));
  });

  it('pads the pager by exactly the right clearance', () => {
    expect(px(foot, 'padding-right')).toBe(footRightClearance(fab));
  });

  it('keeps both rules inside the first phone media block', () => {
    const phoneEnd = mail.indexOf('\n}\n', phoneStart);
    const block = mail.slice(phoneStart, phoneEnd);
    expect(block).toContain(".qm-suite[data-module='mail'] .list-scroll {");
    expect(block).toContain(".qm-suite[data-module='mail'] .list-foot {");
  });

  it('only renders the FAB where the padding applies (mail, reader closed)', () => {
    expect(app).toMatch(/\{view === 'mail' && !readerOpen \? \(\s*<button type="button" className="qm-fab"/);
  });
});
