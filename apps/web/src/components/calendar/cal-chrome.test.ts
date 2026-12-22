import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CHROME_RETRACTING_VIEWS, calendarChromeLocked } from './cal-chrome';
import type { ViewKey } from './cal-utils';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const MOBILE: ViewKey[] = ['agenda', 'day', '3day', 'month'];
const DESKTOP: ViewKey[] = ['day', 'workweek', 'week', 'month'];

describe('calendarChromeLocked', () => {
  it('on a phone only Agenda may retract the shell chrome', () => {
    const table = MOBILE.map((view) => [view, calendarChromeLocked({ isMobile: true, view, overlayOpen: false })]);
    expect(table).toEqual([
      ['agenda', false],
      ['day', true],
      ['3day', true],
      ['month', true],
    ]);
  });

  it('any open overlay locks the chrome in every view, Agenda included', () => {
    for (const view of MOBILE) expect(calendarChromeLocked({ isMobile: true, view, overlayOpen: true })).toBe(true);
  });

  it('desktop views are never in a retracting state', () => {
    for (const view of DESKTOP) expect(calendarChromeLocked({ isMobile: false, view, overlayOpen: false })).toBe(true);
  });

  it('keeps the retracting set to exactly Agenda', () => {
    expect([...CHROME_RETRACTING_VIEWS]).toEqual(['agenda']);
  });
});

describe('calendar mobile chrome wiring (source and stylesheet text)', () => {
  const app = read('./CalendarApp.tsx');
  const css = read('../../styles/calendar.css');

  it('CalendarApp derives its lock from the helper and releases the shell chrome when locked', () => {
    expect(app).toMatch(/calendarChromeLocked\(\{ isMobile, view: effectiveView, overlayOpen \}\)/);
    // The lock effect must call back with hidden=false so a bar hidden in Agenda returns on a view switch.
    expect(app).toMatch(/if \(chromeLocked\) \{[\s\S]{0,160}onChromeHiddenChange\?\.\(false\)/);
    // The scroll handler still passes the lock to the controller.
    expect(app).toMatch(/stepScrollChrome\(prev, scrollTop, \{ lockedVisible: chromeLocked/);
  });

  it('no calendar rule hides the in-page header or view bar from the shell chrome flag', () => {
    const hidingRules = css
      .split('}')
      .filter((rule) => /data-chrome-hidden/.test(rule) && /qm-cal-m-(head|bar|search)/.test(rule));
    expect(hidingRules).toEqual([]);
  });
});
