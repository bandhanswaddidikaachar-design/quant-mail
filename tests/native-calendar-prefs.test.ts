import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CALENDAR_VIEW_OPTIONS,
  DEFAULT_CALENDAR_PREFS,
  calendarWindow,
  normalizeCalendarPrefs,
  shiftDate,
  timedColumns,
  toggleWorkDay,
  viewFromPref,
  weekColumns,
  workHoursFor,
  workWeekColumns,
} from '../apps/mobile/src/lib/calendar-views.js';
import { addDays, dateKey, monthGridStart } from '../apps/mobile/src/components/calendar/dates.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const calendarScreen = read('../apps/mobile/src/screens/CalendarScreen.tsx');
const prefsScreen = read('../apps/mobile/src/screens/settings/CalendarPrefsScreen.tsx');

const localNoon = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12, 0, 0);
const keys = (dates: Date[]) => dates.map(dateKey);
const dec23 = localNoon(2026, 12, 23); // Wednesday
const dec19 = localNoon(2026, 12, 19); // Saturday (start of a Saturday week)
const dec26 = localNoon(2026, 12, 26); // Saturday
const dec27 = localNoon(2026, 12, 27); // Sunday
const dec28 = localNoon(2026, 12, 28); // Monday

describe('normalizeCalendarPrefs', () => {
  it('returns safe defaults when stored prefs are missing or malformed', () => {
    expect(normalizeCalendarPrefs(undefined)).toEqual(DEFAULT_CALENDAR_PREFS);
    expect(normalizeCalendarPrefs(null)).toEqual(DEFAULT_CALENDAR_PREFS);
    expect(normalizeCalendarPrefs({} as any)).toEqual(DEFAULT_CALENDAR_PREFS);
    expect(
      normalizeCalendarPrefs({
        weekStart: 9 as any,
        workDays: [] as any,
        defaultView: 'agenda' as any,
        workStart: 'bad',
        workEnd: '25:99',
      })
    ).toEqual(DEFAULT_CALENDAR_PREFS);
  });

  it('keeps valid stored prefs, sorts/dedupes work days and preserves timeZone', () => {
    const normalized = normalizeCalendarPrefs({
      weekStart: 1,
      workDays: [5, 1, 1, 9, -1, 2.5, 3] as any,
      workStart: '08:15',
      workEnd: '16:45',
      defaultView: 'week',
      timeZone: 'Asia/Kolkata',
    });
    expect(normalized).toEqual({
      weekStart: 1,
      workDays: [1, 3, 5],
      workStart: '08:15',
      workEnd: '16:45',
      defaultView: 'week',
      timeZone: 'Asia/Kolkata',
    });
    expect(normalizeCalendarPrefs({ weekStart: 6, timeZone: '' }).timeZone).toBeUndefined();
  });

  it('resets inverted work hours to the default band while keeping other valid fields', () => {
    const normalized = normalizeCalendarPrefs({
      weekStart: 6,
      workDays: [0, 6],
      workStart: '17:00',
      workEnd: '09:00',
      defaultView: 'month',
    });
    expect(normalized).toEqual({
      weekStart: 6,
      workDays: [0, 6],
      workStart: '09:00',
      workEnd: '17:00',
      defaultView: 'month',
    });
  });
});

describe('view selection and options', () => {
  it('lists Agenda, Day, 3 Day, Week, Work week and Month', () => {
    expect(CALENDAR_VIEW_OPTIONS.map((o) => [o.value, o.label])).toEqual([
      ['agenda', 'Agenda'],
      ['day', 'Day'],
      ['threeDay', '3 Day'],
      ['week', 'Week'],
      ['workweek', 'Work week'],
      ['month', 'Month'],
    ]);
  });

  it('maps saved default views and falls back to workweek for unknown values', () => {
    expect(viewFromPref('day')).toBe('day');
    expect(viewFromPref('workweek')).toBe('workweek');
    expect(viewFromPref('week')).toBe('week');
    expect(viewFromPref('month')).toBe('month');
    expect(viewFromPref('agenda')).toBe('workweek');
    expect(viewFromPref(undefined)).toBe('workweek');
    expect(viewFromPref(42 as any)).toBe('workweek');
  });
});

