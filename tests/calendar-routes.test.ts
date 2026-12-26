import { afterEach, describe, expect, it } from 'vitest';
import { createCalendarRoutes, type CalendarNotifier } from '../src/calendar-routes.js';
import { RouteError, type DomainRoutes, type RouteContext } from '../src/route-context.js';

const ALICE = 'alice@quantmail.in';
const BOB = 'bob@quantmail.in';
const CAROL = 'carol@quantmail.in';
const NOW = new Date('2027-03-01T08:00:00.000Z');
const routers: DomainRoutes[] = [];

afterEach(() => {
  while (routers.length > 0) routers.pop()?.close();
});

interface Sent {
  status: number;
  json?: unknown;
  raw?: string;
  headers: Record<string, string>;
}

interface Notice {
  ownerId: string;
  kind: string;
  ics: string;
  recipients: string[];
}

function setup() {
  const notices: Notice[] = [];
  const notifier: CalendarNotifier = (ownerId, kind, _event, ics, recipients) => {
    notices.push({ ownerId, kind, ics, recipients });
  };
  const router = createCalendarRoutes({ dbPath: ':memory:', now: () => NOW, notifier });
  routers.push(router);

  async function call(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    ownerId = ALICE,
  ): Promise<Sent & { handled: boolean }> {
    const url = new URL(path, 'http://localhost');
    let sent: Sent = { status: 0, headers: {} };
    const ctx = {
      method,
      pathname: url.pathname,
      query: url.searchParams,
      ownerId,
      req: {} as RouteContext['req'],
      res: {} as RouteContext['res'],
      readJson: async () => body ?? {},
      sendJson: (status: number, payload: unknown, extraHeaders?: Record<string, string>) => {
        sent = { status, json: payload, headers: extraHeaders ?? {} };
      },
      sendRaw: (status: number, raw: Buffer | string, headers: Record<string, string>) => {
        sent = { status, raw: raw.toString(), headers };
      },
    } satisfies RouteContext;
    try {
      const handled = await router.handle(ctx);
      return { ...sent, handled };
    } catch (error) {
      // Mirrors server.ts: RouteError → { error: { code, message } }.
      if (!(error instanceof RouteError)) throw error;
      return { status: error.status, json: { error: { code: error.code, message: error.message } }, headers: {}, handled: true };
    }
  }
  return { call, notices };
}

const errorCode = (res: Sent): string | undefined => (res.json as { error?: { code: string } }).error?.code;

