import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  addDays,
  dateKey,
  formatPickerHourLabel,
  formatPickerMinuteLabel,
  layoutDay,
  monthGridDays,
  monthGridStart,
  normalizeWeekStart,
  occurrencesOnDay,
  startOfWeek,
  weekdayLetters,
  weekdayOrder,
  workDayBand,
} from '../apps/mobile/src/components/calendar/dates.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const monthViews = read('../apps/mobile/src/components/calendar/MonthViews.tsx');
const eventViews = read('../apps/mobile/src/components/calendar/EventViews.tsx');

const localNoon = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12, 0, 0);

describe('calendar week starts', () => {
  it('normalizes invalid week starts to Sunday', () => {
    expect(normalizeWeekStart(0)).toBe(0);
    expect(normalizeWeekStart(1)).toBe(1);
    expect(normalizeWeekStart(6)).toBe(6);
    expect(normalizeWeekStart(undefined)).toBe(0);
    expect(normalizeWeekStart(-1)).toBe(0);
    expect(normalizeWeekStart(7)).toBe(0);
    expect(normalizeWeekStart(1.5)).toBe(0);
    expect(normalizeWeekStart(NaN)).toBe(0);
  });

  it('startOfWeek honors Sunday, Monday and Saturday starts', () => {
    // Wed Dec 23 2026
    const wed = localNoon(2026, 12, 23);
    expect(dateKey(startOfWeek(wed))).toBe('2026-12-20'); // Sunday
    expect(dateKey(startOfWeek(wed, 0))).toBe('2026-12-20');
    expect(dateKey(startOfWeek(wed, 1))).toBe('2026-12-21'); // Monday
    expect(dateKey(startOfWeek(wed, 6))).toBe('2026-12-19'); // Saturday
    // A Sunday belongs to the previous Monday/Saturday week, but is the start of its own Sunday week.
    const sun = localNoon(2026, 12, 27);
    expect(dateKey(startOfWeek(sun, 0))).toBe('2026-12-27');
    expect(dateKey(startOfWeek(sun, 1))).toBe('2026-12-21');
    expect(dateKey(startOfWeek(sun, 6))).toBe('2026-12-26');
    // The returned date is local midnight.
    const start = startOfWeek(wed, 1);
    expect([start.getHours(), start.getMinutes(), start.getSeconds()]).toEqual([0, 0, 0]);
  });

  it('aligns month grids to the configured week start', () => {
    // Dec 2026 starts on Tuesday Dec 1.
    const dec = localNoon(2026, 12, 15);
    expect(dateKey(monthGridStart(dec, 0))).toBe('2026-11-29'); // Sunday
    expect(dateKey(monthGridStart(dec, 1))).toBe('2026-11-30'); // Monday
    expect(dateKey(monthGridStart(dec, 6))).toBe('2026-11-28'); // Saturday
    for (const weekStart of [0, 1, 6]) {
      const days = monthGridDays(dec, weekStart);
      expect(days).toHaveLength(42);
      expect(days[0]!.getDay()).toBe(weekStart);
      expect(days[7]!.getDay()).toBe(weekStart);
      expect(dateKey(days[0]!)).toBe(dateKey(monthGridStart(dec, weekStart)));
      expect(dateKey(days[41]!)).toBe(dateKey(addDays(days[0]!, 41)));
    }
  });

  it('rotates weekday headers to match the week order', () => {
    expect(weekdayOrder(0)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(weekdayOrder(1)).toEqual([1, 2, 3, 4, 5, 6, 0]);
    expect(weekdayOrder(6)).toEqual([6, 0, 1, 2, 3, 4, 5]);
    expect(weekdayLetters(0)).toEqual(['S', 'M', 'T', 'W', 'T', 'F', 'S']);
    expect(weekdayLetters(1)).toEqual(['M', 'T', 'W', 'T', 'F', 'S', 'S']);
    expect(weekdayLetters(6)).toEqual(['S', 'S', 'M', 'T', 'W', 'T', 'F']);
  });
});

describe('calendar work-day hour semantics', () => {
  it('defaults to Mon-Fri 09:00-17:00', () => {
    expect(workDayBand(localNoon(2026, 12, 23))).toEqual({ isWorkDay: true, startMin: 540, endMin: 1020 });
    expect(workDayBand(localNoon(2026, 12, 27))).toEqual({ isWorkDay: false, startMin: 540, endMin: 1020 });
  });

  it('honors custom work days and hours and falls back safely on bad input', () => {
    expect(workDayBand(localNoon(2026, 12, 27), { workDays: [0, 6], workStart: '10:30', workEnd: '14:15' })).toEqual({
      isWorkDay: true,
      startMin: 630,
      endMin: 855,
    });
    expect(workDayBand(localNoon(2026, 12, 23), { workDays: [1] }).isWorkDay).toBe(false);
    expect(workDayBand(localNoon(2026, 12, 23), { workStart: 'bad', workEnd: '25:99' })).toEqual({
      isWorkDay: true,
      startMin: 540,
      endMin: 1020,
    });
    const inverted = workDayBand(localNoon(2026, 12, 23), { workStart: '17:00', workEnd: '09:00' });
    expect(inverted).toEqual({ isWorkDay: true, startMin: 540, endMin: 1020 });
  });
});

describe('calendar event day/hour placement', () => {
  const timed = (start: string, end: string) => ({
    id: start,
    calendarId: 'c',
    occurrenceId: start,
    occurrenceStart: start,
    occurrenceEnd: end,
    title: 't',
    start,
    end,
    isAllDay: false,
  });
  const allDay = (start: string, end: string) => ({
    id: start,
    calendarId: 'c',
    occurrenceId: start,
    occurrenceStart: start,
    occurrenceEnd: end,
    title: 'a',
    start,
    end,
    isAllDay: true,
  });

  it('places overlapping timed events on the right day and minutes', () => {
    const day = localNoon(2026, 12, 23);
    const rangeStart = new Date(2026, 11, 23, 9, 15).toISOString();
    const rangeEnd = new Date(2026, 11, 23, 10, 45).toISOString();
    const [positioned] = layoutDay([timed(rangeStart, rangeEnd) as any], day);
    expect(positioned!.startMin).toBe(555);
    expect(positioned!.endMin).toBe(645);
    // Not shown on the neighbouring day.
    expect(layoutDay([timed(rangeStart, rangeEnd) as any], addDays(day, 1))).toHaveLength(0);
  });

  it('keeps short and normalized last-minute events inside the day grid', () => {
    const day = localNoon(2026, 12, 23);
    const start = new Date(2026, 11, 23, 23, 58).toISOString();
    const end = new Date(2026, 11, 23, 23, 59).toISOString();
    expect(layoutDay([timed(start, end) as any], day)[0]).toMatchObject({ startMin: 1438, endMin: 1440 });
    // eventRange repairs reversed times to a 30-minute event. Its first part must
    // fit the original day; the remainder belongs on the next day.
    const repaired = timed(end, start) as any;
    expect(layoutDay([repaired], day)[0]).toMatchObject({ startMin: 1439, endMin: 1440 });
    expect(layoutDay([repaired], addDays(day, 1))[0]).toMatchObject({ startMin: 0, endMin: 29 });
  });

  it('clamps multi-day events to the visible day column', () => {
    const day = localNoon(2026, 12, 23);
    const overnightStart = new Date(2026, 11, 22, 22, 0).toISOString();
    const overnightEnd = new Date(2026, 11, 23, 2, 30).toISOString();
    const [positioned] = layoutDay([timed(overnightStart, overnightEnd) as any], day);
    expect(positioned!.startMin).toBe(0);
    expect(positioned!.endMin).toBe(150);
  });

  it('matches all-day events stored at UTC midnight to local calendar days', () => {
    const dec23 = new Date(2026, 11, 23);
    const rangeStart = new Date(Date.UTC(2026, 11, 23)).toISOString();
    const rangeEnd = new Date(Date.UTC(2026, 11, 24)).toISOString();
    expect(occurrencesOnDay([allDay(rangeStart, rangeEnd) as any], dec23)).toHaveLength(1);
    expect(occurrencesOnDay([allDay(rangeStart, rangeEnd) as any], addDays(dec23, 1))).toHaveLength(0);
  });

  it('uses singular hour/minute labels only for one', () => {
    expect(formatPickerHourLabel(1)).toBe('1 hour');
    expect(formatPickerHourLabel(12)).toBe('12 hours');
    expect(formatPickerMinuteLabel(1)).toBe('1 minute');
    expect(formatPickerMinuteLabel(0)).toBe('0 minutes');
    expect(formatPickerMinuteLabel(55)).toBe('55 minutes');
  });
});

describe('calendar view components wire the semantics', () => {
  it('rotates WeekStrip/MonthGrid letters and forwards weekStart to the date picker grid', () => {
    expect(monthViews).not.toContain('WEEKDAY_LETTERS');
    expect(monthViews).toContain('const letters = weekdayLetters(props.weekStart);');
    expect(monthViews).toContain('startOfWeek(props.selected, props.weekStart)');
    expect(monthViews).toContain('monthGridDays(props.month, props.weekStart)');
    expect(monthViews).toContain('weekStart={props.weekStart}');
    expect(monthViews).toContain('accessibilityState={{ selected: isSelected }}');
  });

  it('stages time picker taps until Done and never commits on Cancel/scrim', () => {
    const start = monthViews.indexOf('export function PickerSheet');
    const sheet = monthViews.slice(start);
    expect(sheet).toContain('onPress={() => setDraft((d) => ({ ...d, hour12: h }))}');
    expect(sheet).toContain('onPress={() => setDraft((d) => ({ ...d, minute: m }))}');
    expect(sheet).toContain("onPress={() => setDraft((d) => ({ ...d, isPm: label === 'PM' }))}");
    expect(sheet).not.toContain('setTime');
    expect(sheet).toContain('onPress={commitTime}');
    expect(sheet).toContain('props.onChange(next)');
    expect(sheet).toContain('onPress={cancel}');
    expect(sheet).toContain('accessibilityLabel="Cancel"');
    expect(sheet).toContain('accessibilityLabel="Done"');
  });

  it('TimeGrid supports explicit columns, header day selection, work band and day-specific hour labels', () => {
    expect(eventViews).toContain('dayDates?: Date[];');
    expect(eventViews).toContain('props.dayDates.map((d) => startOfDay(d))');
    expect(eventViews).toContain('workDays?: readonly number[];');
    expect(eventViews).toContain('workHours?: { startMin: number; endMin: number } | null;');
    expect(eventViews).toContain('onSelectDay?: (day: Date) => void;');
    expect(eventViews).toContain('onPress={() => props.onSelectDay?.(day)}');
    expect(eventViews).toContain('styles.workBand');
    expect(eventViews).toContain('accessibilityLabel={multiDay ? `New event on ${dayLabel} at ${formatHourLabel(hour)}` : `New event at ${formatHourLabel(hour)}`}');
  });
});
