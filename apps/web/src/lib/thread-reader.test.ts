import { describe, expect, it } from 'vitest';
import { ApiError } from '@/lib/api';
import {
  EMPTY_EXPANSION,
  attachmentKey,
  buildCalendarInput,
  calendarDraftFromDetected,
  collapseOlder,
  expandAll,
  formatAddress,
  messageActionRoutes,
  messageSnippet,
  parseDetectedStart,
  persistCalendarEvent,
  pickActionMessage,
  reconcileExpansion,
  recipientLine,
  settleAdd,
  toggleMessage,
} from '@/lib/thread-reader';

const msgs = (...spec: Array<[string, boolean?]>) => spec.map(([id, unread]) => ({ id, unread: Boolean(unread) }));

describe('per-message expansion', () => {
  it('opens the latest and unread messages, collapses the rest', () => {
    const state = reconcileExpansion(EMPTY_EXPANSION, 't1', msgs(['a'], ['b', true], ['c']));
    expect([...state.expanded].sort()).toEqual(['b', 'c']);
  });

  it('keeps the readers own toggles when the same thread refreshes', () => {
    let state = reconcileExpansion(EMPTY_EXPANSION, 't1', msgs(['a'], ['b']));
    state = toggleMessage(state, 'a'); // open a
    state = toggleMessage(state, 'b'); // close the latest
    const refreshed = reconcileExpansion(state, 't1', msgs(['a'], ['b']));
    expect(refreshed).toBe(state);
    expect([...refreshed.expanded]).toEqual(['a']);
  });

  it('opens a newly arrived latest message without touching earlier choices', () => {
    let state = reconcileExpansion(EMPTY_EXPANSION, 't1', msgs(['a'], ['b']));
    state = toggleMessage(state, 'b'); // reader closed b
    const next = reconcileExpansion(state, 't1', msgs(['a'], ['b'], ['c']));
    expect([...next.expanded].sort()).toEqual(['c']);
  });

  it('starts over when the thread changes', () => {
    let state = reconcileExpansion(EMPTY_EXPANSION, 't1', msgs(['a'], ['b']));
    state = expandAll(state, msgs(['a'], ['b']));
    const other = reconcileExpansion(state, 't2', msgs(['x'], ['y']));
    expect(other.threadId).toBe('t2');
    expect([...other.expanded]).toEqual(['y']);
  });

  it('expand all and collapse older', () => {
    const list = msgs(['a'], ['b'], ['c']);
    const state = reconcileExpansion(EMPTY_EXPANSION, 't1', list);
    expect(expandAll(state, list).expanded.size).toBe(3);
    expect([...collapseOlder(expandAll(state, list), list).expanded]).toEqual(['c']);
  });

  it('handles an empty thread', () => {
    const state = reconcileExpansion(EMPTY_EXPANSION, 't1', []);
    expect(state.expanded.size).toBe(0);
  });
});

describe('message text helpers', () => {
  it('builds a one-line snippet from the body, else stripped html', () => {
    expect(messageSnippet({ body: '  Hello\n\n  world  ' })).toBe('Hello world');
    expect(messageSnippet({ body: '', htmlBody: '<style>p{}</style><p>Hi &amp; <b>bye</b></p><script>x()</script>' })).toBe('Hi & bye');
    expect(messageSnippet({ body: 'x'.repeat(300) }, 20)).toHaveLength(20);
    expect(messageSnippet({})).toBe('');
  });

  it('never returns markup that was entity-encoded into tags as executable html', () => {
    // The snippet is rendered as React text, so literal angle brackets are harmless; just confirm no tag stripping surprises.
    expect(messageSnippet({ htmlBody: '&lt;b&gt;x' })).toBe('<b>x');
  });

  it('formats addresses and recipient lines', () => {
    expect(formatAddress({ name: 'Ann', address: 'ann@x.test' })).toBe('Ann <ann@x.test>');
    expect(formatAddress({ name: 'ann@x.test', address: 'ann@x.test' })).toBe('ann@x.test');
    expect(recipientLine([{ name: 'Ann', address: 'a@x.test' }, { address: 'b@x.test' }, { address: 'c@x.test' }])).toBe('Ann, b@x.test +1');
    expect(recipientLine(undefined)).toBe('');
  });

  it('keys attachments by message so equal attachment ids do not collide', () => {
    expect(attachmentKey('m1', 'a1', 0)).not.toBe(attachmentKey('m2', 'a1', 0));
    expect(attachmentKey('m1', '', 2)).toBe('m1:#2');
  });
});

