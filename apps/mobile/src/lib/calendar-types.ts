/** Data contracts shared by the native API and platform-independent presentation rules. */
export type CalendarColor = 'blue' | 'green' | 'orange' | 'red' | 'purple' | 'teal' | 'pink' | 'yellow' | 'gray';
export type Rsvp = 'none' | 'accepted' | 'tentative' | 'declined';
export type ShowAs = 'free' | 'tentative' | 'busy' | 'oof' | 'workingElsewhere';
export type Weekday = 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA' | 'SU';

export interface Calendar {
  id: string;
  name: string;
  color: CalendarColor;
  isDefault: boolean;
  visible: boolean;
  shares?: { email: string; permission: 'view' | 'edit' }[];
}

export interface Attendee {
  email: string;
  name?: string;
  type: 'required' | 'optional';
  response: Rsvp;
}

export interface Recurrence {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  interval: number;
  byDay?: Weekday[];
  byMonthDay?: number;
  count?: number;
  until?: string;
}

export interface CalendarEvent {
  id: string;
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
  sensitivity: 'normal' | 'private';
  status: 'confirmed' | 'cancelled';
  myResponse: Rsvp;
}

export interface EventOccurrence extends CalendarEvent {
  occurrenceId: string;
  seriesId?: string;
  occurrenceStart: string;
  occurrenceEnd: string;
  isException: boolean;
  color: CalendarColor;
}

export type CalendarViewPref = 'day' | 'workweek' | 'week' | 'month';

export interface CalendarPrefs {
  weekStart: number;
  workDays: number[];
  workStart: string;
  workEnd: string;
  defaultView: CalendarViewPref;
  timeZone?: string;
}
