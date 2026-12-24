/**
 * Date helpers and event layout for the mobile calendar. All math is in the device's local time zone.
 * All-day events are stored as UTC-midnight dates (end exclusive) and mapped to local calendar days here.
 */

import type { CalendarColor, EventOccurrence, Recurrence } from '../../lib/calendar-types';

export const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const WEEKDAY_LETTERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
export const DAY_MS = 24 * 60 * 60 * 1000;

/** Valid week-start day (0 = Sunday, 1 = Monday, 6 = Saturday). Falls back to Sunday. */
export function normalizeWeekStart(weekStart: number | undefined): number {
  if (typeof weekStart !== 'number' || !Number.isInteger(weekStart) || weekStart < 0 || weekStart > 6) return 0;
  return weekStart;
}

/** Day-of-week order (0..6) for a week that starts on `weekStart`. */
export function weekdayOrder(weekStart = 0): number[] {
  const start = normalizeWeekStart(weekStart);
  return Array.from({ length: 7 }, (_, i) => (start + i) % 7);
}

/** Single-letter weekday headers matching `weekdayOrder(weekStart)`. */
export function weekdayLetters(weekStart = 0): string[] {
  return weekdayOrder(weekStart).map((d) => WEEKDAY_LETTERS[d]!);
}

export function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, date.getHours(), date.getMinutes());
}

export function addMonths(date: Date, months: number): Date {
  const target = new Date(date.getFullYear(), date.getMonth() + months, 1);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  return new Date(target.getFullYear(), target.getMonth(), Math.min(date.getDate(), lastDay));
}

export function isSameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function startOfWeek(date: Date, weekStart = 0): Date {
  const day = startOfDay(date);
  const start = normalizeWeekStart(weekStart);
  const offset = (day.getDay() - start + 7) % 7;
  return addDays(day, -offset);
}

/** First day shown by a six-row month grid for the month containing `date`. */
export function monthGridStart(date: Date, weekStart = 0): Date {
  return startOfWeek(new Date(date.getFullYear(), date.getMonth(), 1), weekStart);
}

export function monthGridDays(date: Date, weekStart = 0): Date[] {
  const start = monthGridStart(date, weekStart);
  const days: Date[] = [];
  for (let i = 0; i < 42; i += 1) days.push(addDays(start, i));
  return days;
}

export function formatTime(date: Date): string {
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const suffix = hours >= 12 ? 'PM' : 'AM';
  const h12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${h12}:${String(minutes).padStart(2, '0')} ${suffix}`;
}

export function formatHourLabel(hour: number): string {
  const suffix = hour >= 12 ? 'PM' : 'AM';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12} ${suffix}`;
}

/** Accessible label for a 12-hour picker row (singular only for 1). */
export function formatPickerHourLabel(hour: number): string {
  return `${hour} ${hour === 1 ? 'hour' : 'hours'}`;
}

/** Accessible label for a minute picker row (singular only for 1). */
export function formatPickerMinuteLabel(minute: number): string {
  return `${minute} ${minute === 1 ? 'minute' : 'minutes'}`;
}

export const DEFAULT_WORK_DAYS: readonly number[] = [1, 2, 3, 4, 5];
export const DEFAULT_WORK_START_MIN = 9 * 60;
export const DEFAULT_WORK_END_MIN = 17 * 60;

/** Parses 24-hour `HH:MM` into minutes since midnight, or returns `fallback`. */
export function parseClockMinutes(value: string | undefined | null, fallback: number): number {
  if (typeof value !== 'string') return fallback;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return fallback;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return fallback;
  return hours * 60 + minutes;
}

export interface WorkHoursPrefs {
  workDays?: readonly number[];
  workStart?: string;
  workEnd?: string;
}

export interface WorkDayBand {
  /** Whether this calendar day is one of the user's work days. */
  isWorkDay: boolean;
  /** Minutes since midnight, clamped to the day (0..1440). */
  startMin: number;
  endMin: number;
}

/** Work-day membership and working-hour band for shading a time-grid column. */
export function workDayBand(date: Date, prefs: WorkHoursPrefs = {}): WorkDayBand {
  const workDays = prefs.workDays ?? DEFAULT_WORK_DAYS;
  return { isWorkDay: workDays.includes(date.getDay()), ...workHoursFor(prefs) };
}

export function workHoursFor(prefs: WorkHoursPrefs): { startMin: number; endMin: number } {
  const startMin = parseClockMinutes(prefs.workStart, DEFAULT_WORK_START_MIN);
  const endMin = parseClockMinutes(prefs.workEnd, DEFAULT_WORK_END_MIN);
  return endMin > startMin ? { startMin, endMin } : { startMin: DEFAULT_WORK_START_MIN, endMin: DEFAULT_WORK_END_MIN };
}

export function formatDayLong(date: Date): string {
  return `${WEEKDAYS[date.getDay()]}, ${MONTHS[date.getMonth()]?.slice(0, 3)} ${date.getDate()}`;
}

