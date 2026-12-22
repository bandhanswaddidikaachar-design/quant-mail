import { describe, expect, it, vi } from 'vitest';
import {
  createQuantyWorkspaceTools,
  QuantyWorkspaceError,
  type QuantyOccurrence,
  type QuantyThreadFilters,
  type QuantyThreadState,
  type QuantyWorkspaceAdapter,
} from '../src/quanty-workspace.js';

const NOW = '2026-03-08T14:00:00.000Z';

function thread(threadId: string, changes: Partial<QuantyThreadState> = {}): QuantyThreadState {
  return {
    ownerId: 'owner', threadId, accountIds: ['work'], folder: 'INBOX', unread: false, flagged: false,
    pinned: false, category: 'PROMOTIONS', lastMessageAt: NOW, subject: `Subject ${threadId}`,
    primarySender: 'shop@example.com', ...changes,
  };
}

function fixture(rows: QuantyThreadState[] = [], events: QuantyOccurrence[] = []) {
  let clock = Date.parse(NOW);
  const calls: Array<[string, string, QuantyThreadFilters]> = [];
  const match = (ownerId: string, f: QuantyThreadFilters) => rows.filter((t) =>
    t.ownerId === ownerId && (!f.accountId || t.accountIds.includes(f.accountId)) &&
    (!f.folder || t.folder === f.folder) && (!f.category || t.category === f.category) &&
    (f.unread === undefined || f.unread === t.unread) && (!f.flaggedOnly || t.flagged) &&
    (f.flagged === undefined || f.flagged === t.flagged) && (f.pinned === undefined || f.pinned === t.pinned) &&
    (!f.since || Date.parse(t.lastMessageAt) >= Date.parse(f.since)) &&
    (!f.before || Date.parse(t.lastMessageAt) < Date.parse(f.before)),
  );
  const adapter: QuantyWorkspaceAdapter = {
    listThreads(ownerId, filters) {
      calls.push(['list', ownerId, filters]);
      return match(ownerId, filters).sort((a, b) => Date.parse(b.lastMessageAt) - Date.parse(a.lastMessageAt))
        .slice(0, filters.limit);
    },
    countThreads(ownerId, filters) {
      calls.push(['count', ownerId, filters]);
      return match(ownerId, filters).length;
    },
    listEvents: vi.fn(() => events),
    getThreadState: (ownerId, id) => rows.find((t) => t.ownerId === ownerId && t.threadId === id) ?? null,
    archiveThread: vi.fn((ownerId, id) => {
      const t = rows.find((row) => row.ownerId === ownerId && row.threadId === id);
      if (!t) return false;
      t.folder = 'ARCHIVE';
      return true;
    }),
    ownsAccount: (ownerId, id) => ownerId === 'owner' && id === 'work',
    searchFiles: () => [],
    searchContacts: () => [],
    getCalendarTimeZone: () => null,
  };
  const tools = createQuantyWorkspaceTools(adapter, { now: () => new Date(clock) });
  return { adapter, tools, calls, advance: (ms: number) => { clock += ms; } };
}