describe('calendar routes', () => {
  it('returns false for unknown paths and 405 for wrong methods', async () => {
    const { call } = setup();
    expect((await call('GET', '/v1/mail/threads')).handled).toBe(false);
    expect((await call('GET', '/v1/calendar/nope')).handled).toBe(false);
    const res = await call('PUT', '/v1/calendar/calendars');
    expect(res.status).toBe(405);
    expect(errorCode(res)).toBe('METHOD_NOT_ALLOWED');
  });

  it('manages calendars and protects the default', async () => {
    const { call } = setup();
    const listed = await call('GET', '/v1/calendar/calendars');
    const calendars = (listed.json as { calendars: { id: string; isDefault: boolean }[] }).calendars;
    expect(calendars).toHaveLength(1);
    const defaultId = calendars[0]?.id ?? '';

    const created = await call('POST', '/v1/calendar/calendars', { name: 'Work', color: 'teal' });
    expect(created.status).toBe(201);
    const work = (created.json as { calendar: { id: string } }).calendar;

    const patched = await call('PATCH', `/v1/calendar/calendars/${work.id}`, { visible: false });
    expect((patched.json as { calendar: { visible: boolean } }).calendar.visible).toBe(false);

    const shared = await call('PUT', `/v1/calendar/calendars/${work.id}/shares`, { shares: [{ email: BOB, permission: 'edit' }] });
    expect((shared.json as { calendar: { shares: unknown[] } }).calendar.shares).toEqual([{ email: BOB, permission: 'edit' }]);

    const del = await call('DELETE', `/v1/calendar/calendars/${defaultId}`);
    expect(del.status).toBe(409);
    expect(errorCode(del)).toBe('DEFAULT_CALENDAR');
    expect((await call('DELETE', `/v1/calendar/calendars/${work.id}`)).status).toBe(204);
    expect((await call('GET', `/v1/calendar/calendars/${work.id}`)).status).toBe(404);
  });

  it('creates, lists, searches, updates and deletes events with notifications', async () => {
    const { call, notices } = setup();
    const created = await call('POST', '/v1/calendar/events', {
      title: 'Budget review',
      start: '2027-03-02T10:00:00Z',
      end: '2027-03-02T11:00:00Z',
      attendees: [{ email: BOB }, { email: ALICE }],
    });
    expect(created.status).toBe(201);
    const event = (created.json as { event: { id: string } }).event;
    expect(notices.at(-1)).toMatchObject({ ownerId: ALICE, kind: 'request', recipients: [BOB] });
    expect(notices.at(-1)?.ics).toContain('METHOD:REQUEST');

    const found = await call('GET', '/v1/calendar/events?start=2027-03-01T00:00:00Z&end=2027-03-08T00:00:00Z&q=budget');
    expect((found.json as { events: unknown[] }).events).toHaveLength(1);
    const none = await call('GET', '/v1/calendar/events?start=2027-03-01T00:00:00Z&end=2027-03-08T00:00:00Z&q=zzz');
    expect((none.json as { events: unknown[] }).events).toHaveLength(0);
    expect(errorCode(await call('GET', '/v1/calendar/events?start=2027-01-01T00:00:00Z&end=2028-06-01T00:00:00Z'))).toBe(
      'RANGE_TOO_LARGE',
    );

    const patched = await call('PATCH', `/v1/calendar/events/${event.id}`, { attendees: [{ email: CAROL }] });
    expect(patched.status).toBe(200);
    expect(notices.slice(-2).map((n) => [n.kind, n.recipients])).toEqual([
      ['update', [CAROL]],
      ['cancel', [BOB]],
    ]);

    // Another owner cannot see or touch it.
    expect((await call('GET', `/v1/calendar/events/${event.id}`, undefined, BOB)).status).toBe(404);

    const del = await call('DELETE', `/v1/calendar/events/${event.id}`);
    expect(del.status).toBe(204);
    expect(notices.at(-1)).toMatchObject({ kind: 'cancel', recipients: [CAROL] });
    expect(notices.at(-1)?.ics).toContain('METHOD:CANCEL');
    expect(notices.at(-1)?.ics).toContain('STATUS:CANCELLED');
  });

  it('handles occurrence ids, scopes and RSVP', async () => {
    const { call, notices } = setup();
    const created = await call('POST', '/v1/calendar/events', {
      title: 'Weekly',
      start: '2027-03-01T15:00:00Z',
      end: '2027-03-01T16:00:00Z',
      attendees: [BOB],
      recurrence: { freq: 'WEEKLY', interval: 1, count: 4 },
    });
    const id = (created.json as { event: { id: string } }).event.id;
    const occId = encodeURIComponent(`${id}:2027-03-08T15:00:00.000Z`);

    const one = await call('GET', `/v1/calendar/events/${occId}`);
    expect((one.json as { event: { occurrenceStart: string } }).event.occurrenceStart).toBe('2027-03-08T15:00:00.000Z');

    const patched = await call('PATCH', `/v1/calendar/events/${occId}?scope=this`, { location: 'Room 4' });
    expect((patched.json as { event: { location: string; isException: boolean } }).event).toMatchObject({
      location: 'Room 4',
      isException: true,
    });
    expect(notices.at(-1)?.ics).toContain('RECURRENCE-ID:20270308T150000Z');

    expect(errorCode(await call('PATCH', `/v1/calendar/events/${occId}?scope=some`, {}))).toBe('INVALID_INPUT');

    const third = encodeURIComponent(`${id}:2027-03-15T15:00:00.000Z`);
    expect((await call('DELETE', `/v1/calendar/events/${third}?scope=this`)).status).toBe(204);
    expect(notices.at(-1)).toMatchObject({ kind: 'cancel', recipients: [BOB] });

    const rsvp = await call('POST', `/v1/calendar/events/${id}/respond`, { response: 'declined' });
    expect((rsvp.json as { event: { myResponse: string } }).event.myResponse).toBe('declined');

    const listed = await call('GET', '/v1/calendar/events?start=2027-03-01T00:00:00Z&end=2027-04-01T00:00:00Z');
    const starts = (listed.json as { events: { occurrenceStart: string }[] }).events.map((e) => e.occurrenceStart);
    expect(starts).toEqual(['2027-03-01T15:00:00.000Z', '2027-03-08T15:00:00.000Z', '2027-03-22T15:00:00.000Z']);

    const following = encodeURIComponent(`${id}:2027-03-22T15:00:00.000Z`);
    expect((await call('PATCH', `/v1/calendar/events/${following}?scope=following`, { title: 'Weekly v2' })).status).toBe(200);
    expect(notices.slice(-2).map((n) => n.kind)).toEqual(['update', 'request']);
  });

  it('serves ICS, export, import, availability and reminders', async () => {
    const { call } = setup();
    const created = await call('POST', '/v1/calendar/events', {
      title: 'Demo',
      start: '2027-03-01T09:00:00Z',
      end: '2027-03-01T10:00:00Z',
    });
    const id = (created.json as { event: { id: string } }).event.id;

    const one = await call('GET', `/v1/calendar/events/${id}/ics`);
    expect(one.headers['content-type']).toBe('text/calendar; charset=utf-8');
    expect(one.raw).toContain('SUMMARY:Demo');
    expect(one.raw).toContain('DTSTART:20270301T090000Z');

    const exported = await call('GET', '/v1/calendar/export.ics');
    expect(exported.raw).toContain('METHOD:PUBLISH');
    expect(exported.raw).toContain('X-WR-CALNAME:QuantMail Calendar');

    const imported = await call('POST', '/v1/calendar/import', { ics: exported.raw ?? '' }, BOB);
    expect(imported.json).toEqual({ imported: 1, skipped: 0 });
    expect(errorCode(await call('POST', '/v1/calendar/import', { ics: '' }))).toBe('INVALID_INPUT');

    const avail = await call('GET', '/v1/calendar/availability?start=2027-03-01T00:00:00Z&end=2027-03-02T00:00:00Z&durationMinutes=60');
    const slots = avail.json as { busy: { start: string }[]; free: { start: string }[] };
    expect(slots.busy).toEqual([{ start: '2027-03-01T09:00:00.000Z', end: '2027-03-01T10:00:00.000Z' }]);
    expect(slots.free).toHaveLength(7);

    const reminders = await call('GET', '/v1/calendar/reminders?within=60');
    expect((reminders.json as { reminders: { title: string }[] }).reminders.map((r) => r.title)).toEqual(['Demo']);
  });
});