export function formatDayFull(date: Date): string {
  return `${WEEKDAYS[date.getDay()]}, ${MONTHS[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

export function formatDateShort(date: Date): string {
  return `${WEEKDAYS[date.getDay()]?.slice(0, 3)}, ${MONTHS[date.getMonth()]?.slice(0, 3)} ${date.getDate()}, ${date.getFullYear()}`;
}

export function formatAgendaDay(date: Date, today: Date = new Date()): string {
  const diff = Math.round((startOfDay(date).getTime() - startOfDay(today).getTime()) / DAY_MS);
  const base = formatDayLong(date);
  if (diff === 0) return `Today, ${MONTHS[date.getMonth()]?.slice(0, 3)} ${date.getDate()}`;
  if (diff === 1) return `Tomorrow, ${MONTHS[date.getMonth()]?.slice(0, 3)} ${date.getDate()}`;
  return base;
}

export function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} hr` : `${h} hr ${m} min`;
}

/** Local `YYYY-MM-DD` for a Date. */
export function dateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function parseDateKey(key: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

/** Local calendar date for a UTC-midnight all-day boundary. */
function utcToLocalDay(iso: string): Date {
  const d = new Date(iso);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** UTC-midnight ISO for a local calendar date. */
export function localDayToUtcIso(date: Date): string {
  return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())).toISOString();
}

export interface LocalRange {
  start: Date;
  /** Exclusive end. */
  end: Date;
  allDay: boolean;
}

export function eventRange(event: {
  start: string;
  end: string;
  occurrenceStart?: string;
  occurrenceEnd?: string;
  isAllDay: boolean;
}): LocalRange {
  const startIso = event.occurrenceStart ?? event.start;
  const endIso = event.occurrenceEnd ?? event.end;
  if (event.isAllDay) {
    const start = utcToLocalDay(startIso);
    let end = utcToLocalDay(endIso);
    if (end.getTime() <= start.getTime()) end = addDays(start, 1);
    return { start, end, allDay: true };
  }
  const start = new Date(startIso);
  let end = new Date(endIso);
  if (!(end.getTime() > start.getTime())) end = new Date(start.getTime() + 30 * 60 * 1000);
  return { start, end, allDay: false };
}

export function occurrencesOnDay(events: EventOccurrence[], day: Date): EventOccurrence[] {
  const from = startOfDay(day).getTime();
  const to = addDays(startOfDay(day), 1).getTime();
  return events
    .filter((event) => {
      const range = eventRange(event);
      return range.start.getTime() < to && range.end.getTime() > from;
    })
    .sort((a, b) => {
      const ra = eventRange(a);
      const rb = eventRange(b);
      if (ra.allDay !== rb.allDay) return ra.allDay ? -1 : 1;
      return ra.start.getTime() - rb.start.getTime();
    });
}

export function eventTimeLabel(event: {
  start: string;
  end: string;
  occurrenceStart?: string;
  occurrenceEnd?: string;
  isAllDay: boolean;
}): string {
  const range = eventRange(event);
  if (range.allDay) {
    const last = addDays(range.end, -1);
    if (isSameDay(range.start, last)) return 'All day';
    return `${MONTHS[range.start.getMonth()]?.slice(0, 3)} ${range.start.getDate()} - ${MONTHS[last.getMonth()]?.slice(0, 3)} ${last.getDate()}`;
  }
  return `${formatTime(range.start)} - ${formatTime(range.end)}`;
}

// ---------------------------------------------------------------------------
// Colors
// ---------------------------------------------------------------------------

export const CALENDAR_COLORS: Record<CalendarColor, string> = {
  blue: '#0F6CBD',
  green: '#107C10',
  orange: '#D83B01',
  red: '#C50F1F',
  purple: '#8764B8',
  teal: '#038387',
  pink: '#C239B3',
  yellow: '#B8860B',
  gray: '#69797E',
};

export function calendarColorHex(color: string | undefined): string {
  return CALENDAR_COLORS[(color as CalendarColor) ?? 'blue'] ?? CALENDAR_COLORS.blue;
}

/** Translucent tint of a 6-digit hex color. */
export function tint(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return hex;
  return `rgba(${parseInt(m[1]!, 16)}, ${parseInt(m[2]!, 16)}, ${parseInt(m[3]!, 16)}, ${alpha})`;
}

// ---------------------------------------------------------------------------
// Time-grid layout (overlapping events share columns)
// ---------------------------------------------------------------------------

export interface PositionedEvent {
  event: EventOccurrence;
  startMin: number;
  endMin: number;
  column: number;
  columns: number;
}

