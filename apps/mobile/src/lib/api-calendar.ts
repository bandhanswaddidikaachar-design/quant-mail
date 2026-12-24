/**
 * QuantMail Mobile - Calendar API (contract: Calendar API in qm-engines-contract.md).
 * Every call goes through `apiClient.call`; errors surface to the screens, no mock fallbacks.
 */

import { apiClient } from './api-client';

import type { Calendar, CalendarColor, CalendarEvent, EventOccurrence, Recurrence, Rsvp, ShowAs } from './calendar-types';
export type { Attendee, Calendar, CalendarColor, CalendarEvent, EventOccurrence, Recurrence, Rsvp, ShowAs, Weekday } from './calendar-types';

export type EventScope = 'this' | 'following' | 'all';

export interface TimeSlot {
  start: string;
  end: string;
}

/** Busy blocks and free slots of `durationMinutes` inside work hours. */
export async function getAvailability(
  startIso: string,
  endIso: string,
  durationMinutes = 30
): Promise<{ busy: TimeSlot[]; free: TimeSlot[] }> {
  let timeZone: string | undefined;
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    timeZone = undefined;
  }
  const res = await apiClient.call<{ busy?: TimeSlot[]; free?: TimeSlot[] }>('/v1/calendar/availability', {
    params: { start: startIso, end: endIso, durationMinutes, timeZone },
  });
  return { busy: res?.busy ?? [], free: res?.free ?? [] };
}

/** Writable event fields for POST/PATCH. `null` clears an optional field on PATCH. */
export interface EventInput {
  calendarId?: string;
  title?: string;
  start?: string;
  end?: string;
  timeZone?: string;
  isAllDay?: boolean;
  location?: string | null;
  description?: string | null;
  onlineMeetingUrl?: string | null;
  attendees?: { email: string; name?: string; type?: 'required' | 'optional'; response?: Rsvp }[];
  recurrence?: Recurrence | null;
  reminderMinutes?: number | null;
  showAs?: ShowAs;
}

export async function listCalendars(): Promise<Calendar[]> {
  const res = await apiClient.call<{ calendars?: Calendar[] }>('/v1/calendar/calendars');
  return res?.calendars ?? [];
}

export async function updateCalendar(
  id: string,
  patch: { name?: string; color?: CalendarColor; visible?: boolean }
): Promise<Calendar> {
  const res = await apiClient.call<{ calendar: Calendar }>(`/v1/calendar/calendars/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: patch,
  });
  return res.calendar;
}

export async function listEvents(startIso: string, endIso: string, q?: string): Promise<EventOccurrence[]> {
  const res = await apiClient.call<{ events?: EventOccurrence[] }>('/v1/calendar/events', {
    params: { start: startIso, end: endIso, q },
  });
  return (res?.events ?? []).filter((event) => event.status !== 'cancelled');
}

/** `id` may be a series id or an occurrence id (`${id}:${occurrenceStartIso}`). */
export async function getEvent(id: string): Promise<CalendarEvent & Partial<EventOccurrence>> {
  const res = await apiClient.call<{ event: CalendarEvent & Partial<EventOccurrence> }>(
    `/v1/calendar/events/${encodeURIComponent(id)}`
  );
  return res.event;
}

export async function createEvent(body: EventInput): Promise<CalendarEvent> {
  const res = await apiClient.call<{ event: CalendarEvent }>('/v1/calendar/events', { method: 'POST', body });
  notifyCalendarChanged();
  return res.event;
}

export async function updateEvent(id: string, body: EventInput, scope: EventScope = 'all'): Promise<CalendarEvent> {
  const res = await apiClient.call<{ event: CalendarEvent }>(`/v1/calendar/events/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    params: { scope },
    body,
  });
  notifyCalendarChanged();
  return res.event;
}

export async function deleteEvent(id: string, scope: EventScope = 'all'): Promise<void> {
  await apiClient.call<void>(`/v1/calendar/events/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    params: { scope },
  });
  notifyCalendarChanged();
}

export async function respondToEvent(
  id: string,
  response: 'accepted' | 'tentative' | 'declined'
): Promise<CalendarEvent> {
  const res = await apiClient.call<{ event: CalendarEvent }>(
    `/v1/calendar/events/${encodeURIComponent(id)}/respond`,
    { method: 'POST', body: { response } }
  );
  notifyCalendarChanged();
  return res.event;
}

// ----------------------------------------------------------------------------
// Change notifications so the Calendar tab refreshes after the editor/detail screens mutate data.
// ----------------------------------------------------------------------------

const listeners = new Set<() => void>();

export function onCalendarChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyCalendarChanged(): void {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // A failing subscriber must not block the others.
    }
  });
}