describe('Quanty local day and brief', () => {
  it.each([
    ['Europe/London', '2026-03-29T12:00Z', '2026-03-29T00:00Z', '2026-03-29T23:00Z'],
    ['Europe/London', '2026-10-25T12:00Z', '2026-10-24T23:00Z', '2026-10-26T00:00Z'],
    ['America/New_York', '2026-03-08T12:00Z', '2026-03-08T05:00Z', '2026-03-09T04:00Z'],
    ['America/New_York', '2026-11-01T12:00Z', '2026-11-01T04:00Z', '2026-11-02T05:00Z'],
    ['Asia/Kolkata', '2026-12-30T19:00Z', '2026-12-30T18:30Z', '2026-12-31T18:30Z'],
    ['UTC', '2026-12-31T23:59Z', '2026-12-31T00:00Z', '2027-01-01T00:00Z'],
  ])('uses consecutive midnights in %s at %s', (zone, at, start, end) => {
    expect(fixture().tools.localDayBounds(new Date(at), zone)).toEqual({
      start: new Date(start).toISOString(), end: new Date(end).toISOString(),
    });
  });

  it('prefers a valid saved zone, then a valid request zone, then UTC', () => {
    const { tools, adapter } = fixture();
    expect(tools.resolveTimeZone('Europe/London', 'Asia/Kolkata')).toBe('Asia/Kolkata');
    expect(tools.resolveTimeZone('Europe/London', 'Not/Real')).toBe('Europe/London');
    expect(tools.resolveTimeZone('Unknown/Zone', null)).toBe('UTC');
    expect(tools.resolveTimeZone('+05:30', '')).toBe('UTC');
    expect(tools.resolveTimeZone()).toBe('UTC');
    adapter.getCalendarTimeZone = () => { throw new Error('calendar offline'); };
    expect(tools.today('owner', { timeZone: 'Asia/Tokyo' }).brief.timeZone).toBe('Asia/Tokyo');
  });

  it('counts before sampling, scopes mail, and includes only the remaining local-day occurrences', () => {
    const rows = Array.from({ length: 6 }, (_, i) => thread(`unread-${i}`, { unread: true }));
    rows.push(
      thread('start', { unread: true, lastMessageAt: '2026-03-08T05:00:00.000Z' }),
      thread('older', { unread: true, flagged: true, lastMessageAt: '2026-03-08T04:59:59.999Z' }),
      thread('tomorrow', { unread: true, lastMessageAt: '2026-03-09T04:00:00.000Z' }),
      thread('other', { accountIds: ['other'], unread: true, flagged: true }),
      thread('archived', { folder: 'ARCHIVE', unread: true, flagged: true }),
      thread('foreign', { ownerId: 'other', unread: true, flagged: true }),
    );
    const events = Array.from({ length: 7 }, (_, i) => ({
      id: `event-${i}`, calendarId: 'cal', title: `Review ${i}`,
      start: `2026-03-08T${13 + i}:30:00Z`, end: `2026-03-08T${14 + i}:30:00Z`,
    }));
    events.push({ ...events[0]!, id: 'past', end: NOW }, {
      ...events[0]!, id: 'tomorrow', start: '2026-03-09T04:00:00Z', end: '2026-03-09T05:00:00Z',
    });
    const { tools, adapter, calls } = fixture(rows, events);
    adapter.getCalendarTimeZone = () => 'America/New_York';
    const result = tools.today('owner', { accountId: 'work', timeZone: 'UTC' });
    const range = { since: '2026-03-08T05:00:00.000Z', before: '2026-03-09T04:00:00.000Z' };
    const inbox = { accountId: 'work', folder: 'INBOX' };
    expect(calls).toEqual([
      ['count', 'owner', { ...inbox, unread: true, ...range }],
      ['list', 'owner', { ...inbox, unread: true, ...range, limit: 5 }],
      ['count', 'owner', { ...inbox, flaggedOnly: true }],
      ['list', 'owner', { ...inbox, flaggedOnly: true, limit: 5 }],
    ]);
    expect(adapter.listEvents).toHaveBeenCalledWith('owner', { start: NOW, end: range.before });
    expect(result.brief).toEqual({ timeZone: 'America/New_York', unread: 7, flagged: 1, meetings: 7 });
    expect(result.reply.match(/showing 5 of 7/g)).toHaveLength(2);
    expect(result.reply).toContain('Flagged inbox follow-ups (all dates): showing 1 of 1');
    expect(result.reply).not.toMatch(/unread-5|Review 5|tomorrow|foreign/);
    expect(result.sources).toHaveLength(6);
    expect(result.sources).toContainEqual({ kind: 'event', id: 'event-0', title: 'Review 0', calendarId: 'cal', start: events[0]!.start });
    expect(result.sources).toContainEqual({ kind: 'thread', id: 'older', title: 'Subject older', subtitle: 'shop@example.com' });
  });

  it('keeps real zeros separate from count, sample and calendar failures', () => {
    const { tools, adapter } = fixture();
    expect(tools.today('owner').brief).toEqual({ timeZone: 'UTC', unread: 0, flagged: 0, meetings: 0 });
    adapter.countThreads = (_, f) => { if (f.unread) throw new Error('detail'); return 0; };
    adapter.listEvents = () => { throw new Error('detail'); };
    const partial = tools.today('owner');
    expect(partial.brief).toEqual({ timeZone: 'UTC', unread: null, flagged: 0, meetings: null });
    expect(partial.reply).toContain('unavailable');
    expect(partial.reply).not.toContain('detail');
    expect(partial.sources).toEqual([]);
    adapter.countThreads = () => 2;
    adapter.listThreads = () => { throw new Error('detail'); };
    expect(tools.today('owner').brief.flagged).toBeNull();
  });
});

