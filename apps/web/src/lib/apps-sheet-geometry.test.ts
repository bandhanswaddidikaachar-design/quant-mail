import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { phoneAppRows } from './phone-apps';

const shell = readFileSync(new URL('../styles/shell.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const rule = (selector: string) => {
  const at = shell.indexOf(`  ${selector} {`);
  if (at < 0) throw new Error('missing rule ' + selector);
  return shell.slice(at, shell.indexOf('}', at));
};
const px = (body: string, prop: string) => {
  const match = new RegExp(`(?:^|[;\\s])${prop}:\\s*([0-9.]+)px`).exec(body);
  if (!match) throw new Error(`missing ${prop}`);
  return Number(match[1]);
};

describe('Apps sheet at rest (coordinator #578: Settings clipped at 578px)', () => {
  // Arithmetic is tied to the actual phone stylesheet and row list rather than a test-only module.
  const sheet = rule('.qm-apps-sheet');
  const head = rule('.qm-apps-head');
  const headPadding = /padding:\s*(\d+)px\s+(\d+)px\s+(\d+)px\s+(\d+)px/.exec(head);
  if (!headPadding) throw new Error('missing .qm-apps-head padding');
  const closeHeight = px(rule('.qm-apps-close'), 'height');
  const headHeight = Number(headPadding[1]) + Number(headPadding[3]) + closeHeight;
  const rowMin = px(rule('.qm-apps-row'), 'min-height');
  const listRule = rule('.qm-apps-list');
  const listPad = /padding:\s*0\s+(\d+)px\s+(\d+)px/.exec(listRule);
  if (!listPad) throw new Error('missing .qm-apps-list padding');
  const listSidePad = Number(listPad[1]);
  const bottomPad = Number(listPad[2]);
  const borderTop = px(sheet, 'border');
  const maxRule = /max-height:\s*min\(calc\(100dvh - 24px\), 520px\)/.exec(sheet)?.[0] ?? '';
  const rows = phoneAppRows().length;
  const natural = (safeBottom: number) => borderTop + headHeight + rows * rowMin + bottomPad + safeBottom;
  const maxHeight = (height: number) => Math.min(height - 24, 520);

  it('reads the real sheet dimensions from the stylesheet and lists 7 rows', () => {
    expect(rows).toBe(phoneAppRows().length);
    expect(phoneAppRows().at(-1)?.id).toBe('settings');
    expect(borderTop).toBe(1);
    expect(closeHeight).toBeGreaterThanOrEqual(44);
    expect(headHeight).toBe(Number(headPadding[1]) + Number(headPadding[3]) + closeHeight);
    expect(rowMin).toBe(52);
    expect(listSidePad).toBe(8);
    expect(bottomPad).toBe(8);
    expect(maxRule).not.toBe('');
  });

  it('natural height is the border, header, 7 rows and the list padding', () => {
    expect(natural(0)).toBe(borderTop + headHeight + rows * rowMin + bottomPad);
    expect(natural(0)).toBe(431);
    expect(natural(34)).toBe(465);
  });

  it('the old 70dvh limit clipped the last visible row at 578px, which was the audited failure', () => {
    // The sheet is a fixed bottom box: 70% of 578 is 404.6. At scrollTop 0 the list viewport ends
    // before the last row finishes; the trailing list padding adds the rest of the scroll shortfall.
    const oldMax = 0.7 * 578;
    const lastRowClip = borderTop + headHeight + rows * rowMin - oldMax;
    const totalShortfall = natural(0) - oldMax;
    expect(oldMax).toBeLessThan(natural(0));
    expect(lastRowClip).toBeCloseTo(18.4, 5);
    expect(totalShortfall).toBeCloseTo(26.4, 5);
    expect(totalShortfall - lastRowClip).toBeCloseTo(bottomPad, 5);
  });

  it.each([578, 600, 640, 667, 740, 844])('shows every row at %ipx tall with no safe area', (height) => {
    expect(maxHeight(height)).toBeGreaterThanOrEqual(natural(0));
  });

  it.each([578, 640, 740, 844])('shows every row at %ipx tall with a 34px home-indicator inset', (height) => {
    expect(maxHeight(height)).toBeGreaterThanOrEqual(natural(34));
  });

  it('a 400px window must scroll the list, and the shortfall is positive', () => {
    expect(natural(0) - maxHeight(400)).toBeGreaterThan(0);
    expect(sheet).toContain('display: flex;');
    expect(sheet).toContain('flex-direction: column;');
  });

  it('keeps the list shrinkable and scrollable and preserves animation and safe area', () => {
    expect(sheet).toContain('max-height: min(calc(100dvh - 24px), 520px);');
    expect(sheet).toContain('padding-bottom: env(safe-area-inset-bottom, 0px);');
    expect(sheet).toContain('animation: qmAppsSheetUp 200ms');
    expect(listRule).toContain('overflow-y: auto;');
    expect(listRule).toContain('min-height: 0;');
    expect(rule('.qm-apps-row')).toContain('min-height: 52px;');
  });
});