describe('per-message actions', () => {
  it('picks the requested message, else the latest', () => {
    const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(pickActionMessage(list, 'a')?.id).toBe('a');
    expect(pickActionMessage(list, 'zzz')?.id).toBe('c');
    expect(pickActionMessage(list, undefined)?.id).toBe('c');
    expect(pickActionMessage([], 'a')).toBeUndefined();
  });

  it('only offers older-message actions when the host takes a message id', () => {
    const none = { hasMessageAction: false, hasReplyAll: true, hasForward: true };
    expect(messageActionRoutes(false, none)).toEqual({ reply: null, replyAll: null, forward: null });
    expect(messageActionRoutes(true, none)).toEqual({ reply: 'inline', replyAll: 'latest', forward: 'latest' });
    const full = { hasMessageAction: true, hasReplyAll: true, hasForward: true };
    expect(messageActionRoutes(false, full)).toEqual({ reply: 'message', replyAll: 'message', forward: 'message' });
    expect(messageActionRoutes(true, { hasMessageAction: false, hasReplyAll: false, hasForward: false })).toEqual({
      reply: 'inline', replyAll: null, forward: null,
    });
  });
});

describe('parseDetectedStart', () => {
  it('treats a bare date as an all-day date with no zone shift', () => {
    expect(parseDetectedStart('2026-12-23', 'America/Los_Angeles')).toEqual({ kind: 'date', date: '2026-12-23' });
    expect(parseDetectedStart('2026-12-23', 'Pacific/Auckland')).toEqual({ kind: 'date', date: '2026-12-23' });
  });

  it('keeps wall-clock time without an offset', () => {
    expect(parseDetectedStart('2026-12-23T15:00:00', 'Asia/Kolkata')).toEqual({ kind: 'datetime', date: '2026-12-23', time: '15:00' });
    expect(parseDetectedStart('2026-12-23 15:30', 'UTC')).toEqual({ kind: 'datetime', date: '2026-12-23', time: '15:30' });
  });

  it('converts an offset or Z time into the viewers zone', () => {
    expect(parseDetectedStart('2026-12-23T15:00:00Z', 'Asia/Kolkata')).toEqual({ kind: 'datetime', date: '2026-12-23', time: '20:30' });
    expect(parseDetectedStart('2026-12-23T23:30:00-05:00', 'UTC')).toEqual({ kind: 'datetime', date: '2026-12-24', time: '04:30' });
    expect(parseDetectedStart('2026-12-23T23:30:00-0500', 'UTC')).toEqual({ kind: 'datetime', date: '2026-12-24', time: '04:30' });
  });

  it('rejects missing and impossible values instead of guessing', () => {
    for (const bad of [undefined, '', 'tomorrow', '2026-02-30', '2026-13-01', '2026-12-23T25:00:00', '2026-12-23T10:61', '12/23/2026']) {
      expect(parseDetectedStart(bad, 'UTC')).toEqual({ kind: 'none' });
    }
  });
});