describe('week and work-week columns', () => {
  it('starts week columns on the configured first day of week', () => {
    expect(keys(weekColumns(dec23, 0))).toEqual([
      '2026-12-20',
      '2026-12-21',
      '2026-12-22',
      '2026-12-23',
      '2026-12-24',
      '2026-12-25',
      '2026-12-26',
    ]);
    expect(keys(weekColumns(dec23, 1))).toEqual([
      '2026-12-21',
      '2026-12-22',
      '2026-12-23',
      '2026-12-24',
      '2026-12-25',
      '2026-12-26',
      '2026-12-27',
    ]);
    expect(keys(weekColumns(dec23, 6))).toEqual([
      '2026-12-19',
      '2026-12-20',
      '2026-12-21',
      '2026-12-22',
      '2026-12-23',
      '2026-12-24',
      '2026-12-25',
    ]);
  });

  it('filters workweek columns by prefs.workDays in week order', () => {
    const prefs = { weekStart: 0, workDays: [1, 2, 3, 4, 5] };
    expect(keys(workWeekColumns(dec23, prefs))).toEqual([
      '2026-12-21',
      '2026-12-22',
      '2026-12-23',
      '2026-12-24',
      '2026-12-25',
    ]);
    // With a Saturday-start week, Sat/Sun are the first days, so Wednesday has passed the
    // last work day and rolls to the coming weekend (same rule as the web calendar).
    expect(keys(workWeekColumns(dec23, { weekStart: 6, workDays: [0, 6] }))).toEqual([
      '2026-12-26',
      '2026-12-27',
    ]);
    expect(keys(workWeekColumns(dec19, { weekStart: 6, workDays: [0, 6] }))).toEqual([
      '2026-12-19',
      '2026-12-20',
    ]);
    expect(keys(workWeekColumns(dec23, { weekStart: 1, workDays: [1, 3, 5] }))).toEqual([
      '2026-12-21',
      '2026-12-23',
      '2026-12-25',
    ]);
    // Columns follow the configured weekday order, not numeric workDays order.
    expect(keys(workWeekColumns(dec23, { weekStart: 0, workDays: [6, 0, 5] }))).toEqual([
      '2026-12-20',
      '2026-12-25',
      '2026-12-26',
    ]);
    expect(keys(workWeekColumns(dec23, { weekStart: 1, workDays: [5, 1, 3] }))).toEqual([
      '2026-12-21',
      '2026-12-23',
      '2026-12-25',
    ]);
  });

  it('advances to the coming work week after the last work day (web parity)', () => {
    const prefs = { weekStart: 0, workDays: [1, 2, 3, 4, 5] };
    expect(keys(workWeekColumns(dec26, prefs))).toEqual([
      '2026-12-28',
      '2026-12-29',
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
    ]);
    // Saturday is still inside a Sunday-start work week that includes Saturday.
    expect(keys(workWeekColumns(dec26, { weekStart: 0, workDays: [0, 6] }))).toEqual([
      '2026-12-20',
      '2026-12-26',
    ]);
    expect(keys(workWeekColumns(dec27, { weekStart: 1, workDays: [1, 3, 5] }))).toEqual([
      '2026-12-28',
      '2026-12-30',
      '2027-01-01',
    ]);
  });

  it('falls back to Mon-Fri columns for empty workDays and to the anchor day when none match', () => {
    const empty = { weekStart: 0, workDays: [] as number[] };
    expect(keys(workWeekColumns(dec23, empty))).toEqual([
      '2026-12-21',
      '2026-12-22',
      '2026-12-23',
      '2026-12-24',
      '2026-12-25',
    ]);
    // Impossible to get zero when falling back, but a custom weekStart/workDays with a single
    // day outside the anchor's week still returns a non-empty day list (never an empty grid).
    const single = { weekStart: 1, workDays: [0] };
    expect(workWeekColumns(dec23, single).length).toBeGreaterThan(0);
    expect(dateKey(timedColumns('workweek', dec28, empty)[0]!)).toBe('2026-12-28');
  });
});