export function layoutDay(events: EventOccurrence[], day: Date): PositionedEvent[] {
  const dayStartDate = startOfDay(day);
  const dayStart = dayStartDate.getTime();
  const dayEnd = addDays(dayStartDate, 1).getTime();
  const minutesOfDay = (d: Date) => d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
  const items = events
    .map((event) => {
      const range = eventRange(event);
      if (range.allDay) return null;
      const startMs = range.start.getTime();
      const endMs = range.end.getTime();
      if (!(endMs > startMs) || startMs >= dayEnd || endMs <= dayStart) return null;
      const startMin = startMs <= dayStart ? 0 : minutesOfDay(range.start);
      const wallEnd = endMs >= dayEnd ? 24 * 60 : minutesOfDay(range.end);
      // A valid event can appear to run backwards during the repeated DST hour.
      const endMin = wallEnd > startMin ? wallEnd : startMin + (endMs - startMs) / 60000;
      return { event, startMin, endMin: Math.min(1440, Math.max(endMin, startMin + 20)), column: 0, columns: 1 };
    })
    .filter((item): item is PositionedEvent => item !== null)
    .sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin);

  let cluster: PositionedEvent[] = [];
  let clusterEnd = -1;
  const flush = () => {
    const columnEnds: number[] = [];
    for (const item of cluster) {
      let col = columnEnds.findIndex((end) => end <= item.startMin);
      if (col === -1) {
        col = columnEnds.length;
        columnEnds.push(item.endMin);
      } else {
        columnEnds[col] = item.endMin;
      }
      item.column = col;
    }
    for (const item of cluster) item.columns = columnEnds.length;
    cluster = [];
    clusterEnd = -1;
  };
  for (const item of items) {
    if (cluster.length > 0 && item.startMin >= clusterEnd) flush();
    cluster.push(item);
    clusterEnd = Math.max(clusterEnd, item.endMin);
  }
  if (cluster.length > 0) flush();
  return items;
}

// ---------------------------------------------------------------------------
// Recurrence presets
// ---------------------------------------------------------------------------

export type RepeatKey = 'none' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly' | 'custom';

const DAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;

export const REPEAT_LABELS: Record<RepeatKey, string> = {
  none: 'Never',
  daily: 'Every day',
  weekdays: 'Every weekday',
  weekly: 'Every week',
  monthly: 'Every month',
  yearly: 'Every year',
  custom: 'Custom',
};

export function repeatKeyOf(rec: Recurrence | undefined | null): RepeatKey {
  if (!rec) return 'none';
  if (rec.count !== undefined || rec.until !== undefined || rec.interval !== 1) return 'custom';
  if (rec.freq === 'DAILY') return 'daily';
  if (rec.freq === 'WEEKLY') {
    const days = rec.byDay ?? [];
    if (days.length === 5 && ['MO', 'TU', 'WE', 'TH', 'FR'].every((d) => (days as string[]).includes(d))) return 'weekdays';
    return days.length <= 1 ? 'weekly' : 'custom';
  }
  if (rec.freq === 'MONTHLY') return 'monthly';
  return 'yearly';
}

export function recurrenceFor(key: RepeatKey, start: Date): Recurrence | null {
  switch (key) {
    case 'daily':
      return { freq: 'DAILY', interval: 1 };
    case 'weekdays':
      return { freq: 'WEEKLY', interval: 1, byDay: ['MO', 'TU', 'WE', 'TH', 'FR'] };
    case 'weekly':
      return { freq: 'WEEKLY', interval: 1, byDay: [DAY_CODES[start.getDay()]!] };
    case 'monthly':
      return { freq: 'MONTHLY', interval: 1, byMonthDay: start.getDate() };
    case 'yearly':
      return { freq: 'YEARLY', interval: 1 };
    default:
      return null;
  }
}

export function recurrenceSummary(rec: Recurrence | undefined | null): string {
  if (!rec) return '';
  const key = repeatKeyOf(rec);
  if (key !== 'custom') return REPEAT_LABELS[key];
  const unit = { DAILY: 'day', WEEKLY: 'week', MONTHLY: 'month', YEARLY: 'year' }[rec.freq];
  const every = rec.interval > 1 ? `Every ${rec.interval} ${unit}s` : `Every ${unit}`;
  return rec.count ? `${every}, ${rec.count} times` : every;
}

export const REMINDER_OPTIONS: { value: number | null; label: string }[] = [
  { value: null, label: 'None' },
  { value: 0, label: 'At time of event' },
  { value: 5, label: '5 minutes before' },
  { value: 15, label: '15 minutes before' },
  { value: 30, label: '30 minutes before' },
  { value: 60, label: '1 hour before' },
  { value: 120, label: '2 hours before' },
  { value: 1440, label: '1 day before' },
];

export function reminderLabel(minutes: number | null | undefined): string {
  const found = REMINDER_OPTIONS.find((o) => o.value === (minutes ?? null));
  if (found) return found.label;
  return `${minutes} minutes before`;
}

export const SHOW_AS_OPTIONS: { value: 'free' | 'tentative' | 'busy' | 'oof' | 'workingElsewhere'; label: string }[] = [
  { value: 'busy', label: 'Busy' },
  { value: 'free', label: 'Free' },
  { value: 'tentative', label: 'Tentative' },
  { value: 'oof', label: 'Away' },
  { value: 'workingElsewhere', label: 'Working elsewhere' },
];

export function showAsLabel(value: string | undefined): string {
  return SHOW_AS_OPTIONS.find((o) => o.value === value)?.label ?? 'Busy';
}

export function randomMeetingUrl(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  for (let i = 0; i < 12; i += 1) id += alphabet[Math.floor(Math.random() * alphabet.length)];
  return `https://quantmail.in/meet/${id}`;
}