describe('calendar draft and API input', () => {
  const detected = { title: '  Design review  ', dateHint: 'Tue 23 Dec at 3 PM', startDate: '2026-12-23T15:00:00' };

  it('prefills a timed draft with a one hour default', () => {
    expect(calendarDraftFromDetected(detected, 'UTC')).toEqual({
      title: 'Design review', date: '2026-12-23', time: '15:00', allDay: false, durationMinutes: 60,
    });
  });

  it('leaves the date empty when the thread gave none, so the reader must choose', () => {
    const draft = calendarDraftFromDetected({ title: 'Call', dateHint: 'sometime next week' }, 'UTC');
    expect(draft.date).toBe('');
    const built = buildCalendarInput(draft, 'UTC');
    expect(built).toEqual({ ok: false, error: 'Choose a date for the event.' });
  });

  it('builds a UTC midnight, exclusive-end body for all-day events', () => {
    const draft = calendarDraftFromDetected({ title: 'Deadline', dateHint: '', startDate: '2026-12-31' }, 'America/Los_Angeles');
    expect(draft.allDay).toBe(true);
    const built = buildCalendarInput(draft, 'America/Los_Angeles', 'Added from email');
    expect(built).toEqual({
      ok: true,
      input: {
        title: 'Deadline', timeZone: 'America/Los_Angeles', isAllDay: true,
        start: '2026-12-31T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z', description: 'Added from email',
      },
    });
  });

  it('converts local wall time to UTC for the chosen zone and adds the duration', () => {
    const built = buildCalendarInput(
      { title: 'Sync', date: '2026-12-23', time: '15:00', allDay: false, durationMinutes: 90 },
      'Asia/Kolkata',
    );
    expect(built.ok && built.input.start).toBe('2026-12-23T09:30:00.000Z');
    expect(built.ok && built.input.end).toBe('2026-12-23T11:00:00.000Z');
    expect(built.ok && built.input.isAllDay).toBe(false);
  });

  it('handles the spring-forward gap the same way the Calendar editor does', () => {
    const built = buildCalendarInput(
      { title: 'Gap', date: '2027-03-14', time: '02:30', allDay: false, durationMinutes: 30 },
      'America/New_York',
    );
    expect(built.ok && built.input.start).toBe('2027-03-14T07:30:00.000Z');
  });

  it('rejects empty titles, bad times, bad durations and impossible dates', () => {
    const base = { title: 'x', date: '2026-12-23', time: '10:00', allDay: false, durationMinutes: 30 };
    expect(buildCalendarInput({ ...base, title: '   ' }, 'UTC').ok).toBe(false);
    expect(buildCalendarInput({ ...base, title: 'x'.repeat(256) }, 'UTC').ok).toBe(false);
    expect(buildCalendarInput({ ...base, time: '25:00' }, 'UTC').ok).toBe(false);
    expect(buildCalendarInput({ ...base, time: '' }, 'UTC').ok).toBe(false);
    expect(buildCalendarInput({ ...base, durationMinutes: 0 }, 'UTC').ok).toBe(false);
    expect(buildCalendarInput({ ...base, durationMinutes: 1.5 }, 'UTC').ok).toBe(false);
    expect(buildCalendarInput({ ...base, date: '2026-02-30' }, 'UTC').ok).toBe(false);
  });
});

describe('Added only after persistence', () => {
  const input = { title: 'x', start: '2026-12-23T10:00:00.000Z', end: '2026-12-23T11:00:00.000Z' };

  it('settleAdd reports added only for a resolved true', async () => {
    expect(await settleAdd(async () => true)).toBe('added');
    expect(await settleAdd(async () => false)).toBe('idle');
    expect(await settleAdd(async () => { throw new Error('boom'); })).toBe('idle');
    expect(await settleAdd(async () => undefined as unknown as boolean)).toBe('idle');
  });

  it('persistCalendarEvent succeeds only when the server returns a stored event with an id', async () => {
    expect(await persistCalendarEvent(input, async () => ({ id: 'ev1' }))).toEqual({ ok: true, id: 'ev1' });
    for (const reply of [null, undefined, {}, { id: '' }, { id: '  ' }, { id: 42 }]) {
      const result = await persistCalendarEvent(input, async () => reply as { id?: unknown });
      expect(result.ok).toBe(false);
    }
  });

  it('persistCalendarEvent turns API failures into a message and never throws', async () => {
    const down = await persistCalendarEvent(input, async () => { throw new ApiError('nope', 0); });
    expect(down).toEqual({ ok: false, error: 'Can\u2019t reach QuantMail. Check your connection.' });
    const server = await persistCalendarEvent(input, async () => { throw new ApiError('x', 503); });
    expect(server.ok).toBe(false);
    const plain = await persistCalendarEvent(input, async () => { throw new Error('limit'); });
    expect(plain).toEqual({ ok: false, error: 'limit' });
  });

  it('sends exactly the built input to the create call', async () => {
    let seen: unknown;
    await persistCalendarEvent(input, async (value) => { seen = value; return { id: 'e' }; });
    expect(seen).toBe(input);
  });
});
