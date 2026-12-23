import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SHEET_QUERY, sheetFrame, sheetHeight } from './sheet';

/**
 * Wave 67 item 2: the live audit measured the Quanty sheet ending 28px below the viewport. That is exactly
 * the first frame of its 200ms entrance animation (translateY(28px)), because getBoundingClientRect includes
 * the transform. These tests pin what is true AT REST so a real overshoot cannot hide behind that explanation:
 * the animation ends on the identity transform, it is a one-shot (no fill that would keep the offset), and the
 * frame and heights computed from the visible viewport never extend past its bottom.
 */

const here = dirname(fileURLToPath(import.meta.url));
const read = (...parts: string[]) => readFileSync(resolve(here, ...parts), 'utf8').replace(/\r\n/g, '\n');

const globals = read('..', '..', 'app', 'globals.css');
const quantyCss = read('..', '..', 'styles', 'quanty.css');

/** Body of `@keyframes <name> { ... }`, brace matched, or null. */
function keyframes(css: string, name: string): string | null {
  const at = css.indexOf(`@keyframes ${name}`);
  if (at === -1) return null;
  const open = css.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  return null;
}

/** Declarations of one keyframe step (`from` or `to`). */
function step(body: string, which: 'from' | 'to'): string | null {
  const m = new RegExp(`${which}\\s*\\{([^}]*)\\}`).exec(body);
  return m ? (m[1] ?? '') : null;
}

/** True when the final keyframe leaves the element where its layout puts it. */
function endsAtRest(body: string): boolean {
  const to = step(body, 'to') ?? '';
  const transformIsRest = /transform:\s*(none|translateY\(0(px)?\)|translate\(0(px)?,\s*0(px)?\))/.test(to);
  const opacityIsRest = !/opacity/.test(to) || /opacity:\s*1\b/.test(to);
  return transformIsRest && opacityIsRest;
}

describe('Quanty sheet entrance animation', () => {
  const body = keyframes(globals, 'qmQuantySheetUp') ?? '';

  it('starts 28px low and ends on the identity transform at full opacity', () => {
    expect(body).not.toBe('');
    expect(step(body, 'from')).toMatch(/translateY\(28px\)/);
    expect(endsAtRest(body)).toBe(true);
  });

  it('the check itself rejects a keyframe that would leave the sheet offset (negative control)', () => {
    expect(endsAtRest('from { transform: translateY(28px); } to { transform: translateY(10px); opacity: 1; }')).toBe(false);
    expect(endsAtRest('from { transform: translateY(28px); } to { transform: translateY(0); opacity: 0.6; }')).toBe(false);
    expect(endsAtRest('from { transform: translateY(28px); } to { transform: translateY(0); opacity: 1; }')).toBe(true);
  });

  it('is a one-shot of 200ms with no fill mode, so the offset is never kept after it ends', () => {
    const uses = globals.split('\n').filter((line) => line.includes('animation: qmQuantySheetUp'));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) {
      expect(line).toMatch(/qmQuantySheetUp 200ms/);
      expect(line).not.toMatch(/\b(infinite|forwards|both|backwards)\b/);
    }
  });

  it('is switched off when the user prefers reduced motion, so a reduced-motion measurement is at rest at once', () => {
    const reduced = globals.slice(globals.indexOf('@media (prefers-reduced-motion: reduce)', globals.indexOf('.qm-quanty-drawer')));
    expect(reduced).toMatch(/\.qm-quanty-drawer[\s\S]*?animation:\s*none/);
  });
});

describe('Quanty sheet geometry at rest', () => {
  it('the phone overlay frame ends at or above the visible bottom for any viewport', () => {
    const cases: Array<{ layout: number; top: number; height: number }> = [
      { layout: 578, top: 0, height: 578 },
      { layout: 844, top: 0, height: 844 },
      { layout: 844, top: 40, height: 500 },
      { layout: 740, top: 0, height: 740 },
      { layout: 667, top: 24, height: 300 },
    ];
    for (const { layout, top, height } of cases) {
      const frame = sheetFrame({ top, height });
      expect(frame.top + frame.height, JSON.stringify({ layout, top, height })).toBeLessThanOrEqual(top + height);
      expect(frame.top + frame.height).toBeLessThanOrEqual(layout);
    }
  });

  it('at the audit viewport (578px) the half sheet is 289px tall and rests exactly on the bottom', () => {
    const frame = sheetFrame({ top: 0, height: 578 });
    const half = sheetHeight('half', frame.height);
    expect(half).toBe(289);
    // The audited box (top 317, height 289) is this resting position minus the 28px first animation frame.
    expect(frame.top + frame.height - half).toBe(289);
    expect(317 - 28).toBe(289);
    expect(317 + 289 - 28).toBe(frame.top + frame.height);
  });

  it('no snap is ever taller than the frame it lives in', () => {
    for (const height of [0, 120, 320, 578, 740, 844, 1024]) {
      for (const snap of ['closed', 'half', 'full'] as const) {
        expect(sheetHeight(snap, height), `${snap} @ ${height}`).toBeLessThanOrEqual(height);
      }
    }
  });
});

describe('Quanty sheet stylesheet at rest', () => {
  it('the drawer never grows past its overlay, and the overlay sits on the visible area only on phones', () => {
    const idx = quantyCss.indexOf(`@media ${SHEET_QUERY}`);
    expect(idx).toBeGreaterThan(-1);
    const phone = quantyCss.slice(idx);
    expect(phone).toMatch(/\.qm-quanty-drawer\.is-sheet\s*\{[^}]*max-height:\s*100%/);
    expect(phone).toMatch(/\.qm-quanty-overlay\.is-sheet-overlay\s*\{[^}]*overflow:\s*hidden/);
  });

  it('the inline frame is the only place the overlay bottom is released', () => {
    const drawer = read('..', 'QuantyDrawer.tsx');
    expect(drawer).toContain("{ ...sheetFrame(viewport), bottom: 'auto' }");
    expect(quantyCss).not.toMatch(/\.qm-quanty-overlay[^{]*\{[^}]*bottom:\s*auto/);
  });
});
