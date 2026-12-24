/**
 * Pure calendar view/preference rules shared by CalendarScreen and CalendarPrefsScreen.
 * No React Native imports so the root vitest suite can load this directly.
 */

import type { CalendarPrefs, CalendarViewPref } from './calendar-types';
import {
  DEFAULT_WORK_DAYS,
  addDays,
  addMonths,
  monthGridStart,
  normalizeWeekStart,
  startOfDay,
  startOfWeek,
} from '../components/calendar/dates';

export type CalendarViewMode = 'agenda' | 'day' | 'threeDay' | 'week' | 'workweek' | 'month';

export const CALENDAR_VIEW_OPTIONS: { value: CalendarViewMode; label: string }[] = [
  { value: 'agenda', label: 'Agenda' },
  { value: 'day', label: 'Day' },
  { value: 'threeDay', label: '3 Day' },
  { value: 'week', label: 'Week' },
  { value: 'workweek', label: 'Work week' },
  { value: 'month', label: 'Month' },
];

export const DEFAULT_CALENDAR_PREFS: CalendarPrefs = {
  weekStart: 0,
  workDays: [...DEFAULT_WORK_DAYS],
  workStart: '09:00',
  workEnd: '17:00',
  defaultView: 'workweek',
};

const VIEW_PREFS: readonly CalendarViewPref[] = ['day', 'workweek', 'week', 'month'];
const CLOCK_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Saved default view -> CalendarScreen view mode. Unknown values fall back to Work week. */
export function viewFromPref(pref: unknown): Exclude<CalendarViewMode, 'agenda' | 'threeDay'> {
  return typeof pref === 'string' && (VIEW_PREFS as readonly string[]).includes(pref)
    ? (pref as CalendarViewPref)
    : 'workweek';
}

/** Accepts untrusted stored prefs and returns values the calendar controls can safely render. */
export function normalizeCalendarPrefs(raw?: Partial<CalendarPrefs> | null): CalendarPrefs {
  const weekStart = normalizeWeekStart(raw?.weekStart);
  const rawDays = Array.isArray(raw?.workDays) ? raw!.workDays : DEFAULT_WORK_DAYS;
  const workDays = Array.from(
    new Set(rawDays.filter((d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6))
  ).sort((a, b) => a - b);
  const rawStart = typeof raw?.workStart === 'string' && CLOCK_RE.test(raw.workStart) ? raw.workStart : null;
  const rawEnd = typeof raw?.workEnd === 'string' && CLOCK_RE.test(raw.workEnd) ? raw.workEnd : null;
  let workStart = rawStart ?? DEFAULT_CALENDAR_PREFS.workStart;
  let workEnd = rawEnd ?? DEFAULT_CALENDAR_PREFS.workEnd;
  if (workEnd <= workStart) {
    workStart = DEFAULT_CALENDAR_PREFS.workStart;
    workEnd = DEFAULT_CALENDAR_PREFS.workEnd;
  }
  const defaultView = viewFromPref(raw?.defaultView);
  const next: CalendarPrefs = {
    weekStart,
    workDays: workDays.length > 0 ? workDays : [...DEFAULT_WORK_DAYS],
    workStart,
    workEnd,
    defaultView,
  };
  if (typeof raw?.timeZone === 'string' && raw.timeZone) next.timeZone = raw.timeZone;
  return next;
}

export { workHoursFor } from '../components/calendar/dates';

/** Calendar days shown by the timed Week / Work week column layouts. */
export function weekColumns(anchor: Date, weekStart = 0): Date[] {
  const start = startOfWeek(anchor, weekStart);
  return Array.from({ length: 7 }, (_, i) => addDays(start, i));
}

/**
 * Columns for the Work week view: the week's work days in week order.
 * Mirrors the web calendar: empty selection falls back to Mon-Fri, and after the week's last
 * work day (for example Saturday) it advances to the coming work week instead of an empty grid.
 */
export function workWeekColumns(anchor: Date, prefs: Pick<CalendarPrefs, 'weekStart' | 'workDays'>): Date[] {
  const day = startOfDay(anchor);
  const workDays = prefs.workDays.length > 0 ? prefs.workDays : DEFAULT_WORK_DAYS;
  const days = weekColumns(day, prefs.weekStart).filter((d) => workDays.includes(d.getDay()));
  if (days.length === 0) return [day];
  const last = days[days.length - 1]!;
  if (day.getTime() > last.getTime()) return days.map((d) => addDays(d, 7));
  return days;
}

/** Explicit TimeGrid columns for the timed views; non-timed views anchor on the selected day. */
export function timedColumns(
  view: CalendarViewMode,
  selected: Date,
  prefs: Pick<CalendarPrefs, 'weekStart' | 'workDays'>
): Date[] {
  const day = startOfDay(selected);
  if (view === 'day') return [day];
  if (view === 'threeDay') return [day, addDays(day, 1), addDays(day, 2)];
  if (view === 'week') return weekColumns(day, prefs.weekStart);
  if (view === 'workweek') return workWeekColumns(day, prefs);
  return [day];
}

/** Date range to fetch: month grid for the configured week start, agenda span and work-week rollover. */
export function calendarWindow(
  selected: Date,
  prefs: Pick<CalendarPrefs, 'weekStart' | 'workDays'>,
  agendaDays: number
): { start: Date; end: Date } {
  const day = startOfDay(selected);
  const gridStart = monthGridStart(day, prefs.weekStart);
  let start = gridStart;
  let end = addDays(gridStart, 49);
  const agendaEnd = addDays(day, agendaDays + 1);
  if (agendaEnd.getTime() > end.getTime()) end = agendaEnd;
  for (const column of [
    ...weekColumns(day, prefs.weekStart),
    ...workWeekColumns(day, prefs),
  ]) {
    if (column.getTime() < start.getTime()) start = column;
    const after = addDays(column, 1);
    if (after.getTime() > end.getTime()) end = after;
  }
  return { start, end };
}

/** Previous / Next arrow step per view (month = 1 month, day = 1 day, 3 Day = 3 days, agenda/week/workweek = 1 week). */
export function shiftDate(view: CalendarViewMode, selected: Date, direction: 1 | -1): Date {
  if (view === 'month') return addMonths(selected, direction);
  if (view === 'day') return addDays(selected, direction);
  if (view === 'threeDay') return addDays(selected, 3 * direction);
  return addDays(selected, 7 * direction);
}

/** Work-day toggle guard matching the web settings ("Keep at least one work day."). */
export function toggleWorkDay(
  workDays: readonly number[],
  day: number
): { workDays: number[]; error: string | null } {
  if (workDays.includes(day)) {
    const next = workDays.filter((d) => d !== day);
    if (next.length === 0) return { workDays: [...workDays], error: 'Keep at least one work day.' };
    return { workDays: next, error: null };
  }
  return { workDays: [...workDays, day].sort((a, b) => a - b), error: null };
}
