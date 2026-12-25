/**
 * Calendar engine: calendars, events, recurrence expansion, per-occurrence overrides,
 * availability and reminders over node:sqlite. Owned by the calendar backend workstream.
 * Contract: $TEMP/kilo/qm-engines-contract.md section "Calendar API".
 *
 * Recurrence is expanded in the event's IANA time zone so the local wall-clock time stays
 * fixed across DST changes. All-day events are date-aligned in UTC (end exclusive).
 * Errors are RouteError instances; server.ts maps them to the error envelope.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { configureSqliteConnection } from './sqlite-pragmas.js';
import { RouteError } from './route-context.js';
import type { ParsedIcsEvent } from './ics.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export const CALENDAR_COLORS = ['blue', 'green', 'orange', 'red', 'purple', 'teal', 'pink', 'yellow', 'gray'] as const;
export type CalendarColor = (typeof CALENDAR_COLORS)[number];
export type SharePermission = 'view' | 'edit';
export interface CalendarShare {
  email: string;
  permission: SharePermission;
}
export interface Calendar {
  id: string;
  ownerId: string;
  name: string;
  color: CalendarColor;
  isDefault: boolean;
  visible: boolean;
  createdAt: string;
  updatedAt: string;
  shares: CalendarShare[];
}

export const RSVP_VALUES = ['none', 'accepted', 'tentative', 'declined'] as const;
export type Rsvp = (typeof RSVP_VALUES)[number];
export type AttendeeType = 'required' | 'optional';
export interface Attendee {
  email: string;
  name?: string;
  type: AttendeeType;
  response: Rsvp;
}

export const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
export type RecurrenceFreq = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
/** A weekday (`MO`) or an ordinal weekday (`2MO`, `-1FR`; MONTHLY and YEARLY only). */
export type ByDayToken = Weekday | `${number}${Weekday}`;
export interface Recurrence {
  freq: RecurrenceFreq;
  interval: number;
  byDay?: ByDayToken[];
  /** Day of month; negative values count from the end (-1 = last day). */
  byMonthDay?: number;
  /** 1-based positions (negative from the end) picked from each period's candidate set. */
  bySetPos?: number[];
  /** Months 1-12 (YEARLY only). */
  byMonth?: number[];
  count?: number;
  until?: string;
}

export type ShowAs = 'free' | 'tentative' | 'busy' | 'oof' | 'workingElsewhere';
export type Sensitivity = 'normal' | 'private';
export type EventStatus = 'confirmed' | 'cancelled';
export type EditScope = 'this' | 'following' | 'all';

export interface CalendarEvent {
  id: string;
  ownerId: string;
  calendarId: string;
  title: string;
  start: string;
  end: string;
  timeZone: string;
  isAllDay: boolean;
  location?: string;
  description?: string;
  onlineMeetingUrl?: string;
  attendees: Attendee[];
  organizer: { email: string; name?: string };
  recurrence?: Recurrence;
  reminderMinutes: number | null;
  showAs: ShowAs;
  categories: string[];
  sensitivity: Sensitivity;
  status: EventStatus;
  myResponse: Rsvp;
  createdAt: string;
  updatedAt: string;
}

export interface EventOccurrence extends CalendarEvent {
  occurrenceId: string;
  seriesId?: string;
  occurrenceStart: string;
  occurrenceEnd: string;
  isException: boolean;
  color: CalendarColor;
  /** Set when the event lives in a calendar another user shared with the requester. */
  shared?: boolean;
  permission?: SharePermission;
}

/** A calendar another user shared with the requesting identity. */
export interface SharedGrant {
  ownerId: string;
  calendar: Calendar;
  permission: SharePermission;
}

/** A calendar returned to its grantee. */
export type SharedCalendar = Calendar & { shared: true; permission: SharePermission; ownerName?: string };

/** Fields a single occurrence may override. `null` clears an optional master field. */
export interface OccurrenceOverride {
  title?: string;
  start?: string;
  end?: string;
  location?: string | null;
  description?: string | null;
  onlineMeetingUrl?: string | null;
  attendees?: Attendee[];
  reminderMinutes?: number | null;
  showAs?: ShowAs;
  categories?: string[];
  sensitivity?: Sensitivity;
  status?: EventStatus;
  myResponse?: Rsvp;
}

/** Stored series master: public event plus ICS identity, exdates and overrides (keyed by original start ISO). */
export interface CalendarEventRecord extends CalendarEvent {
  uid: string;
  sequence: number;
  exdates: string[];
  overrides: Record<string, OccurrenceOverride>;
}

export interface CalendarStoreOptions {
  dbPath?: string;
  now?: () => Date;
  /** Max events written by one export (default 50000). */
  exportLimit?: number;
}

export interface TimeSlot {
  start: string;
  end: string;
}

export interface ReminderItem {
  occurrenceId: string;
  title: string;
  occurrenceStart: string;
  remindAt: string;
}

export interface UpdateResult {
  event: CalendarEvent | EventOccurrence;
  /** Series that changed (the new series for scope=following). */
  record: CalendarEventRecord;
  previous: CalendarEventRecord;
  /** Original start ISO of the edited occurrence for scope=this. */
  occurrenceIso?: string;
  /** Truncated original series for scope=following. */
  truncated?: CalendarEventRecord;
}

export interface RespondResult {
  event: CalendarEvent | EventOccurrence;
  record: CalendarEventRecord;
  response: 'accepted' | 'tentative' | 'declined';
  /** The attendee address the response is recorded under (matches the invite). */
  attendeeEmail: string;
  attendeeName?: string;
  comment?: string;
  occurrenceIso?: string;
}

export type IngestAction = 'created' | 'updated' | 'cancelled' | 'reply-applied' | 'ignored';
export interface IngestResult {
  action: IngestAction;
  eventId?: string;
}

export interface DeleteResult {
  scope: EditScope;
  record: CalendarEventRecord;
  occurrenceIso?: string;
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export const MAX_RANGE_DAYS = 366;
export const SERIES_CAP = 2000;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const MAX_CALENDARS = 50;
const MAX_EVENTS = 50_000;
const MAX_LIST = 5000;
export const EXPORT_LIMIT = 50_000;
const MAX_FREE_SLOTS = 1000;
const MAX_REMINDER_MINUTES = 40_320;
const MIN_MS = Date.UTC(1970, 0, 1);
const MAX_MS = Date.UTC(2200, 0, 1);

// ---------------------------------------------------------------------------
// Errors / validation helpers
// ---------------------------------------------------------------------------

const bad = (message: string, code = 'INVALID_INPUT'): RouteError => new RouteError(code, 400, message);
const missing = (what: string): RouteError => new RouteError('NOT_FOUND', 404, `${what} not found`);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw bad(`${field} must be a string`);
  const trimmed = value.replace(CONTROL, '').trim();
  if (trimmed.length === 0) throw bad(`${field} must not be empty`);
  if (trimmed.length > max) throw bad(`${field} must be at most ${max} characters`);
  return trimmed;
}

/** undefined → undefined (absent), null/'' → null (clear), else trimmed text. */
function clearableText(value: unknown, field: string, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw bad(`${field} must be a string`);
  if (value.trim().length === 0) return null;
  return requireText(value, field, max);
}

const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+$/;