describe('Quanty cleanup approvals', () => {
  it('never forwards an empty owner as an unscoped inbox or search filter', () => {
    const { tools, calls, adapter } = fixture();
    adapter.searchContacts = vi.fn(() => []);
    adapter.searchFiles = vi.fn(() => []);
    expect(() => tools.today('')).toThrow(QuantyWorkspaceError);
    expect(() => tools.cleanupPreview(' ')).toThrow(QuantyWorkspaceError);
    expect(tools.threadInAccount('', 'thread', 'work')).toBe(false);
    expect(tools.findContacts(' ', 'person')).toEqual([]);
    expect(tools.findFiles('', 'invoice')).toEqual([]);
    expect(adapter.searchContacts).not.toHaveBeenCalled();
    expect(adapter.searchFiles).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('asks for the exact filters and double-checks every row, even from a loose adapter', () => {
    const rows = [thread('valid'), thread('newer', { lastMessageAt: '2026-03-08T14:30:00Z' }), thread('valid'),
      thread('foreign', { ownerId: 'other' }), thread('other', { accountIds: ['other'] }), thread('spam', { folder: 'SPAM' }),
      thread('unread', { unread: true }), thread('flagged', { flagged: true }), thread('pinned', { pinned: true }),
      thread('primary', { category: 'PRIMARY' }), thread('invalid', { lastMessageAt: '' }), thread('')];
    const { adapter, tools } = fixture(rows);
    adapter.listThreads = vi.fn(() => rows);
    const result = tools.cleanupPreview('owner', { accountId: 'work' });
    expect(adapter.listThreads).toHaveBeenCalledWith('owner', {
      folder: 'INBOX', category: 'PROMOTIONS', accountId: 'work', unread: false, flagged: false, pinned: false, limit: 25,
    });
    expect(result.candidates).toEqual([
      { threadId: 'newer', subject: 'Subject newer', sender: 'shop@example.com', lastMessageAt: '2026-03-08T14:30:00Z' },
      { threadId: 'valid', subject: 'Subject valid', sender: 'shop@example.com', lastMessageAt: NOW },
    ]);
    expect(adapter.archiveThread).not.toHaveBeenCalled();
    expect(() => tools.cleanupPreview('owner', { accountId: 'other' })).toThrow(QuantyWorkspaceError);
    expect(() => tools.today('owner', { accountId: 'other' })).toThrow(QuantyWorkspaceError);
    expect(adapter.listThreads).toHaveBeenCalledTimes(1);
  });

  it('limits a preview to the 25 newest and never authorizes an unshown thread', () => {
    const rows = Array.from({ length: 30 }, (_, i) => thread(String(i), { lastMessageAt: new Date(Date.parse(NOW) + i).toISOString() }));
    const { tools, adapter } = fixture(rows);
    adapter.listThreads = () => rows;
    const { approvalId, candidates } = tools.cleanupPreview('owner');
    expect(candidates).toHaveLength(25);
    expect(candidates[0]!.threadId).toBe('29');
    expect(candidates[24]!.threadId).toBe('5');
    expect(() => tools.cleanupArchive('owner', { approvalId, threadIds: ['29', '4'] })).toThrow(QuantyWorkspaceError);
    expect(adapter.archiveThread).not.toHaveBeenCalled();
  });

  it('rejects wrong owners, empty/duplicate/unknown selections and replay with no extra moves', () => {
    const rows = [thread('one'), thread('two')];
    const { tools, adapter } = fixture(rows);
    const { approvalId } = tools.cleanupPreview('owner');
    const select = (owner: string, threadIds: string[]) => tools.cleanupArchive(owner, { approvalId, threadIds });
    expect(() => select('other', ['one'])).toThrow(expect.objectContaining({ status: 404, code: 'INVALID_APPROVAL' }));
    for (const ids of [[], [''], [' '], ['one '], ['one', 'one'], ['one', 'unknown']]) {
      expect(() => select('owner', ids)).toThrow(expect.objectContaining({ status: 400, code: 'INVALID_SELECTION' }));
    }
    expect(adapter.archiveThread).not.toHaveBeenCalled();
    expect(select('owner', ['two'])).toEqual({ archived: ['two'], skipped: [] });
    expect(() => select('owner', ['one'])).toThrow(QuantyWorkspaceError);
    expect(rows.map((r) => r.folder)).toEqual(['INBOX', 'ARCHIVE']);
    expect(adapter.archiveThread).toHaveBeenCalledExactlyOnceWith('owner', 'two');
  });

  it('expires at ten minutes and bounds retained approvals per owner', () => {
    const { tools, advance, adapter } = fixture([thread('one')]);
    const preview = () => ({ approvalId: tools.cleanupPreview('owner').approvalId, threadIds: ['one'] });
    const first = preview();
    advance(600_000);
    expect(() => tools.cleanupArchive('owner', first)).toThrow(expect.objectContaining({ status: 410, code: 'APPROVAL_EXPIRED' }));
    const old = preview();
    for (let i = 0; i < 16; i++) preview();
    expect(() => tools.cleanupArchive('owner', old)).toThrow(QuantyWorkspaceError);
    expect(adapter.archiveThread).not.toHaveBeenCalled();
    const current = preview();
    advance(599_999);
    expect(tools.cleanupArchive('owner', current).archived).toEqual(['one']);
  });

  it('rechecks owner, identity, read state, flag, pin, folder, timestamp, category and account before moving', () => {
    const changes: Partial<QuantyThreadState>[] = [
      { ownerId: 'foreign' }, { threadId: 'swapped' }, { unread: true }, { flagged: true }, { pinned: true },
      { folder: 'TRASH' }, { lastMessageAt: '2026-03-08T14:00:01Z' }, { category: 'PRIMARY' }, { accountIds: ['other'] },
    ];
    const stale = changes.map((_, i) => `changed-${i}`);
    const threadIds = [...stale, 'gone', 'ok'];
    const rows = threadIds.map((id) => thread(id));
    const { tools, adapter } = fixture(rows);
    const { approvalId } = tools.cleanupPreview('owner', { accountId: 'work' });
    changes.forEach((patch, i) => Object.assign(rows[i]!, patch));
    adapter.getThreadState = (ownerId, id) => {
      expect(ownerId).toBe('owner');
      return id === 'gone' ? null : rows[threadIds.indexOf(id)]!;
    };
    expect(tools.cleanupArchive('owner', { approvalId, threadIds })).toEqual({ archived: ['ok'], skipped: [...stale, 'gone'] });
    expect(adapter.archiveThread).toHaveBeenCalledExactlyOnceWith('owner', 'ok');
  });

  it('skips a revoked account and consumes even a fully skipped preview', () => {
    const { tools, adapter } = fixture([thread('one')]);
    const { approvalId } = tools.cleanupPreview('owner', { accountId: 'work' });
    adapter.ownsAccount = () => false;
    const commit = () => tools.cleanupArchive('owner', { approvalId, threadIds: ['one'] });
    expect(commit()).toEqual({ archived: [], skipped: ['one'] });
    expect(commit).toThrow(QuantyWorkspaceError);
    expect(adapter.archiveThread).not.toHaveBeenCalled();
  });

  it('consumes before adapter callbacks and does not claim failed reads or writes were archived', () => {
    const { tools, adapter } = fixture([thread('one'), thread('two'), thread('three')]);
    const { approvalId } = tools.cleanupPreview('owner');
    const commit = () => tools.cleanupArchive('owner', { approvalId, threadIds: ['one', 'two', 'three'] });
    adapter.getThreadState = (_, id) => { if (id === 'one') throw new Error('read failed'); return thread(id); };
    const replay = vi.fn(commit);
    adapter.archiveThread = (_, id) => {
      if (id === 'two') return false;
      try { replay(); } catch (e) { if (e instanceof QuantyWorkspaceError) return true; }
      return false;
    };
    expect(commit()).toEqual({ archived: ['three'], skipped: ['one', 'two'] });
    expect(replay).toHaveBeenCalledOnce();
  });
});

describe('Quanty intent and lookup helpers', () => {
  it.each([
    ["What's on my plate today?", 'today'], ['aaj mera kya pending hai', 'today'], ['Show my agenda today', 'today'],
    ['What do I need to do today?', 'today'], ['Reply with the latest invoice', 'reply-file'],
    ['inbox clean karo', 'cleanup'], ['Clean up promotions', 'cleanup'], ['Archive read promotions', 'cleanup'],
    ['kal Rahul ke saath meeting schedule karo', 'meeting'], ['Set up a meeting with Ava', 'meeting'],
    ['is email ka reply banao aur invoice attach karo', 'reply-file'], ['Reply with the PDF', 'reply-file'],
    ['What is urgent?', null], ['Find emails from Rahul', null], ['Summarize the meeting notes', null],
    ['The weather is fine today', null], ['How does the archive work?', null], ['Please reply to my email', null],
  ])('classifies %s', (text, intent) => {
    expect(fixture().tools.detectIntent(text!)).toBe(intent);
  });

  it('bounds queries and search results and never turns a blank query into a broad search', () => {
    const { tools, adapter } = fixture();
    adapter.searchContacts = vi.fn(() => Array.from({ length: 9 }, (_, i) => ({ id: `${i}`, displayName: `Name ${i}` })));
    adapter.searchFiles = vi.fn(() => []);
    expect(tools.findContacts('owner', ' ')).toEqual([]);
    expect(tools.findFiles('owner', '')).toEqual([]);
    expect(tools.findContacts('owner', 'x'.repeat(200))).toHaveLength(6);
    expect(adapter.searchContacts).toHaveBeenCalledExactlyOnceWith('owner', 'x'.repeat(160), 6);
    tools.findFiles('owner', ' invoice ');
    expect(adapter.searchFiles).toHaveBeenCalledExactlyOnceWith('owner', 'invoice', 6);
  });
});
