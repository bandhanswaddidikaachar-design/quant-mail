import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('../../styles/calendar.css', import.meta.url)), 'utf8');

/** Body of the first rule whose selector list is exactly `selector`. */
function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css);
  return match?.[1] ?? '';
}

const px = (body: string) => Number(/padding-bottom:\s*(\d+)px/.exec(body)?.[1] ?? 0);

describe('calendar month and agenda bottom clearance on phones', () => {
  it('the New event button is 56px tall at bottom 16px, so it occupies 72px from the bottom', () => {
    const fab = ruleBody('.qm-cal-fab');
    expect(fab).toMatch(/position:\s*absolute/);
    expect(fab).toMatch(/bottom:\s*16px/);
    expect(fab).toMatch(/height:\s*56px/);
  });

  it('the phone month grid keeps its last row scrollable above the button', () => {
    const month = ruleBody('.qm-cal.mobile .qm-cal-month-grid');
    expect(month).toMatch(/grid-template-rows:\s*repeat\(6,\s*minmax\(56px,\s*1fr\)\)/);
    expect(px(month)).toBeGreaterThanOrEqual(16 + 56);
  });

  it('uses the same clearance as the Agenda list', () => {
    const month = px(ruleBody('.qm-cal.mobile .qm-cal-month-grid'));
    const agenda = px(ruleBody('.qm-cal-agenda-scroll'));
    expect(agenda).toBeGreaterThan(0);
    expect(month).toBe(agenda);
  });

  it('does not add the padding to the desktop month grid', () => {
    expect(px(ruleBody('.qm-cal-month-grid'))).toBe(0);
  });
});
