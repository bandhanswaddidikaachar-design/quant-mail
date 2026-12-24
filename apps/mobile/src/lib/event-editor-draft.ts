/**
 * Canonical draft snapshot for EventEditorScreen dirty detection.
 *
 * Two editor drafts are the same edit when their snapshots match: whitespace save() trims,
 * omitted optional defaults and recurrence day ordering do not count as changes.
 */

import type { Attendee, Recurrence, ShowAs } from './calendar-types';

export interface EventDraftInput {
  title?: string | null;
  allDay?: boolean | null;
  start?: Date | number | null;
  end?: Date | number | null;
  recurrence?: Recurrence | null;
  location?: string | null;
  attendees?: Attendee[] | null;
  meetingUrl?: string | null;
  reminder?: number | null;
  showAs?: ShowAs | string | null;
  calendarId?: string | null;
  description?: string | null;
  /** Pending invite text that has been typed but not yet added as an attendee. */
  personQuery?: string | null;
}

function timeMs(value: Date | number | null | undefined): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function canonicalRecurrence(rec: Recurrence | null | undefined) {
  if (!rec) return null;
  return {
    freq: rec.freq,
    interval: rec.interval ?? 1,
    byDay: rec.byDay ? [...rec.byDay].sort() : null,
    byMonthDay: rec.byMonthDay ?? null,
    count: rec.count ?? null,
    until: rec.until ?? null,
  };
}

function canonicalAttendees(attendees: Attendee[] | null | undefined) {
  return (attendees ?? []).map((a) => ({
    email: (a.email ?? '').trim().toLowerCase(),
    name: (a.name ?? '').trim(),
    type: a.type ?? 'required',
    response: a.response ?? 'none',
  }));
}

export function eventDraftSnapshot(draft: EventDraftInput): string {
  const text = (value: string | null | undefined): string => (value ?? '').trim();
  return JSON.stringify({
    title: text(draft.title),
    allDay: !!draft.allDay,
    start: timeMs(draft.start),
    end: timeMs(draft.end),
    recurrence: canonicalRecurrence(draft.recurrence),
    location: text(draft.location),
    attendees: canonicalAttendees(draft.attendees),
    meetingUrl: draft.meetingUrl ?? null,
    reminder: draft.reminder === undefined ? 15 : draft.reminder,
    showAs: draft.showAs ?? 'busy',
    calendarId: draft.calendarId ?? null,
    description: text(draft.description),
    personQuery: text(draft.personQuery),
  });
}
