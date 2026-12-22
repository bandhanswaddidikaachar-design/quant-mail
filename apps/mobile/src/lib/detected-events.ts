/**
 * QuantMail Mobile - turns a Quanty "detected event" into a calendar event payload.
 * Pure helpers (no React Native imports) so vitest can load them.
 *
 * Contract: POST /v1/calendar/events (src/calendar-engine.ts parseEventPatch/validateTimes):
 *  - start/end are ISO-8601 strings, end must be after start, range 1970..2199;
 *  - all-day events need UTC-midnight aligned start and end (end exclusive).
 */

export interface DetectedEventInput {
  title: string;
  dateHint?: string;
  /** ISO date (YYYY-MM-DD) or date-time, present only when Quanty could determine it. */
  startDate?: string;
}

export interface CalendarDraft {
  title: string;
  start: string;
  end: string;
  isAllDay: boolean;
  description?: string;
}

export interface EditorPrefill {
  title: string;
  description?: string;
  start?: string;
  end?: string;
  allDay?: boolean;
}

export type ParsedStart =
  | { kind: 'date'; year: number; month: number; day: number }
  | { kind: 'dateTime'; date: Date };

const DAY_MS = 86_400_000;
const DEFAULT_DURATION_MS = 60 * 60 * 1000;
const MIN_YEAR = 1970;
const MAX_YEAR = 2199;
const MAX_TITLE = 255;
const MAX_DESCRIPTION = 2000;

function validYmd(year: number, month: number, day: number): boolean {
  if (year < MIN_YEAR || year > MAX_YEAR || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/** Strict parser for the ISO shapes Quanty is asked to return. Anything else yields null. */
export function parseDetectedStart(value: string | null | undefined): ParsedStart | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > 40) return null;

  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    return validYmd(year, month, day) ? { kind: 'date', year, month, day } : null;
  }

  const dateTime = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(text);
  if (!dateTime) return null;
  const year = Number(dateTime[1]);
  const month = Number(dateTime[2]);
  const day = Number(dateTime[3]);
  const hour = Number(dateTime[4]);
  const minute = Number(dateTime[5]);
  const second = dateTime[6] === undefined ? 0 : Number(dateTime[6]);
  if (!validYmd(year, month, day) || hour > 23 || minute > 59 || second > 59) return null;

  let zone = dateTime[8] ?? '';
  if (/^[+-]\d{4}$/.test(zone)) zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;
  if (/^[+-]/.test(zone)) {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59) return null;
  }
  const pad = (n: number): string => String(n).padStart(2, '0');
  const fraction = dateTime[7] ? `.${dateTime[7].padEnd(3, '0')}` : '';
  const normalized = `${dateTime[1]}-${dateTime[2]}-${dateTime[3]}T${pad(hour)}:${pad(minute)}:${pad(second)}${fraction}${zone.toUpperCase()}`;
  // Without an offset the ECMAScript date-time form is local time, which is what the user's calendar uses.
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : { kind: 'dateTime', date };
}

function cleanTitle(title: string | undefined): string {
  return (title ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);
}

function describe(event: DetectedEventInput, subject?: string): string | undefined {
  const lines: string[] = [];
  const hint = (event.dateHint ?? '').replace(/\s+/g, ' ').trim();
  if (hint) lines.push(`When (from the email): ${hint}`);
  const subj = (subject ?? '').replace(/\s+/g, ' ').trim();
  if (subj) lines.push(`Detected in email: ${subj}`);
  const text = lines.join('\n').slice(0, MAX_DESCRIPTION);
  return text || undefined;
}

/**
 * Payload for a direct POST /v1/calendar/events. Null when the event has no usable date
 * (the caller then opens the editor so the user picks one).
 */
export function draftFromDetectedEvent(event: DetectedEventInput, context: { subject?: string } = {}): CalendarDraft | null {
  const title = cleanTitle(event.title);
  const parsed = parseDetectedStart(event.startDate);
  if (!title || !parsed) return null;
  const description = describe(event, context.subject);
  if (parsed.kind === 'date') {
    const startMs = Date.UTC(parsed.year, parsed.month - 1, parsed.day);
    return {
      title,
      start: new Date(startMs).toISOString(),
      end: new Date(startMs + DAY_MS).toISOString(),
      isAllDay: true,
      ...(description ? { description } : {}),
    };
  }
  const startMs = parsed.date.getTime();
  return {
    title,
    start: new Date(startMs).toISOString(),
    end: new Date(startMs + DEFAULT_DURATION_MS).toISOString(),
    isAllDay: false,
    ...(description ? { description } : {}),
  };
}

/** Params for the EventEditor screen: used when the date is unknown or the user wants to edit first. */
export function editorPrefillFromDetectedEvent(event: DetectedEventInput, context: { subject?: string } = {}): EditorPrefill {
  const title = cleanTitle(event.title) || 'New event';
  const description = describe(event, context.subject);
  const prefill: EditorPrefill = { title, ...(description ? { description } : {}) };
  const parsed = parseDetectedStart(event.startDate);
  if (!parsed) return prefill;
  if (parsed.kind === 'date') {
    // The editor shows all-day ranges in local days and adds the exclusive end itself.
    prefill.start = new Date(parsed.year, parsed.month - 1, parsed.day).toISOString();
    prefill.allDay = true;
    return prefill;
  }
  prefill.start = parsed.date.toISOString();
  prefill.end = new Date(parsed.date.getTime() + DEFAULT_DURATION_MS).toISOString();
  return prefill;
}

const LABEL_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Human label for the confirmation dialog, in the device's local time (all-day uses the UTC calendar day). */
export function draftWhenLabel(draft: CalendarDraft): string {
  const start = new Date(draft.start);
  if (Number.isNaN(start.getTime())) return '';
  if (draft.isAllDay) {
    return `${LABEL_MONTHS[start.getUTCMonth()]} ${start.getUTCDate()}, ${start.getUTCFullYear()} (all day)`;
  }
  const hours = start.getHours();
  const minutes = String(start.getMinutes()).padStart(2, '0');
  const clock = `${hours % 12 === 0 ? 12 : hours % 12}:${minutes} ${hours < 12 ? 'AM' : 'PM'}`;
  return `${LABEL_MONTHS[start.getMonth()]} ${start.getDate()}, ${start.getFullYear()} at ${clock}`;
}

/** A calendar write counts as saved only when the server returned a non-blank string id. */
export function confirmedEventId(event: unknown): string | null {
  const id = (event as { id?: unknown } | null | undefined)?.id;
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null;
}

export function detectedEventKey(event: DetectedEventInput, index: number): string {
  return `${index}|${cleanTitle(event.title)}|${event.startDate ?? ''}`;
}