describe('timedColumns', () => {
  it('returns explicit columns for day, 3 Day, Week and Work week', () => {
    const prefs = { weekStart: 1, workDays: [1, 3, 5] };
    expect(keys(timedColumns('day', dec23, prefs))).toEqual(['2026-12-23']);
    expect(keys(timedColumns('threeDay', dec23, prefs))).toEqual(['2026-12-23', '2026-12-24', '2026-12-25']);
    expect(keys(timedColumns('week', dec23, prefs))).toHaveLength(7);
    expect(keys(timedColumns('week', dec23, prefs))[0]).toBe('2026-12-21');
    expect(keys(timedColumns('workweek', dec23, prefs))).toEqual([
      '2026-12-21',
      '2026-12-23',
      '2026-12-25',
    ]);
    expect(keys(timedColumns('agenda', dec23, prefs))).toEqual(['2026-12-23']);
    expect(keys(timedColumns('month', dec23, prefs))).toEqual(['2026-12-23']);
  });
});

describe('calendarWindow', () => {
  it('always covers the month grid, agenda span and every visible column', () => {
    for (const weekStart of [0, 1, 6]) {
      for (const workDays of [[1, 2, 3, 4, 5], [0, 6], [2, 4]]) {
        const prefs = { weekStart, workDays };
        for (let dayNum = 1; dayNum <= 31; dayNum += 1) {
          const selected = localNoon(2026, 12, dayNum);
          const { start, end } = calendarWindow(selected, prefs, 30);
          const gridStart = monthGridStart(selected, weekStart);
          expect(start.getTime()).toBeLessThanOrEqual(gridStart.getTime());
          expect(start.getTime()).toBeLessThanOrEqual(selected.getTime());
          expect(end.getTime()).toBeGreaterThan(addDays(gridStart, 41).getTime());
          expect(end.getTime()).toBeGreaterThan(addDays(selected, 30).getTime());
          for (const col of [...weekColumns(selected, weekStart), ...workWeekColumns(selected, prefs)]) {
            expect(col.getTime()).toBeGreaterThanOrEqual(start.getTime());
            expect(addDays(col, 1).getTime()).toBeLessThanOrEqual(end.getTime());
          }
        }
      }
    }
  });
});

describe('shiftDate', () => {
  it('steps by month, day, three days or week per view', () => {
    const jan31 = new Date(2027, 0, 31, 12, 0, 0);
    expect(dateKey(shiftDate('month', jan31, 1))).toBe('2027-02-28');
    expect(dateKey(shiftDate('month', jan31, -1))).toBe('2026-12-31');
    expect(dateKey(shiftDate('day', dec23, 1))).toBe('2026-12-24');
    expect(dateKey(shiftDate('day', dec23, -1))).toBe('2026-12-22');
    expect(dateKey(shiftDate('threeDay', dec23, 1))).toBe('2026-12-26');
    expect(dateKey(shiftDate('threeDay', dec23, -1))).toBe('2026-12-20');
    expect(dateKey(shiftDate('week', dec23, 1))).toBe('2026-12-30');
    expect(dateKey(shiftDate('workweek', dec23, -1))).toBe('2026-12-16');
    expect(dateKey(shiftDate('agenda', dec23, 1))).toBe('2026-12-30');
    // Does not mutate the input date.
    expect(dateKey(dec23)).toBe('2026-12-23');
  });
});

