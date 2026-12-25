import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReviewedMeeting, draftIdOf, meetingWindow, normalizeMeetingAttendees, restoreArchived, savedMeeting, sourceDestination } from './workspace';

afterEach(() => vi.unstubAllGlobals());

describe('Quanty source destinations', () => {
  it('uses the cited ids, never a file title or its origin thread as an id', () => {
    const title = 'Notes';
    expect(sourceDestination({ kind: 'file', id: 'file-id', threadId: 'origin', title })).toEqual({
      module: 'files', target: { kind: 'file', id: 'file-id', name: title },
    });
    expect(sourceDestination({ kind: 'person', id: 'contact', title })).toEqual({
      module: 'people', target: { kind: 'person', id: 'contact', name: title },
    });
    expect(sourceDestination({ kind: 'thread', id: 'thread', title })).toEqual({
      module: 'mail', target: { kind: 'mail', threadId: 'thread' },
    });
  });

  it('requires both calendar id and real event time', () => {
    const event = { kind: 'event' as const, id: 'id', calendarId: 'cal', start: '2027-03-01T12:00:00Z', title: 'Review' };
    expect(sourceDestination(event)).toEqual({ module: 'calendar', target: event });
    expect(sourceDestination({ ...event, start: 'invalid' })).toBeNull();
    expect(sourceDestination({ ...event, start: undefined })).toBeNull();
    expect(sourceDestination({ ...event, calendarId: '' })).toBeNull();
  });
});

describe('Quanty meeting review', () => {
  it('converts the reviewed wall clock and explicit duration, including crossing midnight', () => {
    expect(meetingWindow('2027-01-02', '00:15', '45', 'Asia/Kolkata')).toEqual({
      start: '2027-01-01T18:45:00.000Z', end: '2027-01-01T19:30:00.000Z', timeZone: 'Asia/Kolkata',
    });
  });

  it('never invents a date, clock, duration or zone and rejects gaps and rollover dates', () => {
    expect(meetingWindow('', '09:00', '60', 'UTC')).toBeNull();
    expect(meetingWindow('2027-03-14', '', '60', 'UTC')).toBeNull();
    expect(meetingWindow('2027-03-14', '24:00', '60', 'UTC')).toBeNull();
    expect(meetingWindow('2027-02-29', '09:00', '60', 'UTC')).toBeNull();
    expect(meetingWindow('2027-03-14', '02:30', '60', 'America/New_York')).toBeNull();
    expect(meetingWindow('2027-03-14', '09:00', '60', 'Unknown/Zone')).toBeNull();
    for (const duration of ['', '0', '-1', '1.5', '1441']) {
      expect(meetingWindow('2027-03-14', '09:00', duration, 'UTC')).toBeNull();
    }
  });

  it('requires a real MCP record id and keeps the returned event routing fields', () => {
    const reviewed = { title: 'Review', ...meetingWindow('2027-01-02', '10:00', '45', 'UTC')! };
    const event = { id: 'saved', calendarId: 'cal', start: '2027-01-02T10:00:00Z' };
    expect(savedMeeting(event, reviewed)).toEqual({ ...reviewed, ...event });
    expect(savedMeeting({ id: ' ' }, reviewed)).toBeNull();
    expect(savedMeeting({ result: { event } }, reviewed)).toBeNull();
    expect(draftIdOf({ result: { draft: { id: 'wrong-level' } } })).toBeUndefined();
    expect(draftIdOf({ draftId: 'draft' })).toBe('draft');
    expect(draftIdOf({ id: 'alternate' })).toBe('alternate');
    expect(draftIdOf({ draftId: '  ' })).toBeUndefined();
  });

  it('writes only organizer fields when no valid attendees are selected', async () => {
    const fields = { title: 'Planning', ...meetingWindow('2027-01-02', '10:00', '45', 'UTC')! };
    const event = { ...fields, calendarId: 'cal', id: 'saved' };
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ result: { structuredContent: { event } } }));
    vi.stubGlobal('fetch', fetch);
    await expect(createReviewedMeeting({ ...fields, attendees: [{ email: 'invalid-email' }] })).resolves.toEqual(event);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('/mcp');
    expect(JSON.parse(String(init.body)).params).toEqual({
      name: 'calendar_create_event', arguments: { ...fields, description: 'Added from Quanty' },
    });
  });

  it('sends validated attendees with invitationDraft=true and preserves both server draft and partial draft errors', async () => {
    const fields = { title: 'Planning', ...meetingWindow('2027-01-02', '10:00', '45', 'UTC')! };
    const event = { ...fields, calendarId: 'cal', id: 'saved' };
    const fetchOk = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
      result: { structuredContent: { event, invitationDraft: { draftId: 'drf_inv_1' } } },
    }));
    vi.stubGlobal('fetch', fetchOk);
    const attendees = [
      { email: 'priya@acme.example', name: 'Priya Rao' },
      { email: 'PRIYA@ACME.EXAMPLE', name: 'Dup' },
      { email: 'bad' },
    ];
    expect(normalizeMeetingAttendees(attendees)).toEqual([{ email: 'priya@acme.example', name: 'Priya Rao' }]);
    await expect(createReviewedMeeting({ ...fields, attendees, accountId: 'acc_1' })).resolves.toEqual({
      ...event, invitationDraftId: 'drf_inv_1',
    });
    expect(JSON.parse(String(fetchOk.mock.calls[0][1].body)).params).toEqual({
      name: 'calendar_create_event',
      arguments: {
        ...fields,
        description: 'Added from Quanty',
        attendees: [{ email: 'priya@acme.example', name: 'Priya Rao' }],
        invitationDraft: true,
        accountId: 'acc_1',
      },
    });

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      result: { structuredContent: { event, invitationDraftError: { code: 'DRAFT_FAILED', message: 'Draft store full' } } },
    })));
    await expect(createReviewedMeeting({ ...fields, attendees })).resolves.toEqual({
      ...event, invitationDraftError: 'Draft store full',
    });
  });

  it('does not accept an empty or nested event as a confirmed write', async () => {
    const reviewed = { title: 'Planning', ...meetingWindow('2027-01-02', '10:00', '45', 'UTC')! };
    for (const structuredContent of [{ event: {} }, { result: { event: { id: 'wrong' } } }, undefined]) {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ result: { structuredContent } })));
      await expect(createReviewedMeeting(reviewed)).resolves.toBeNull();
    }
  });
});

describe('cleanup undo', () => {
  it('only moves archived ids to INBOX and leaves failed ids for a retry', async () => {
    const fetch = vi.fn(async (url: string, _init: RequestInit) => Response.json({}, { status: url.includes('/two/') ? 409 : 200 }));
    vi.stubGlobal('fetch', fetch);
    await expect(restoreArchived(['one', 'two'], new AbortController().signal)).resolves.toEqual(['two']);
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/v1/mail/threads/one/move', '/v1/mail/threads/two/move']);
    for (const [, init] of fetch.mock.calls) {
      expect(init.method).toBe('POST');
      expect(JSON.parse(String(init.body)).folder).toBe('INBOX');
    }
  });

  it('stops issuing moves on a scope change', async () => {
    const scope = new AbortController();
    const fetch = vi.fn(async () => { scope.abort(); return Response.json({}); });
    vi.stubGlobal('fetch', fetch);
    await expect(restoreArchived(['one', 'two'], scope.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