export function normalizeEmail(value: unknown, field = 'email'): string {
  const email = requireText(value, field, 320).toLowerCase();
  if (!EMAIL_RE.test(email)) throw bad(`${field} is not a valid email address`);
  return email;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw bad(`${field} must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

function intIn(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw bad(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/** Parses an ISO-8601 date or date-time (must start with YYYY-MM-DD) into epoch ms. */
export function parseIsoMs(value: unknown, field: string): number {
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d{2}-\d{2}/.test(value)) {
    throw bad(`${field} must be an ISO-8601 date`);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw bad(`${field} must be an ISO-8601 date`);
  if (ms < MIN_MS || ms >= MAX_MS) throw bad(`${field} is out of range`);
  return ms;
}

const iso = (ms: number): string => new Date(ms).toISOString();

export function ownerEmail(ownerId: string): string {
  return ownerId.trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Time zones (Intl only)
// ---------------------------------------------------------------------------

export interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || timeZone.length === 0 || timeZone.length > 64) return false;
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

export function zonedParts(ms: number, timeZone: string): WallTime {
  if (timeZone === 'UTC') {
    const d = new Date(ms);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
    };
  }
  const out: WallTime = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  for (const part of formatter(timeZone).formatToParts(new Date(ms))) {
    const n = Number(part.value);
    switch (part.type) {
      case 'year':
        out.year = n;
        break;
      case 'month':
        out.month = n;
        break;
      case 'day':
        out.day = n;
        break;
      case 'hour':
        out.hour = n % 24;
        break;
      case 'minute':
        out.minute = n;
        break;
      case 'second':
        out.second = n;
        break;
      default:
        break;
    }
  }
  return out;
}

/** Offset (local - UTC) in ms of `timeZone` at instant `ms`. */
export function tzOffsetMs(ms: number, timeZone: string): number {
  if (timeZone === 'UTC') return 0;
  const w = zonedParts(ms, timeZone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(ms / 1000) * 1000;
}

/**
 * Converts a local wall time in `timeZone` to UTC ms. Ambiguous (fall-back) times resolve to the
 * first instant; nonexistent (spring-forward) times shift forward by the gap.
 */
export function zonedToUtc(w: WallTime, timeZone: string): number {
  const wall = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  if (timeZone === 'UTC') return wall;
  const o1 = tzOffsetMs(wall, timeZone);
  const c1 = wall - o1;
  const o2 = tzOffsetMs(c1, timeZone);
  if (o1 === o2) return c1;
  const c2 = wall - o2;
  if (tzOffsetMs(c2, timeZone) === o2) return c2;
  return Math.max(c1, c2);
}

// ---------------------------------------------------------------------------
// Recurrence expansion
// ---------------------------------------------------------------------------

function dayNumber(year: number, month: number, day: number): number {
  return Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
}

function civil(dayNum: number): { year: number; month: number; day: number; dow: number } {
  const d = new Date(dayNum * DAY_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), dow: d.getUTCDay() };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export interface SeriesSpec {
  start: string;
  end: string;
  timeZone: string;
  isAllDay: boolean;
  recurrence?: Recurrence;
}

const LAST_DAY = dayNumber(2199, 12, 31);

const BYDAY_RE = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/;

/** Splits `2MO` / `-1FR` / `MO` into an ordinal (0 = every) and a weekday index (0 = Sunday). */
export function parseByDayToken(token: string): { ord: number; dow: number; day: Weekday } {
  const m = BYDAY_RE.exec(token);
  if (!m) return { ord: 0, dow: 0, day: 'SU' };
  const day = m[2] as Weekday;
  return { ord: m[1] === undefined ? 0 : Number(m[1]), dow: WEEKDAYS.indexOf(day), day };
}

/** Normalizes `+2MO` to `2MO`; returns null when the token is not a valid BYDAY value. */
export function normalizeByDayToken(token: string): ByDayToken | null {
  const m = BYDAY_RE.exec(token.trim().toUpperCase());
  if (!m) return null;
  const ord = m[1] === undefined ? 0 : Number(m[1]);
  return (ord === 0 ? m[2] : `${ord}${m[2]}`) as ByDayToken;
}

function sortedUnique(values: number[]): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

/** Picks the BYSETPOS positions (1-based, negative from the end) out of an ordered candidate list. */
function applySetPos(set: number[], pos: number[] | undefined): number[] {
  if (!pos || pos.length === 0 || set.length === 0) return set;
  const out: number[] = [];
  for (const p of pos) {
    const idx = p > 0 ? p - 1 : set.length + p;
    const v = set[idx];
    if (idx >= 0 && v !== undefined) out.push(v);
  }
  return sortedUnique(out);
}

/** Days (as day numbers) of `[from, to]` falling on weekday `dow`, optionally narrowed to the ordinal `ord`. */
function ordinalWeekdays(from: number, to: number, dow: number, ord: number): number[] {
  const all: number[] = [];
  for (let d = from; d <= to; d++) if (civil(d).dow === dow) all.push(d);
  if (ord === 0) return all;
  const v = all[ord > 0 ? ord - 1 : all.length + ord];
  return v === undefined || (ord < 0 && all.length + ord < 0) ? [] : [v];
}

/** Candidate days of one month for the rule (BYDAY with ordinals, BYMONTHDAY with negatives, else the start day). */
function monthCandidates(r: Recurrence, year: number, month: number, startDom: number): number[] {
  const dim = daysInMonth(year, month);
  const first = dayNumber(year, month, 1);
  let set: number[] | null = null;
  if (r.byDay && r.byDay.length > 0) {
    set = [];
    for (const token of r.byDay) {
      const t = parseByDayToken(token);
      set.push(...ordinalWeekdays(first, first + dim - 1, t.dow, t.ord));
    }
  }
  if (r.byMonthDay !== undefined) {
    const md = r.byMonthDay > 0 ? r.byMonthDay : dim + r.byMonthDay + 1;
    const valid = md >= 1 && md <= dim;
    set = set === null ? (valid ? [first + md - 1] : []) : set.filter((d) => valid && d === first + md - 1);
  }
  if (set === null) set = startDom <= dim ? [first + startDom - 1] : [];
  return sortedUnique(set);
}

/** Candidate days for a YEARLY rule that has BYDAY but no BYMONTH: ordinals count within the year. */
function yearDayCandidates(r: Recurrence, year: number): number[] {
  const first = dayNumber(year, 1, 1);
  const last = dayNumber(year, 12, 31);
  const set: number[] = [];
  for (const token of r.byDay ?? []) {
    const t = parseByDayToken(token);
    set.push(...ordinalWeekdays(first, last, t.dow, t.ord));
  }
  return sortedUnique(set);
}

/**
 * Yields original occurrence starts (UTC ms) in order. Dates that match the rule on or after the
 * series start date are generated; COUNT counts generated occurrences (exdates included, per RFC 5545).
 * `hintMs` lets unbounded series skip ahead to near a query range.
 */
export function* seriesStarts(spec: SeriesSpec, hintMs?: number): Generator<number> {
  const startMs = Date.parse(spec.start);
  const r = spec.recurrence;
  if (!r) {
    yield startMs;
    return;
  }
  const tz = spec.isAllDay ? 'UTC' : spec.timeZone;
  const w = zonedParts(startMs, tz);
  const startDay = dayNumber(w.year, w.month, w.day);
  const startDow = civil(startDay).dow;
  const weekStart0 = startDay - ((startDow + 6) % 7); // weeks start Monday (WKST=MO)
  const interval = r.interval;
  const untilMs = r.until ? Date.parse(r.until) : Number.POSITIVE_INFINITY;
  const byDay: readonly string[] = r.byDay && r.byDay.length > 0 ? r.byDay : [WEEKDAYS[startDow] ?? 'MO'];
  const dayOffsets = byDay.map((d) => (parseByDayToken(d).dow + 6) % 7).sort((a, b) => a - b);
  const toMs = (dayNum: number): number => {
    if (spec.isAllDay) return dayNum * DAY_MS;
    const c = civil(dayNum);
    return zonedToUtc({ year: c.year, month: c.month, day: c.day, hour: w.hour, minute: w.minute, second: w.second }, tz);
  };

  let p0 = 0;
  if (r.count === undefined && hintMs !== undefined && hintMs > startMs) {
    const h = zonedParts(hintMs, tz);
    const hintDay = dayNumber(h.year, h.month, h.day);
    let units: number;
    switch (r.freq) {
      case 'DAILY':
        units = hintDay - startDay;
        break;
      case 'WEEKLY':
        units = Math.floor((hintDay - weekStart0) / 7);
        break;
      case 'MONTHLY':
        units = (h.year - w.year) * 12 + (h.month - w.month);
        break;
      default:
        units = h.year - w.year;
    }
    p0 = Math.max(0, Math.floor(units / interval) - 1);
  }

  let yielded = 0;
  for (let k = 0; k < SERIES_CAP * 3; k++) {
    const p = (p0 + k) * interval;
    const days: number[] = [];
    switch (r.freq) {
      case 'DAILY':
        days.push(startDay + p);
        break;
      case 'WEEKLY':
        for (const off of dayOffsets) days.push(weekStart0 + p * 7 + off);
        break;
      case 'MONTHLY': {
        const mi = w.month - 1 + p;
        const year = w.year + Math.floor(mi / 12);
        const month = (mi % 12) + 1;
        if (year > 2199) return;
        days.push(...applySetPos(monthCandidates(r, year, month, w.day), r.bySetPos));
        break;
      }
      case 'YEARLY': {
        const year = w.year + p;
        if (year > 2199) return;
        const yearScoped = !r.byMonth && r.byMonthDay === undefined && !!r.byDay && r.byDay.length > 0;
        const set: number[] = [];
        if (yearScoped) {
          set.push(...yearDayCandidates(r, year));
        } else {
          const months = r.byMonth && r.byMonth.length > 0 ? r.byMonth : [w.month];
          for (const month of months) set.push(...monthCandidates(r, year, month, w.day));
          set.sort((a, b) => a - b);
        }
        days.push(...applySetPos(set, r.bySetPos));
        break;
      }
    }
    for (const day of days) {
      if (day < startDay) continue;
      if (day > LAST_DAY) return;
      const ms = toMs(day);
      if (ms > untilMs) return;
      yield ms;
      yielded += 1;
      if (r.count !== undefined && p0 === 0 && yielded >= r.count) return;
      if (yielded >= SERIES_CAP) return;
    }
  }
}

/** Original occurrence starts whose [start, start+duration) overlaps [rangeStart, rangeEnd). */
export function expandSeries(spec: SeriesSpec, rangeStartMs: number, rangeEndMs: number): number[] {
  const duration = Date.parse(spec.end) - Date.parse(spec.start);
  const out: number[] = [];
  for (const ms of seriesStarts(spec, rangeStartMs - duration - DAY_MS)) {
    if (ms >= rangeEndMs) break;
    if (ms + duration > rangeStartMs) out.push(ms);
  }
  return out;
}

function isSeriesOccurrence(spec: SeriesSpec, ms: number): boolean {
  return expandSeries(spec, ms, ms + 1).includes(ms);
}

function seriesBounds(rec: CalendarEventRecord): { first: number; last: number | null } {
  const start = Date.parse(rec.start);
  const end = Date.parse(rec.end);
  let first = start;
  let last: number | null = end;
  const r = rec.recurrence;
  if (r) {
    if (r.count === undefined && r.until === undefined) {
      last = null;
    } else {
      let n = 0;
      let lastStart = start;
      for (const ms of seriesStarts(rec)) {
        lastStart = ms;
        n += 1;
      }
      last = r.count === undefined && n >= SERIES_CAP ? null : lastStart + (end - start);
    }
  }
  for (const ov of Object.values(rec.overrides)) {
    if (ov.start) first = Math.min(first, Date.parse(ov.start));
    if (ov.end && last !== null) last = Math.max(last, Date.parse(ov.end));
  }
  return { first, last };
}

// ---------------------------------------------------------------------------
// Input parsing
// ---------------------------------------------------------------------------

const SHOW_AS: readonly ShowAs[] = ['free', 'tentative', 'busy', 'oof', 'workingElsewhere'];
const SENSITIVITY: readonly Sensitivity[] = ['normal', 'private'];
const STATUS: readonly EventStatus[] = ['confirmed', 'cancelled'];
const FREQS: readonly RecurrenceFreq[] = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'];

export function parseRecurrence(value: unknown): Recurrence {
  if (!isPlainObject(value)) throw bad('recurrence must be an object');
  const freq = oneOf(value.freq, FREQS, 'recurrence.freq');
  const out: Recurrence = {
    freq,
    interval: value.interval === undefined ? 1 : intIn(value.interval, 'recurrence.interval', 1, 99),
  };
  if (value.byDay !== undefined && value.byDay !== null) {
    if (freq === 'DAILY') throw bad('recurrence.byDay is not supported for DAILY');
    if (!Array.isArray(value.byDay) || value.byDay.length === 0 || value.byDay.length > 14) {
      throw bad('recurrence.byDay must be a non-empty list of weekdays');
    }
    const tokens = new Set<string>();
    for (const d of value.byDay) {
      if (typeof d !== 'string' || !BYDAY_RE.test(d)) throw bad('recurrence.byDay entries must look like MO, 2MO or -1FR');
      const t = parseByDayToken(d);
      if (t.ord !== 0) {
        if (freq === 'WEEKLY') throw bad('ordinal recurrence.byDay is only supported for MONTHLY and YEARLY');
        const maxOrd = freq === 'MONTHLY' ? 5 : 53;
        if (Math.abs(t.ord) > maxOrd) throw bad(`recurrence.byDay ordinal must be between -${maxOrd} and ${maxOrd}`);
      }
      tokens.add(t.ord === 0 ? t.day : `${t.ord}${t.day}`);
    }
    const list = [...tokens] as ByDayToken[];
    out.byDay = freq === 'WEEKLY' ? WEEKDAYS.filter((d) => tokens.has(d)) : list;
  }
  if (value.byMonthDay !== undefined && value.byMonthDay !== null) {
    if (freq !== 'MONTHLY' && freq !== 'YEARLY') throw bad('recurrence.byMonthDay is only supported for MONTHLY and YEARLY');
    const n = intIn(value.byMonthDay, 'recurrence.byMonthDay', -31, 31);
    if (n === 0) throw bad('recurrence.byMonthDay must not be 0');
    out.byMonthDay = n;
  }
  if (value.byMonth !== undefined && value.byMonth !== null) {
    if (freq !== 'YEARLY') throw bad('recurrence.byMonth is only supported for YEARLY');
    if (!Array.isArray(value.byMonth) || value.byMonth.length === 0 || value.byMonth.length > 12) {
      throw bad('recurrence.byMonth must be a non-empty list of months 1-12');
    }
    out.byMonth = sortedUnique(value.byMonth.map((m) => intIn(m, 'recurrence.byMonth', 1, 12)));
  }
  if (value.bySetPos !== undefined && value.bySetPos !== null) {
    if (freq !== 'MONTHLY' && freq !== 'YEARLY') throw bad('recurrence.bySetPos is only supported for MONTHLY and YEARLY');
    if (!Array.isArray(value.bySetPos) || value.bySetPos.length === 0 || value.bySetPos.length > 10) {
      throw bad('recurrence.bySetPos must be a non-empty list of positions');
    }
    if (out.byDay === undefined && out.byMonthDay === undefined) throw bad('recurrence.bySetPos needs byDay or byMonthDay');
    out.bySetPos = [...new Set(value.bySetPos.map((n) => intIn(n, 'recurrence.bySetPos', -366, 366)))];
    if (out.bySetPos.includes(0)) throw bad('recurrence.bySetPos must not contain 0');
  }
  if (value.count !== undefined && value.count !== null) out.count = intIn(value.count, 'recurrence.count', 1, 730);
  if (value.until !== undefined && value.until !== null) out.until = iso(parseIsoMs(value.until, 'recurrence.until'));
  if (out.count !== undefined && out.until !== undefined) throw bad('recurrence cannot have both count and until');
  return out;
}

function parseAttendees(value: unknown): Attendee[] {
  if (!Array.isArray(value)) throw bad('attendees must be an array');
  if (value.length > 500) throw bad('attendees must have at most 500 entries');
  const seen = new Set<string>();
  const out: Attendee[] = [];
  for (const item of value) {
    const raw: Record<string, unknown> = typeof item === 'string' ? { email: item } : isPlainObject(item) ? item : {};
    if (raw.email === undefined) throw bad('each attendee needs an email');
    const email = normalizeEmail(raw.email, 'attendee email');
    if (seen.has(email)) continue;
    seen.add(email);
    const attendee: Attendee = {
      email,
      type: raw.type === undefined ? 'required' : oneOf(raw.type, ['required', 'optional'] as const, 'attendee type'),
      response: raw.response === undefined ? 'none' : oneOf(raw.response, RSVP_VALUES, 'attendee response'),
    };
    const name = clearableText(raw.name, 'attendee name', 200);
    if (name) attendee.name = name;
    out.push(attendee);
  }
  return out;
}

function parseCategories(value: unknown): string[] {
  if (!Array.isArray(value)) throw bad('categories must be an array');
  if (value.length > 20) throw bad('categories must have at most 20 entries');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of value) {
    const name = requireText(c, 'category', 50);
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out;
}

function parseMeetingUrl(value: unknown): string | null | undefined {
  const text = clearableText(value, 'onlineMeetingUrl', 2048);
  if (!text) return text;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw bad('onlineMeetingUrl must be a URL');
  }
  if (url.protocol !== 'https:') throw bad('onlineMeetingUrl must use https');
  return url.toString();
}

export function newMeetingUrl(): string {
  return `https://quantmail.in/meet/${randomBytes(9).toString('base64url')}`;
}

interface EventPatch {
  calendarId?: string;
  title?: string;
  start?: number;
  end?: number;
  timeZone?: string;
  isAllDay?: boolean;
  location?: string | null;
  description?: string | null;
  onlineMeetingUrl?: string | null;
  onlineMeeting?: boolean;
  attendees?: Attendee[];
  recurrence?: Recurrence | null;
  reminderMinutes?: number | null;
  showAs?: ShowAs;
  categories?: string[];
  sensitivity?: Sensitivity;
  status?: EventStatus;
}

/** Validates known event fields; unknown keys (id, createdAt, ...) are ignored so clients can round-trip objects. */
function parseEventPatch(body: Record<string, unknown>): EventPatch {
  const p: EventPatch = {};
  if (body.calendarId !== undefined && body.calendarId !== null) p.calendarId = requireText(body.calendarId, 'calendarId', 64);
  if (body.title !== undefined) p.title = requireText(body.title, 'title', 255);
  if (body.start !== undefined) p.start = parseIsoMs(body.start, 'start');
  if (body.end !== undefined) p.end = parseIsoMs(body.end, 'end');
  if (body.timeZone !== undefined && body.timeZone !== null) {
    if (typeof body.timeZone !== 'string' || !isValidTimeZone(body.timeZone)) throw bad('timeZone must be an IANA time zone');
    p.timeZone = body.timeZone;
  }
  if (body.isAllDay !== undefined) {
    if (typeof body.isAllDay !== 'boolean') throw bad('isAllDay must be a boolean');
    p.isAllDay = body.isAllDay;
  }
  const location = clearableText(body.location, 'location', 500);
  if (location !== undefined) p.location = location;
  const description = clearableText(body.description, 'description', 20_000);
  if (description !== undefined) p.description = description;
  const url = parseMeetingUrl(body.onlineMeetingUrl);
  if (url !== undefined) p.onlineMeetingUrl = url;
  if (body.onlineMeeting !== undefined) {
    if (typeof body.onlineMeeting !== 'boolean') throw bad('onlineMeeting must be a boolean');
    p.onlineMeeting = body.onlineMeeting;
  }
  if (body.attendees !== undefined) p.attendees = parseAttendees(body.attendees);
  if (body.recurrence !== undefined) p.recurrence = body.recurrence === null ? null : parseRecurrence(body.recurrence);
  if (body.reminderMinutes !== undefined) {
    p.reminderMinutes =
      body.reminderMinutes === null ? null : intIn(body.reminderMinutes, 'reminderMinutes', 0, MAX_REMINDER_MINUTES);
  }
  if (body.showAs !== undefined) p.showAs = oneOf(body.showAs, SHOW_AS, 'showAs');
  if (body.categories !== undefined) p.categories = parseCategories(body.categories);
  if (body.sensitivity !== undefined) p.sensitivity = oneOf(body.sensitivity, SENSITIVITY, 'sensitivity');
  if (body.status !== undefined) p.status = oneOf(body.status, STATUS, 'status');
  return p;
}

function validateTimes(startMs: number, endMs: number, isAllDay: boolean): void {
  if (endMs <= startMs) throw bad('end must be after start');
  if (endMs - startMs > MAX_RANGE_DAYS * DAY_MS) throw bad(`events may last at most ${MAX_RANGE_DAYS} days`);
  if (isAllDay && (startMs % DAY_MS !== 0 || endMs % DAY_MS !== 0)) {
    throw bad('all-day events need date-aligned start and end (UTC midnight, end exclusive)');
  }
}

function validateRecord(rec: CalendarEventRecord): void {
  const s = Date.parse(rec.start);
  const e = Date.parse(rec.end);
  validateTimes(s, e, rec.isAllDay);
  const r = rec.recurrence;
  if (r?.until !== undefined && Date.parse(r.until) < s) throw bad('recurrence.until must not be before start');
}

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

function col(row: Row, key: string): string {
  const v = row[key];
  if (typeof v !== 'string') throw new Error(`calendar-engine: column ${key} is not text`);
  return v;
}

function rowToCalendar(row: Row): Calendar {
  return {
    id: col(row, 'id'),
    ownerId: col(row, 'owner_id'),
    name: col(row, 'name'),
    color: col(row, 'color') as CalendarColor,
    isDefault: Number(row.is_default) === 1,
    visible: Number(row.visible) === 1,
    createdAt: col(row, 'created_at'),
    updatedAt: col(row, 'updated_at'),
    shares: JSON.parse(col(row, 'shares_json')) as CalendarShare[],
  };
}

function rowToRecord(row: Row): CalendarEventRecord {
  const data = JSON.parse(col(row, 'data_json')) as CalendarEventRecord;
  return { ...data, id: col(row, 'id'), ownerId: col(row, 'owner_id'), calendarId: col(row, 'calendar_id') };
}

export function toPublicEvent(rec: CalendarEventRecord): CalendarEvent {
  const { uid: _uid, sequence: _seq, exdates: _ex, overrides: _ov, ...event } = rec;
  return structuredClone(event);
}

const OPTIONAL_TEXT_KEYS = ['location', 'description', 'onlineMeetingUrl'] as const;

function makeOccurrence(rec: CalendarEventRecord, color: CalendarColor, origMs: number | null): EventOccurrence {
  const base = toPublicEvent(rec);
  if (!rec.recurrence || origMs === null) {
    return { ...base, occurrenceId: rec.id, occurrenceStart: rec.start, occurrenceEnd: rec.end, isException: false, color };
  }
  const origIso = iso(origMs);
  const duration = Date.parse(rec.end) - Date.parse(rec.start);
  const ov = rec.overrides[origIso];
  const occ: EventOccurrence = {
    ...base,
    occurrenceId: `${rec.id}:${origIso}`,
    seriesId: rec.id,
    occurrenceStart: origIso,
    occurrenceEnd: iso(origMs + duration),
    isException: ov !== undefined,
    color,
  };
  if (ov) {
    if (ov.title !== undefined) occ.title = ov.title;
    if (ov.start !== undefined) occ.occurrenceStart = ov.start;
    if (ov.end !== undefined) occ.occurrenceEnd = ov.end;
    for (const key of OPTIONAL_TEXT_KEYS) {
      const v = ov[key];
      if (v === null) delete occ[key];
      else if (v !== undefined) occ[key] = v;
    }
    if (ov.attendees !== undefined) occ.attendees = structuredClone(ov.attendees);
    if (ov.reminderMinutes !== undefined) occ.reminderMinutes = ov.reminderMinutes;
    if (ov.showAs !== undefined) occ.showAs = ov.showAs;
    if (ov.categories !== undefined) occ.categories = [...ov.categories];
    if (ov.sensitivity !== undefined) occ.sensitivity = ov.sensitivity;
    if (ov.status !== undefined) occ.status = ov.status;
    if (ov.myResponse !== undefined) occ.myResponse = ov.myResponse;
  }
  occ.start = occ.occurrenceStart;
  occ.end = occ.occurrenceEnd;
  return occ;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cal_calendars (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  visible INTEGER NOT NULL DEFAULT 1,
  shares_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cal_calendars_owner ON cal_calendars (owner_id);
CREATE TABLE IF NOT EXISTS cal_events (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  calendar_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  data_json TEXT NOT NULL,
  first_start_ms INTEGER NOT NULL,
  last_end_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cal_events_owner_start ON cal_events (owner_id, first_start_ms);
CREATE INDEX IF NOT EXISTS cal_events_owner_uid ON cal_events (owner_id, uid);
CREATE INDEX IF NOT EXISTS cal_events_owner_calendar ON cal_events (owner_id, calendar_id);
`;

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

function parseHhmm(value: string | null | undefined, field: string, fallback: string): { hour: number; minute: number } {
  const v = value ?? fallback;
  const m = HHMM.exec(v);
  if (!m) throw bad(`${field} must be HH:MM`);
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class CalendarStore {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;
  private readonly exportLimit: number;

  constructor(options: CalendarStoreOptions = {}) {
    const path = options.dbPath ?? ':memory:';
    this.db = new DatabaseSync(path);
    this.clock = options.now ?? (() => new Date());
    this.exportLimit = options.exportLimit !== undefined && options.exportLimit > 0 ? options.exportLimit : EXPORT_LIMIT;
    configureSqliteConnection(this.db, path);
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  now(): Date {
    return this.clock();
  }

  private nowIso(): string {
    return this.clock().toISOString();
  }

  private txDepth = 0;

  /** Runs `fn` in one SQLite transaction (BEGIN IMMEDIATE / COMMIT, ROLLBACK on error). Re-entrant. */
  private tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth += 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // The transaction may already be closed by SQLite; the original error matters.
      }
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  // ---- Calendars ----------------------------------------------------------

  listCalendars(ownerId: string): Calendar[] {
    this.getDefaultCalendar(ownerId);
    const rows = this.db
      .prepare('SELECT * FROM cal_calendars WHERE owner_id = ? ORDER BY is_default DESC, created_at, rowid')
      .all(ownerId) as Row[];
    return rows.map(rowToCalendar);
  }

  getDefaultCalendar(ownerId: string): Calendar {
    const row = this.db.prepare('SELECT * FROM cal_calendars WHERE owner_id = ? AND is_default = 1').get(ownerId) as
      | Row
      | undefined;
    if (row) return rowToCalendar(row);
    const now = this.nowIso();
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO cal_calendars (id, owner_id, name, color, is_default, visible, shares_json, created_at, updated_at) VALUES (?, ?, 'Calendar', 'blue', 1, 1, '[]', ?, ?)",
      )
      .run(id, ownerId, now, now);
    return this.getCalendar(ownerId, id);
  }

  getCalendar(ownerId: string, id: string): Calendar {
    const row = this.db.prepare('SELECT * FROM cal_calendars WHERE id = ? AND owner_id = ?').get(id, ownerId) as
      | Row
      | undefined;
    if (!row) throw missing('Calendar');
    return rowToCalendar(row);
  }

  createCalendar(ownerId: string, input: Record<string, unknown>): Calendar {
    this.getDefaultCalendar(ownerId);
    const name = requireText(input.name, 'name', 100);
    const color = input.color === undefined ? 'blue' : oneOf(input.color, CALENDAR_COLORS, 'color');
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM cal_calendars WHERE owner_id = ?').get(ownerId) as Row;
    if (Number(count.n) >= MAX_CALENDARS) {
      throw new RouteError('CALENDAR_LIMIT', 409, `At most ${MAX_CALENDARS} calendars are allowed`);
    }
    const now = this.nowIso();
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO cal_calendars (id, owner_id, name, color, is_default, visible, shares_json, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 1, '[]', ?, ?)",
      )
      .run(id, ownerId, name, color, now, now);
    return this.getCalendar(ownerId, id);
  }

  updateCalendar(ownerId: string, id: string, input: Record<string, unknown>): Calendar {
    const cal = this.getCalendar(ownerId, id);
    const name = input.name === undefined ? cal.name : requireText(input.name, 'name', 100);
    const color = input.color === undefined ? cal.color : oneOf(input.color, CALENDAR_COLORS, 'color');
    let visible = cal.visible;
    if (input.visible !== undefined) {
      if (typeof input.visible !== 'boolean') throw bad('visible must be a boolean');
      visible = input.visible;
    }
    this.db
      .prepare('UPDATE cal_calendars SET name = ?, color = ?, visible = ?, updated_at = ? WHERE id = ? AND owner_id = ?')
      .run(name, color, visible ? 1 : 0, this.nowIso(), id, ownerId);
    return this.getCalendar(ownerId, id);
  }

  deleteCalendar(ownerId: string, id: string): void {
    this.tx(() => {
      const cal = this.getCalendar(ownerId, id);
      if (cal.isDefault) throw new RouteError('DEFAULT_CALENDAR', 409, 'The default calendar cannot be deleted');
      // Events carry their exceptions and reminders in the record; shares live on the calendar row.
      this.db.prepare('DELETE FROM cal_events WHERE owner_id = ? AND calendar_id = ?').run(ownerId, id);
      this.db.prepare('DELETE FROM cal_calendars WHERE id = ? AND owner_id = ?').run(id, ownerId);
    });
  }

  /** True when `rawId` (event id or occurrenceId) names an event stored under `ownerId`. */
  ownsEvent(ownerId: string, rawId: string): boolean {
    if (rawId.length === 0 || rawId.length > 120) return false;
    const idx = rawId.indexOf(':');
    const id = idx < 0 ? rawId : rawId.slice(0, idx);
    return this.db.prepare('SELECT 1 AS x FROM cal_events WHERE id = ? AND owner_id = ?').get(id, ownerId) !== undefined;
  }

  hasCalendar(ownerId: string, id: string): boolean {
    return this.db.prepare('SELECT 1 AS x FROM cal_calendars WHERE id = ? AND owner_id = ?').get(id, ownerId) !== undefined;
  }

  /** Calendars other users shared with any of `emails`. Re-read on every call, so revoking takes effect at once. */
  sharedGrants(requesterId: string, emails: string[]): SharedGrant[] {
    const out: SharedGrant[] = [];
    const seen = new Set<string>();
    for (const raw of new Set(emails.map((e) => e.trim().toLowerCase()).filter((e) => e !== ''))) {
      const pattern = `%"email":${JSON.stringify(raw).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const rows = this.db
        .prepare("SELECT * FROM cal_calendars WHERE owner_id != ? AND shares_json LIKE ? ESCAPE '\\'")
        .all(requesterId, pattern) as Row[];
      for (const row of rows) {
        const cal = rowToCalendar(row);
        if (seen.has(cal.id)) continue;
        const share = cal.shares.find((s) => s.email.toLowerCase() === raw);
        if (!share) continue;
        seen.add(cal.id);
        out.push({ ownerId: cal.ownerId, calendar: cal, permission: share.permission });
      }
    }
    return out;
  }

  /** The grant covering an event (by id or occurrenceId) that lives in a calendar shared with the requester. */
  findSharedEvent(rawId: string, grants: SharedGrant[]): SharedGrant | null {
    if (grants.length === 0 || rawId.length === 0 || rawId.length > 120) return null;
    const idx = rawId.indexOf(':');
    const id = idx < 0 ? rawId : rawId.slice(0, idx);
    const row = this.db.prepare('SELECT owner_id, calendar_id FROM cal_events WHERE id = ?').get(id) as Row | undefined;
    if (!row) return null;
    return grants.find((g) => g.ownerId === row.owner_id && g.calendar.id === row.calendar_id) ?? null;
  }

  /** Occurrences of the calendars in `grants` within a validated range, tagged shared with their permission. */
  listSharedEvents(
    grants: SharedGrant[],
    filters: { start: unknown; end: unknown; calendarId?: string | null; q?: string | null },
  ): EventOccurrence[] {
    const { startMs, endMs } = parseRange(filters.start, filters.end);
    const q = filters.q && filters.q.trim() !== '' ? filters.q.trim().toLowerCase().slice(0, 200) : undefined;
    const out: EventOccurrence[] = [];
    for (const g of grants) {
      if (filters.calendarId && filters.calendarId !== g.calendar.id) continue;
      for (const occ of this.occurrencesBetween(g.ownerId, startMs, endMs, g.calendar.id, q)) {
        out.push({ ...occ, shared: true, permission: g.permission });
      }
    }
    return out;
  }

  setShares(ownerId: string, id: string, shares: unknown): Calendar {
    this.getCalendar(ownerId, id);
    if (!Array.isArray(shares)) throw bad('shares must be an array');
    if (shares.length > 100) throw bad('shares must have at most 100 entries');
    const me = ownerEmail(ownerId);
    const byEmail = new Map<string, CalendarShare>();
    for (const item of shares) {
      if (!isPlainObject(item)) throw bad('each share must be an object');
      const email = normalizeEmail(item.email, 'share email');
      if (email === me) throw bad('cannot share a calendar with yourself');
      const permission = item.permission === undefined ? 'view' : oneOf(item.permission, ['view', 'edit'] as const, 'permission');
      byEmail.set(email, { email, permission });
    }
    this.db
      .prepare('UPDATE cal_calendars SET shares_json = ?, updated_at = ? WHERE id = ? AND owner_id = ?')
      .run(JSON.stringify([...byEmail.values()]), this.nowIso(), id, ownerId);
    return this.getCalendar(ownerId, id);
  }

  private colorMap(ownerId: string): Map<string, CalendarColor> {
    const rows = this.db.prepare('SELECT id, color FROM cal_calendars WHERE owner_id = ?').all(ownerId) as Row[];
    return new Map(rows.map((r) => [col(r, 'id'), col(r, 'color') as CalendarColor]));
  }

  // ---- Event persistence --------------------------------------------------

  private saveRecord(rec: CalendarEventRecord, isNew: boolean): void {
    validateRecord(rec);
    const { first, last } = seriesBounds(rec);
    const { id: _id, ownerId: _owner, calendarId: _cal, ...data } = rec;
    const json = JSON.stringify(data);
    if (isNew) {
      this.db
        .prepare(
          'INSERT INTO cal_events (id, owner_id, calendar_id, uid, data_json, first_start_ms, last_end_ms, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(rec.id, rec.ownerId, rec.calendarId, rec.uid, json, first, last, rec.createdAt, rec.updatedAt);
    } else {
      this.db
        .prepare(
          'UPDATE cal_events SET calendar_id = ?, uid = ?, data_json = ?, first_start_ms = ?, last_end_ms = ?, updated_at = ? WHERE id = ? AND owner_id = ?',
        )
        .run(rec.calendarId, rec.uid, json, first, last, rec.updatedAt, rec.id, rec.ownerId);
    }
  }

  private getRecord(ownerId: string, id: string): CalendarEventRecord {
    const row = this.db.prepare('SELECT * FROM cal_events WHERE id = ? AND owner_id = ?').get(id, ownerId) as
      | Row
      | undefined;
    if (!row) throw missing('Event');
    return rowToRecord(row);
  }

  /** Resolves an event id or occurrenceId (`${id}:${originalStartIso}`). */
  private resolve(ownerId: string, rawId: string): { rec: CalendarEventRecord; origMs: number | null } {
    if (rawId.length === 0 || rawId.length > 120) throw missing('Event');
    const idx = rawId.indexOf(':');
    if (idx < 0) return { rec: this.getRecord(ownerId, rawId), origMs: null };
    const rec = this.getRecord(ownerId, rawId.slice(0, idx));
    const ms = Date.parse(rawId.slice(idx + 1));
    if (Number.isNaN(ms)) throw missing('Event occurrence');
    if (!rec.recurrence) {
      if (ms === Date.parse(rec.start)) return { rec, origMs: null };
      throw missing('Event occurrence');
    }
    const key = iso(ms);
    if (rec.exdates.includes(key)) throw missing('Event occurrence');
    if (!rec.overrides[key] && !isSeriesOccurrence(rec, ms)) throw missing('Event occurrence');
    return { rec, origMs: ms };
  }

  private requireCalendarId(ownerId: string, calendarId: string | undefined): string {
    if (calendarId === undefined) return this.getDefaultCalendar(ownerId).id;
    return this.getCalendar(ownerId, calendarId).id;
  }

  /** Series master (or occurrence's master) with exdates/overrides, for ICS export. */
  getEventRecord(ownerId: string, id: string): CalendarEventRecord {
    return this.resolve(ownerId, id).rec;
  }

  listEventRecords(ownerId: string, calendarId?: string): CalendarEventRecord[] {
    return this.listEventRecordsLimited(ownerId, calendarId).records;
  }

  /** Series records for export, at most `exportLimit` (default 50000); `truncated` is true when more exist. */
  listEventRecordsLimited(ownerId: string, calendarId?: string): { records: CalendarEventRecord[]; truncated: boolean } {
    const limit = this.exportLimit;
    const rows = (
      calendarId === undefined
        ? this.db.prepare('SELECT * FROM cal_events WHERE owner_id = ? ORDER BY first_start_ms, rowid LIMIT ?').all(ownerId, limit + 1)
        : this.db
            .prepare('SELECT * FROM cal_events WHERE owner_id = ? AND calendar_id = ? ORDER BY first_start_ms, rowid LIMIT ?')
            .all(ownerId, calendarId, limit + 1)
    ) as Row[];
    const truncated = rows.length > limit;
    return { records: rows.slice(0, limit).map(rowToRecord), truncated };
  }

  // ---- Event CRUD ---------------------------------------------------------

  /**
   * `organizer` is the owner's mail identity. Without it the owner id is used,
   * which is only an address when owner ids are emails (tests, legacy).
   */
  createEvent(ownerId: string, body: Record<string, unknown>, organizer?: { email: string; name?: string }): CalendarEventRecord {
    const org = organizer && organizer.email.includes('@')
      ? { email: organizer.email.trim().toLowerCase(), ...(organizer.name ? { name: organizer.name } : {}) }
      : undefined;
    return this.createFromPatch(ownerId, parseEventPatch(body), org ? { organizer: org } : {});
  }

  private createFromPatch(
    ownerId: string,
    p: EventPatch,
    extra: Partial<Pick<CalendarEventRecord, 'uid' | 'organizer' | 'myResponse' | 'sequence' | 'exdates' | 'overrides'>>,
  ): CalendarEventRecord {
    if (p.title === undefined) throw bad('title is required');
    if (p.start === undefined) throw bad('start is required');
    if (p.end === undefined) throw bad('end is required');
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM cal_events WHERE owner_id = ?').get(ownerId) as Row;
    if (Number(count.n) >= MAX_EVENTS) throw new RouteError('EVENT_LIMIT', 409, 'Event limit reached');
    const calendarId = this.requireCalendarId(ownerId, p.calendarId);
    const isAllDay = p.isAllDay ?? false;
    const now = this.nowIso();
    const id = randomUUID();
    const rec: CalendarEventRecord = {
      id,
      ownerId,
      calendarId,
      title: p.title,
      start: iso(p.start),
      end: iso(p.end),
      timeZone: p.timeZone ?? 'UTC',
      isAllDay,
      attendees: p.attendees ?? [],
      organizer: extra.organizer ?? { email: ownerEmail(ownerId) },
      reminderMinutes: p.reminderMinutes === undefined ? 15 : p.reminderMinutes,
      showAs: p.showAs ?? (isAllDay ? 'free' : 'busy'),
      categories: p.categories ?? [],
      sensitivity: p.sensitivity ?? 'normal',
      status: p.status ?? 'confirmed',
      myResponse: extra.myResponse ?? 'accepted',
      createdAt: now,
      updatedAt: now,
      uid: extra.uid ?? `${id}@quantmail.in`,
      sequence: extra.sequence ?? 0,
      exdates: extra.exdates ?? [],
      overrides: extra.overrides ?? {},
    };
    if (p.location) rec.location = p.location;
    if (p.description) rec.description = p.description;
    if (p.onlineMeetingUrl) rec.onlineMeetingUrl = p.onlineMeetingUrl;
    else if (p.onlineMeeting) rec.onlineMeetingUrl = newMeetingUrl();
    if (p.recurrence) rec.recurrence = p.recurrence;
    this.saveRecord(rec, true);
    return rec;
  }

  getEvent(ownerId: string, id: string): CalendarEvent | EventOccurrence {
    const { rec, origMs } = this.resolve(ownerId, id);
    if (origMs === null) return toPublicEvent(rec);
    const color = this.colorMap(ownerId).get(rec.calendarId) ?? 'blue';
    return makeOccurrence(rec, color, origMs);
  }

  private applyMasterPatch(ownerId: string, rec: CalendarEventRecord, p: EventPatch, origMs: number | null): void {
    const before = JSON.stringify([rec.start, rec.timeZone, rec.isAllDay, rec.recurrence ?? null]);
    if (p.calendarId !== undefined) rec.calendarId = this.requireCalendarId(ownerId, p.calendarId);
    if (p.title !== undefined) rec.title = p.title;
    const masterStart = Date.parse(rec.start);
    const masterEnd = Date.parse(rec.end);
    if (p.start !== undefined || p.end !== undefined) {
      if (origMs !== null) {
        // Editing the series from one occurrence: shift the series by the occurrence's delta.
        const occStart = origMs;
        const ov = rec.overrides[iso(origMs)];
        const curStart = ov?.start ? Date.parse(ov.start) : occStart;
        const curEnd = ov?.end ? Date.parse(ov.end) : occStart + (masterEnd - masterStart);
        const newStart = p.start ?? curStart;
        const newEnd = p.end ?? (p.start !== undefined ? newStart + (curEnd - curStart) : curEnd);
        const shifted = masterStart + (newStart - occStart);
        rec.start = iso(shifted);
        rec.end = iso(shifted + (newEnd - newStart));
      } else {
        const newStart = p.start ?? masterStart;
        const newEnd = p.end ?? (p.start !== undefined ? newStart + (masterEnd - masterStart) : masterEnd);
        rec.start = iso(newStart);
        rec.end = iso(newEnd);
      }
    }
    if (p.timeZone !== undefined) rec.timeZone = p.timeZone;
    if (p.isAllDay !== undefined) rec.isAllDay = p.isAllDay;
    for (const key of OPTIONAL_TEXT_KEYS) {
      const v = p[key];
      if (v === null) delete rec[key];
      else if (v !== undefined) rec[key] = v;
    }
    if (p.onlineMeeting === true && !rec.onlineMeetingUrl) rec.onlineMeetingUrl = newMeetingUrl();
    if (p.onlineMeeting === false) delete rec.onlineMeetingUrl;
    if (p.attendees !== undefined) rec.attendees = p.attendees;
    if (p.recurrence === null) delete rec.recurrence;
    else if (p.recurrence !== undefined) rec.recurrence = p.recurrence;
    if (p.reminderMinutes !== undefined) rec.reminderMinutes = p.reminderMinutes;
    if (p.showAs !== undefined) rec.showAs = p.showAs;
    if (p.categories !== undefined) rec.categories = p.categories;
    if (p.sensitivity !== undefined) rec.sensitivity = p.sensitivity;
    if (p.status !== undefined) rec.status = p.status;
    const after = JSON.stringify([rec.start, rec.timeZone, rec.isAllDay, rec.recurrence ?? null]);
    if (before !== after) {
      // Occurrence keys no longer line up with the new series.
      rec.exdates = [];
      rec.overrides = {};
    }
    rec.sequence += 1;
    rec.updatedAt = this.nowIso();
  }

  updateEvent(ownerId: string, id: string, body: Record<string, unknown>, scope: EditScope = 'all'): UpdateResult {
    const p = parseEventPatch(body);
    const { rec, origMs } = this.resolve(ownerId, id);
    const previous = structuredClone(rec);

    if (origMs !== null && scope === 'this') {
      for (const key of ['recurrence', 'calendarId', 'timeZone', 'isAllDay'] as const) {
        if (p[key] !== undefined) throw bad(`${key} cannot be changed for a single occurrence`);
      }
      const key = iso(origMs);
      const duration = Date.parse(rec.end) - Date.parse(rec.start);
      const cur = rec.overrides[key] ?? {};
      const curStart = cur.start ? Date.parse(cur.start) : origMs;
      const curEnd = cur.end ? Date.parse(cur.end) : origMs + duration;
      const newStart = p.start ?? curStart;
      const newEnd = p.end ?? (p.start !== undefined ? newStart + (curEnd - curStart) : curEnd);
      validateTimes(newStart, newEnd, rec.isAllDay);
      const next: OccurrenceOverride = { ...cur };
      if (newStart !== origMs || cur.start) next.start = iso(newStart);
      if (newEnd !== origMs + duration || cur.end) next.end = iso(newEnd);
      if (p.title !== undefined) next.title = p.title;
      for (const k of OPTIONAL_TEXT_KEYS) if (p[k] !== undefined) next[k] = p[k];
      if (p.onlineMeeting === true && !(next.onlineMeetingUrl ?? rec.onlineMeetingUrl)) next.onlineMeetingUrl = newMeetingUrl();
      if (p.onlineMeeting === false) next.onlineMeetingUrl = null;
      if (p.attendees !== undefined) next.attendees = p.attendees;
      if (p.reminderMinutes !== undefined) next.reminderMinutes = p.reminderMinutes;
      if (p.showAs !== undefined) next.showAs = p.showAs;
      if (p.categories !== undefined) next.categories = p.categories;
      if (p.sensitivity !== undefined) next.sensitivity = p.sensitivity;
      if (p.status !== undefined) next.status = p.status;
      rec.overrides[key] = next;
      rec.sequence += 1;
      rec.updatedAt = this.nowIso();
      this.saveRecord(rec, false);
      const color = this.colorMap(ownerId).get(rec.calendarId) ?? 'blue';
      return { event: makeOccurrence(rec, color, origMs), record: rec, previous, occurrenceIso: key };
    }

    if (origMs !== null && scope === 'following' && origMs !== Date.parse(rec.start) && rec.recurrence) {
      return this.tx(() => {
        const { head, tail } = this.split(rec, origMs);
        this.applyMasterPatch(ownerId, tail, p, Date.parse(tail.start) === origMs ? null : origMs);
        validateRecord(tail);
        this.saveRecord(head, false);
        this.saveRecord(tail, true);
        return { event: toPublicEvent(tail), record: tail, previous, truncated: head };
      });
    }

    this.applyMasterPatch(ownerId, rec, p, origMs);
    this.saveRecord(rec, false);
    return { event: toPublicEvent(rec), record: rec, previous };
  }

  /** Splits a series at an occurrence: head ends before it, tail is a new series starting at it. */
  private split(rec: CalendarEventRecord, origMs: number): { head: CalendarEventRecord; tail: CalendarEventRecord } {
    const r = rec.recurrence;
    if (!r) throw bad('event is not recurring');
    let index = 0;
    for (const ms of seriesStarts(rec)) {
      if (ms >= origMs) break;
      index += 1;
    }
    const duration = Date.parse(rec.end) - Date.parse(rec.start);
    const now = this.nowIso();
    const tailId = randomUUID();
    const tail: CalendarEventRecord = structuredClone(rec);
    tail.id = tailId;
    tail.uid = `${tailId}@quantmail.in`;
    tail.sequence = 0;
    tail.createdAt = now;
    tail.updatedAt = now;
    tail.start = iso(origMs);
    tail.end = iso(origMs + duration);
    tail.exdates = rec.exdates.filter((d) => Date.parse(d) >= origMs);
    tail.overrides = Object.fromEntries(Object.entries(rec.overrides).filter(([k]) => Date.parse(k) >= origMs));
    if (r.count !== undefined && tail.recurrence) tail.recurrence.count = Math.max(1, r.count - index);
    const head = rec;
    this.truncate(head, origMs, index);
    return { head, tail };
  }

  private truncate(rec: CalendarEventRecord, origMs: number, index: number): void {
    const r = rec.recurrence;
    if (!r) return;
    if (r.count !== undefined) r.count = Math.max(1, index);
    else r.until = iso(origMs - 1000);
    rec.exdates = rec.exdates.filter((d) => Date.parse(d) < origMs);
    rec.overrides = Object.fromEntries(Object.entries(rec.overrides).filter(([k]) => Date.parse(k) < origMs));
    rec.sequence += 1;
    rec.updatedAt = this.nowIso();
  }

  deleteEvent(ownerId: string, id: string, scope: EditScope = 'all'): DeleteResult {
    const { rec, origMs } = this.resolve(ownerId, id);
    if (origMs === null || scope === 'all' || (scope === 'following' && origMs === Date.parse(rec.start))) {
      this.db.prepare('DELETE FROM cal_events WHERE id = ? AND owner_id = ?').run(rec.id, ownerId);
      rec.status = 'cancelled';
      return { scope: 'all', record: rec };
    }
    const key = iso(origMs);
    if (scope === 'this') {
      delete rec.overrides[key];
      if (!rec.exdates.includes(key)) rec.exdates.push(key);
      rec.exdates.sort();
      rec.sequence += 1;
      rec.updatedAt = this.nowIso();
      this.saveRecord(rec, false);
      return { scope: 'this', record: rec, occurrenceIso: key };
    }
    let index = 0;
    for (const ms of seriesStarts(rec)) {
      if (ms >= origMs) break;
      index += 1;
    }
    this.truncate(rec, origMs, index);
    this.saveRecord(rec, false);
    return { scope: 'following', record: rec, occurrenceIso: key };
  }

  /**
   * Records the owner's RSVP. `identityEmails` are the owner's other addresses (aliases, handle address)
   * so an invite sent to any of them is matched. The result carries what an iTIP REPLY needs.
   */
  respond(
    ownerId: string,
    id: string,
    body: Record<string, unknown>,
    identityEmails: string[] = [],
  ): RespondResult {
    const response = oneOf(body.response, ['accepted', 'tentative', 'declined'] as const, 'response');
    const comment = body.comment === undefined || body.comment === null ? undefined : (clearableText(body.comment, 'comment', 2000) ?? undefined);
    const { rec, origMs } = this.resolve(ownerId, id);
    const mine = new Set([ownerEmail(ownerId), ...identityEmails.map((e) => e.trim().toLowerCase())]);
    const isMe = (a: Attendee): boolean => mine.has(a.email.toLowerCase());
    const listed = (origMs !== null ? (rec.overrides[iso(origMs)]?.attendees ?? rec.attendees) : rec.attendees).find(isMe);
    const attendeeEmail = listed?.email ?? ownerEmail(ownerId);
    if (origMs !== null) {
      const key = iso(origMs);
      const ov = rec.overrides[key] ?? {};
      ov.myResponse = response;
      if (ov.attendees) ov.attendees = ov.attendees.map((a) => (isMe(a) ? { ...a, response } : a));
      rec.overrides[key] = ov;
    } else {
      rec.myResponse = response;
    }
    if (origMs === null) rec.attendees = rec.attendees.map((a) => (isMe(a) ? { ...a, response } : a));
    rec.updatedAt = this.nowIso();
    this.saveRecord(rec, false);
    const base: RespondResult = {
      event: toPublicEvent(rec),
      record: rec,
      response,
      attendeeEmail,
      ...(listed?.name ? { attendeeName: listed.name } : {}),
      ...(comment ? { comment } : {}),
    };
    if (origMs === null) return base;
    const color = this.colorMap(ownerId).get(rec.calendarId) ?? 'blue';
    return { ...base, event: makeOccurrence(rec, color, origMs), occurrenceIso: iso(origMs) };
  }

  // ---- Queries ------------------------------------------------------------

  /** Validated range query (≤ 366 days). */
  listEvents(
    ownerId: string,
    filters: { start: unknown; end: unknown; calendarId?: string | null; q?: string | null },
  ): EventOccurrence[] {
    const { startMs, endMs } = parseRange(filters.start, filters.end);
    let q: string | undefined;
    if (filters.q !== undefined && filters.q !== null && filters.q.trim() !== '') {
      if (filters.q.length > 200) throw bad('q must be at most 200 characters');
      q = filters.q.trim().toLowerCase();
    }
    let calendarId: string | undefined;
    if (filters.calendarId) calendarId = this.getCalendar(ownerId, filters.calendarId).id;
    return this.occurrencesBetween(ownerId, startMs, endMs, calendarId, q);
  }

  private occurrencesBetween(ownerId: string, startMs: number, endMs: number, calendarId?: string, q?: string): EventOccurrence[] {
    const colors = this.colorMap(ownerId);
    const rows = (
      calendarId === undefined
        ? this.db
            .prepare(
              'SELECT * FROM cal_events WHERE owner_id = ? AND first_start_ms < ? AND (last_end_ms IS NULL OR last_end_ms > ?)',
            )
            .all(ownerId, endMs, startMs)
        : this.db
            .prepare(
              'SELECT * FROM cal_events WHERE owner_id = ? AND calendar_id = ? AND first_start_ms < ? AND (last_end_ms IS NULL OR last_end_ms > ?)',
            )
            .all(ownerId, calendarId, endMs, startMs)
    ) as Row[];
    const out: EventOccurrence[] = [];
    const overlaps = (o: EventOccurrence): boolean =>
      Date.parse(o.occurrenceStart) < endMs && Date.parse(o.occurrenceEnd) > startMs;
    for (const row of rows) {
      const rec = rowToRecord(row);
      const color = colors.get(rec.calendarId) ?? 'blue';
      if (!rec.recurrence) {
        const occ = makeOccurrence(rec, color, null);
        if (overlaps(occ)) out.push(occ);
        continue;
      }
      const ex = new Set(rec.exdates);
      for (const ms of expandSeries(rec, startMs, endMs)) {
        const key = iso(ms);
        if (ex.has(key) || rec.overrides[key]) continue;
        out.push(makeOccurrence(rec, color, ms));
      }
      for (const key of Object.keys(rec.overrides)) {
        if (ex.has(key)) continue;
        const occ = makeOccurrence(rec, color, Date.parse(key));
        if (overlaps(occ)) out.push(occ);
      }
    }
    const filtered = out.filter((o) => {
      if (o.status === 'cancelled') return false;
      if (!q) return true;
      return [o.title, o.location, o.description].some((v) => v !== undefined && v.toLowerCase().includes(q));
    });
    filtered.sort((a, b) => a.occurrenceStart.localeCompare(b.occurrenceStart) || a.title.localeCompare(b.title));
    return filtered.slice(0, MAX_LIST);
  }

  availability(
    ownerId: string,
    opts: {
      start: unknown;
      end: unknown;
      durationMinutes?: string | number | null;
      workStart?: string | null;
      workEnd?: string | null;
      timeZone?: string | null;
    },
  ): { busy: TimeSlot[]; free: TimeSlot[] } {
    const { startMs, endMs } = parseRange(opts.start, opts.end);
    const rawDuration = opts.durationMinutes ?? 30;
    const duration = typeof rawDuration === 'string' ? Number(rawDuration) : rawDuration;
    intIn(duration, 'durationMinutes', 5, 1440);
    const tz = opts.timeZone || 'UTC';
    if (!isValidTimeZone(tz)) throw bad('timeZone must be an IANA time zone');
    const ws = parseHhmm(opts.workStart, 'workStart', '09:00');
    const we = parseHhmm(opts.workEnd, 'workEnd', '17:00');
    if (we.hour * 60 + we.minute <= ws.hour * 60 + ws.minute) throw bad('workEnd must be after workStart');

    const blocks = this.occurrencesBetween(ownerId, startMs, endMs)
      .filter((o) => o.showAs !== 'free' && o.myResponse !== 'declined')
      .map((o) => [Math.max(startMs, Date.parse(o.occurrenceStart)), Math.min(endMs, Date.parse(o.occurrenceEnd))] as const)
      .filter(([s, e]) => e > s)
      .sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const [s, e] of blocks) {
      const last = merged[merged.length - 1];
      if (last && s <= last[1]) last[1] = Math.max(last[1], e);
      else merged.push([s, e]);
    }

    const free: TimeSlot[] = [];
    const durMs = duration * MINUTE_MS;
    const first = zonedParts(startMs, tz);
    const lastPart = zonedParts(endMs - 1, tz);
    const firstDay = dayNumber(first.year, first.month, first.day);
    const lastDay = dayNumber(lastPart.year, lastPart.month, lastPart.day);
    let bi = 0;
    outer: for (let day = firstDay; day <= lastDay; day++) {
      const c = civil(day);
      if (c.dow === 0 || c.dow === 6) continue;
      const winStart = zonedToUtc({ year: c.year, month: c.month, day: c.day, hour: ws.hour, minute: ws.minute, second: 0 }, tz);
      const winEnd = zonedToUtc({ year: c.year, month: c.month, day: c.day, hour: we.hour, minute: we.minute, second: 0 }, tz);
      for (let t = winStart; t + durMs <= winEnd; t += durMs) {
        if (t < startMs || t + durMs > endMs) continue;
        while (bi < merged.length && (merged[bi]?.[1] ?? 0) <= t) bi++;
        const block = merged[bi];
        if (block && block[0] < t + durMs) continue;
        free.push({ start: iso(t), end: iso(t + durMs) });
        if (free.length >= MAX_FREE_SLOTS) break outer;
      }
    }
    return { busy: merged.map(([s, e]) => ({ start: iso(s), end: iso(e) })), free };
  }

  reminders(ownerId: string, withinRaw?: string | number | null): ReminderItem[] {
    const within = withinRaw === undefined || withinRaw === null || withinRaw === '' ? 60 : Number(withinRaw);
    intIn(within, 'within', 1, 10_080);
    const nowMs = this.clock().getTime();
    const horizon = nowMs + within * MINUTE_MS;
    const occs = this.occurrencesBetween(ownerId, nowMs, horizon + MAX_REMINDER_MINUTES * MINUTE_MS);
    const out: ReminderItem[] = [];
    for (const o of occs) {
      if (o.reminderMinutes === null || o.myResponse === 'declined') continue;
      const startMs = Date.parse(o.occurrenceStart);
      if (startMs <= nowMs) continue;
      const remindAt = startMs - o.reminderMinutes * MINUTE_MS;
      if (remindAt > horizon) continue;
      out.push({ occurrenceId: o.occurrenceId, title: o.title, occurrenceStart: o.occurrenceStart, remindAt: iso(remindAt) });
    }
    out.sort((a, b) => a.remindAt.localeCompare(b.remindAt));
    return out;
  }

  // ---- Incoming iTIP ------------------------------------------------------

  /**
   * Applies a parsed iTIP message to the owner's calendar. `fromEmail` (the verified mail sender) must match
   * the organizer for REQUEST/CANCEL and the attendee for REPLY; otherwise the message is ignored.
   * `toEmails` lists the owner's other addresses so the matching ATTENDEE entry is found.
   */
  ingestParsed(
    ownerId: string,
    method: string | undefined,
    events: ParsedIcsEvent[],
    opts: { fromEmail?: string | undefined; toEmails?: string[] | undefined } = {},
  ): IngestResult {
    const ev = events[0];
    if (!ev || !method) return { action: 'ignored' };
    const from = opts.fromEmail?.trim().toLowerCase() || undefined;
    const me = ownerEmail(ownerId);
    const mine = new Set([me, ...(opts.toEmails ?? []).map((e) => e.trim().toLowerCase())]);
    const baseUid = ev.uid.includes('#') ? ev.uid.slice(0, ev.uid.indexOf('#')) : ev.uid;
    const existingRow = this.db.prepare('SELECT * FROM cal_events WHERE owner_id = ? AND uid = ?').get(ownerId, baseUid) as
      | Row
      | undefined;
    const existing = existingRow ? rowToRecord(existingRow) : undefined;
    const organizerEmail = ev.organizer?.email.toLowerCase();

    return this.tx((): IngestResult => {
      if (method === 'REQUEST') {
        if (from !== undefined && organizerEmail !== undefined && organizerEmail !== from) return { action: 'ignored' };
        if (existing) {
          if (existing.organizer.email.toLowerCase() === me) return { action: 'ignored' };
          if (from !== undefined && existing.organizer.email.toLowerCase() !== from) return { action: 'ignored' };
          if (ev.sequence <= existing.sequence) return { action: 'ignored' };
          const p = parseEventPatch({
            title: ev.title || '(No title)',
            start: ev.start,
            end: ev.end,
            timeZone: ev.timeZone,
            isAllDay: ev.isAllDay,
            location: ev.location ?? null,
            description: ev.description ?? null,
            onlineMeetingUrl: ev.onlineMeetingUrl ?? null,
            recurrence: ev.recurrence ?? null,
            status: 'confirmed',
          });
          p.attendees = this.inviteAttendees(ev, mine, existing.myResponse);
          this.applyMasterPatch(ownerId, existing, p, null);
          existing.exdates = ev.exdates.map((d) => iso(parseIsoMs(d, 'exdate')));
          existing.sequence = ev.sequence;
          this.saveRecord(existing, false);
          return { action: 'updated', eventId: existing.id };
        }
        const organizer = ev.organizer ? { ...ev.organizer, email: normalizeEmail(ev.organizer.email) } : from ? { email: from } : null;
        if (!organizer) return { action: 'ignored' };
        const p = parseEventPatch({
          title: ev.title || '(No title)',
          start: ev.start,
          end: ev.end,
          timeZone: ev.timeZone,
          isAllDay: ev.isAllDay,
          location: ev.location,
          description: ev.description,
          onlineMeetingUrl: ev.onlineMeetingUrl,
          recurrence: ev.recurrence ?? null,
          reminderMinutes: ev.reminderMinutes,
          categories: ev.categories,
          showAs: 'tentative',
        });
        p.attendees = this.inviteAttendees(ev, mine, 'none');
        const exdates = ev.exdates.map((d) => iso(parseIsoMs(d, 'exdate')));
        const rec = this.createFromPatch(ownerId, p, {
          uid: ev.uid,
          organizer,
          myResponse: 'none',
          sequence: ev.sequence,
          exdates,
        });
        return { action: 'created', eventId: rec.id };
      }
      if (method === 'CANCEL') {
        if (!existing || existing.organizer.email.toLowerCase() === me) return { action: 'ignored' };
        if (from !== undefined && existing.organizer.email.toLowerCase() !== from) return { action: 'ignored' };
        existing.status = 'cancelled';
        existing.sequence = Math.max(existing.sequence, ev.sequence);
        existing.updatedAt = this.nowIso();
        this.saveRecord(existing, false);
        return { action: 'cancelled', eventId: existing.id };
      }
      if (method === 'REPLY') {
        if (!existing || existing.organizer.email.toLowerCase() !== me) return { action: 'ignored' };
        const reply = ev.attendees?.[0];
        if (!reply) return { action: 'ignored' };
        const email = reply.email.toLowerCase();
        if (from !== undefined && email !== from) return { action: 'ignored' };
        const response = reply.response ?? 'none';
        const idx = existing.attendees.findIndex((a) => a.email.toLowerCase() === email);
        if (idx < 0) return { action: 'ignored' };
        const current = existing.attendees[idx];
        if (!current) return { action: 'ignored' };
        existing.attendees[idx] = { ...current, response };
        existing.updatedAt = this.nowIso();
        this.saveRecord(existing, false);
        return { action: 'reply-applied', eventId: existing.id };
      }
      return { action: 'ignored' };
    });
  }

  /** Attendees of an incoming invite with the owner's own entry forced to `response` (added when absent). */
  private inviteAttendees(ev: ParsedIcsEvent, mine: Set<string>, response: Rsvp): Attendee[] {
    const out: Attendee[] = [];
    let found = false;
    for (const a of (ev.attendees ?? []).slice(0, 500)) {
      const email = normalizeEmail(a.email, 'attendee email');
      const entry: Attendee = { email, type: a.type ?? 'required', response: a.response ?? 'none' };
      if (a.name) entry.name = a.name;
      if (mine.has(email)) {
        entry.response = response;
        found = true;
      }
      out.push(entry);
    }
    if (!found) {
      const first = [...mine][0];
      if (first) out.push({ email: first, type: 'required', response });
    }
    return out;
  }

  // ---- Import -------------------------------------------------------------

  /**
   * `self` is the owner's mail identity: `organizer` replaces the bare owner id on events without an ORGANIZER,
   * and `emails` are extra addresses that count as "me" when deciding the owner's RSVP.
   */
  importEvents(
    ownerId: string,
    events: ParsedIcsEvent[],
    calendarId?: string,
    self: { organizer?: { email: string; name?: string }; emails?: string[] } = {},
  ): { imported: number; skipped: number } {
    const targetCalendar = this.requireCalendarId(ownerId, calendarId);
    const ownId = ownerEmail(ownerId);
    const selfOrganizer =
      self.organizer && self.organizer.email.includes('@')
        ? { email: self.organizer.email.trim().toLowerCase(), ...(self.organizer.name ? { name: self.organizer.name } : {}) }
        : { email: ownId };
    const mineSet = new Set([ownId, selfOrganizer.email, ...(self.emails ?? []).map((e) => e.trim().toLowerCase())]);
    const isMe = (email: string): boolean => mineSet.has(email.toLowerCase());
    let imported = 0;
    let skipped = 0;
    for (const ev of events.slice(0, 1000)) {
      try {
        const body: Record<string, unknown> = {
          calendarId: targetCalendar,
          title: ev.title || '(No title)',
          start: ev.start,
          end: ev.end,
          timeZone: ev.timeZone,
          isAllDay: ev.isAllDay,
          location: ev.location,
          description: ev.description,
          onlineMeetingUrl: ev.onlineMeetingUrl,
          attendees: ev.attendees,
          recurrence: ev.recurrence ?? null,
          reminderMinutes: ev.reminderMinutes,
          showAs: ev.showAs,
          categories: ev.categories,
          sensitivity: ev.sensitivity,
          status: ev.status,
        };
        const p = parseEventPatch(body);
        const organizer = ev.organizer ? { ...ev.organizer, email: normalizeEmail(ev.organizer.email) } : selfOrganizer;
        const mine = (p.attendees ?? []).find((a) => isMe(a.email));
        const myResponse: Rsvp = isMe(organizer.email) ? 'accepted' : (mine?.response ?? 'none');
        const exdates = ev.exdates.map((d) => iso(parseIsoMs(d, 'exdate')));
        const overrides: Record<string, OccurrenceOverride> = {};
        for (const o of ev.overrides) {
          const key = iso(parseIsoMs(o.recurrenceId, 'recurrenceId'));
          const ov: OccurrenceOverride = {};
          if (o.start) ov.start = iso(parseIsoMs(o.start, 'start'));
          if (o.end) ov.end = iso(parseIsoMs(o.end, 'end'));
          if (o.title) ov.title = requireText(o.title, 'title', 255);
          if (o.location) ov.location = requireText(o.location, 'location', 500);
          if (o.description) ov.description = requireText(o.description, 'description', 20_000);
          if (o.status) ov.status = o.status;
          overrides[key] = ov;
        }
        const existing = this.db.prepare('SELECT * FROM cal_events WHERE owner_id = ? AND uid = ?').get(ownerId, ev.uid) as
          | Row
          | undefined;
        if (existing) {
          const rec = rowToRecord(existing);
          const sequence = rec.sequence;
          this.applyMasterPatch(ownerId, rec, p, null);
          rec.organizer = organizer;
          rec.exdates = exdates;
          rec.overrides = overrides;
          rec.sequence = Math.max(sequence + 1, ev.sequence);
          if (!isMe(organizer.email)) rec.myResponse = myResponse;
          this.saveRecord(rec, false);
        } else {
          this.createFromPatch(ownerId, p, { uid: ev.uid, organizer, myResponse, sequence: ev.sequence, exdates, overrides });
        }
        imported += 1;
      } catch (error) {
        if (!(error instanceof RouteError)) throw error;
        skipped += 1;
      }
    }
    skipped += Math.max(0, events.length - 1000);
    return { imported, skipped };
  }
}

export function parseRange(start: unknown, end: unknown): { startMs: number; endMs: number } {
  if (start === undefined || start === null || start === '') throw bad('start is required');
  if (end === undefined || end === null || end === '') throw bad('end is required');
  const startMs = parseIsoMs(start, 'start');
  const endMs = parseIsoMs(end, 'end');
  if (endMs <= startMs) throw bad('end must be after start');
  if (endMs - startMs > MAX_RANGE_DAYS * DAY_MS) {
    throw new RouteError('RANGE_TOO_LARGE', 400, `Range must be at most ${MAX_RANGE_DAYS} days`);
  }
  return { startMs, endMs };
}