describe('workHoursFor', () => {
  it('maps HH:MM to a minutes band and sanitizes bad input', () => {
    expect(workHoursFor(DEFAULT_CALENDAR_PREFS)).toEqual({ startMin: 540, endMin: 1020 });
    expect(workHoursFor({ workStart: '10:30', workEnd: '14:15' })).toEqual({ startMin: 630, endMin: 855 });
    expect(workHoursFor({ workStart: 'bad', workEnd: '25:99' })).toEqual({ startMin: 540, endMin: 1020 });
    const inverted = workHoursFor({ workStart: '17:00', workEnd: '09:00' });
    expect(inverted).toEqual({ startMin: 540, endMin: 1020 });
  });
});

describe('toggleWorkDay', () => {
  it('keeps at least one work day and sorts added days', () => {
    expect(toggleWorkDay([1, 2, 3, 4, 5], 2)).toEqual({ workDays: [1, 3, 4, 5], error: null });
    expect(toggleWorkDay([1], 1)).toEqual({ workDays: [1], error: 'Keep at least one work day.' });
    expect(toggleWorkDay([3, 5], 0)).toEqual({ workDays: [0, 3, 5], error: null });
    expect(toggleWorkDay([1], 1).workDays).not.toBe([1]);
  });
});

describe('calendar screen and settings wiring', () => {
  it('CalendarScreen consumes calendar prefs at focus without overwriting a picked view', () => {
    expect(calendarScreen).toContain('useFocusEffect(');
    expect(calendarScreen).toContain('readCachedPrefs()');
    expect(calendarScreen).toContain('fetchPrefs()');
    expect(calendarScreen).toContain('viewPicked.current = false;');
    expect(calendarScreen).toContain('if (!viewPicked.current) setView(viewFromPref(next.defaultView));');
    expect(calendarScreen).toContain('viewPicked.current = true;');
    // Reset happens before either async prefs read, and each load is gated by the focus lifetime.
    const focusStart = calendarScreen.indexOf('useFocusEffect(');
    const pickedReset = calendarScreen.indexOf('viewPicked.current = false;');
    const cachedRead = calendarScreen.indexOf('readCachedPrefs()');
    const remoteRead = calendarScreen.indexOf('fetchPrefs()');
    expect(pickedReset).toBeGreaterThan(focusStart);
    expect(pickedReset).toBeLessThan(cachedRead);
    expect(cachedRead).toBeLessThan(remoteRead);
    expect(calendarScreen).toContain('if (alive) applyCalendarPrefs(cached.calendar);');
    expect(calendarScreen).toContain('if (alive) applyCalendarPrefs(remote.calendar);');
  });

  it('CalendarScreen wires weekStart, work-week columns, work hours and the new view options', () => {
    expect(calendarScreen).toContain('weekStart={calPrefs.weekStart}');
    expect(calendarScreen).toContain('dayDates={timedColumnsForView}');
    expect(calendarScreen).toContain('workDays={calPrefs.workDays}');
    expect(calendarScreen).toContain('workHours={workHours}');
    expect(calendarScreen).toContain('onSelectDay=');
    expect(calendarScreen).toContain("view === 'week' || view === 'workweek'");
    expect(calendarScreen).toContain('CALENDAR_VIEW_OPTIONS.map');
    expect(calendarScreen).toContain('shiftDate(view, prev, direction)');
  });

  it('CalendarScreen keeps the header usable on narrow screens and with large fonts', () => {
    expect(calendarScreen).toContain('minHeight: 44');
    expect(calendarScreen).not.toContain('height: 40');
    expect(calendarScreen).toContain('numberOfLines={2}');
    expect(calendarScreen).toContain('maxFontSizeMultiplier={1.3}');
    expect(calendarScreen).toContain('hitSlop=');
  });

  it('CalendarPrefsScreen validates loaded prefs and protects the last work day', () => {
    expect(prefsScreen).toContain('normalizeCalendarPrefs(prefs.calendar)');
    expect(prefsScreen).toContain('toggleWorkDay(workDays, d)');
    expect(prefsScreen).toContain('if (result.error)');
    expect(prefsScreen).toContain('export { DEFAULT_CALENDAR_PREFS };');
  });
});
