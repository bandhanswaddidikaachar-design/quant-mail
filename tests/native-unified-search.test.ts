import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_UNIFIED,
  MAIL_SEARCH_FILTERS,
  NO_MAIL_FILTERS,
  UNIFIED_GROUPS,
  UNIFIED_GROUP_LIMIT,
  UNIFIED_MAX_QUERY,
  activeMailFilterCount,
  eventTarget,
  fileTarget,
  mailFilterParams,
  mailTarget,
  normalizeUnified,
  personTarget,
  sizeText,
  toggleMailFilter,
  unifiedDisplay,
  unifiedPanel,
  unifiedParams,
  unifiedQuery,
  unifiedSummary,
  visibleGroups,
  type UnifiedGroupKey,
  type UnifiedResults,
} from '../apps/mobile/src/lib/unified-search.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const unifiedComponent = read('../apps/mobile/src/components/UnifiedResults.tsx');

function sample(partial: Partial<UnifiedResults> = {}): UnifiedResults {
  return { query: 'x', mail: [], events: [], people: [], files: [], ...partial };
}

const mailOne = { threadId: 't1', subject: 'Invoice', primarySender: 'Ada', lastMessageAt: '2026-03-04T10:00:00Z' };
const mailTwo = { threadId: 't2', subject: 'Receipt', primarySender: 'Grace', lastMessageAt: '2026-03-05T10:00:00Z' };

describe('unified search query', () => {
  it('needs two characters after trimming and caps the length the route accepts', () => {
    expect(unifiedQuery('')).toBeNull();
    expect(unifiedQuery(' a ')).toBeNull();
    expect(unifiedQuery(' ab ')).toBe('ab');
    expect(unifiedQuery('x'.repeat(500))).toHaveLength(UNIFIED_MAX_QUERY);
  });

  it('asks /v1/search for every scope with the per-group limit', () => {
    expect(unifiedParams('invoice')).toEqual({ q: 'invoice', scope: 'all', limit: UNIFIED_GROUP_LIMIT });
  });
});

describe('normalizeUnified', () => {
  it('keeps mail threads alongside events, people and files with typed safe fields', () => {
    const out = normalizeUnified(
      {
        query: 'ada',
        mail: [
          {
            threadId: ' t1 ',
            subject: ' Invoice ',
            primarySender: ' Ada ',
            lastMessageAt: '2026-03-04T10:00:00Z',
            snippet: 'Please review the invoice.',
            messages: [{ body: 'ignored' }],
          },
        ],
        events: [{ id: 'ev1:2026-03-04T10:00:00Z', calendarId: 'c1', title: 'Standup', start: '2026-03-04T10:00:00Z', end: '2026-03-04T10:15:00Z', location: 'Room 2' }],
        people: [{ id: 'p1', displayName: 'Ada Lovelace', emails: ['ada@example.com', { address: 'a@x.com' }] }],
        files: [{ id: 'f1', name: 'q3.pdf', size: 2048, mimeType: 'application/pdf', updatedAt: '2026-03-01T09:00:00Z' }],
      },
      'ada',
    );
    expect(out).toEqual({
      query: 'ada',
      mail: [
        {
          threadId: 't1',
          subject: 'Invoice',
          primarySender: 'Ada',
          lastMessageAt: '2026-03-04T10:00:00Z',
          snippet: 'Please review the invoice.',
        },
      ],
      events: [{ id: 'ev1:2026-03-04T10:00:00Z', calendarId: 'c1', title: 'Standup', start: '2026-03-04T10:00:00Z', end: '2026-03-04T10:15:00Z', location: 'Room 2' }],
      people: [{ id: 'p1', displayName: 'Ada Lovelace', emails: ['ada@example.com', 'a@x.com'] }],
      files: [{ id: 'f1', name: 'q3.pdf', size: 2048, mimeType: 'application/pdf', updatedAt: '2026-03-01T09:00:00Z' }],
    });
    expect(out.mail).toHaveLength(1);
    expect(out.mail[0]).not.toHaveProperty('messages');
  });

  it('drops invalid mail rows, dedupes thread ids, fills safe fallbacks and omits an empty snippet', () => {
    const out = normalizeUnified(
      {
        mail: [
          null,
          7,
          { subject: 'no id' },
          { threadId: '   ', subject: 'blank id' },
          { threadId: 't1', subject: '', primarySender: 42, lastMessageAt: null, snippet: '   ' },
          { threadId: ' t1 ', subject: 'duplicate' },
          { threadId: ' t2 ', subject: 'Second', primarySender: 'Grace', lastMessageAt: '2026-03-05T10:00:00Z', snippet: '' },
        ],
      },
      'q',
    );
    expect(out.mail).toEqual([
      { threadId: 't1', subject: '(No subject)', primarySender: '', lastMessageAt: '' },
      { threadId: 't2', subject: 'Second', primarySender: 'Grace', lastMessageAt: '2026-03-05T10:00:00Z' },
    ]);
  });

  it('drops entries without an id, fills blank names, and survives junk bodies', () => {
    const out = normalizeUnified(
      {
        mail: 'not an array',
        events: [{ title: 'no id' }, { id: 'e2', title: '' }],
        people: [{ id: '', displayName: 'x' }, { id: 'p2', displayName: '', emails: ['b@x.com'] }, { id: 'p3', emails: 'nope' }],
        files: [{ id: 'f2', name: '', size: -5 }, null, 7],
      },
      'q',
    );
    expect(out.mail).toEqual([]);
    expect(out.events).toEqual([{ id: 'e2', calendarId: '', title: 'Untitled event', start: '', end: '' }]);
    expect(out.people).toEqual([
      { id: 'p2', displayName: 'b@x.com', emails: ['b@x.com'] },
      { id: 'p3', displayName: 'Unnamed contact', emails: [] },
    ]);
    expect(out.files).toEqual([{ id: 'f2', name: 'Untitled file', size: 0, mimeType: '', updatedAt: '' }]);
    expect(normalizeUnified(null, 'q')).toEqual({ ...EMPTY_UNIFIED, query: 'q' });
    expect(normalizeUnified('oops', 'q')).toEqual({ ...EMPTY_UNIFIED, query: 'q' });
  });

  it('caps each group, including mail, even if the server returns more', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, displayName: `P${i}`, emails: [] }));
    expect(normalizeUnified({ people: many }, 'p').people).toHaveLength(UNIFIED_GROUP_LIMIT);
    const manyMail = Array.from({ length: 12 }, (_, i) => ({ threadId: `m${i}`, subject: `M${i}` }));
    const normalized = normalizeUnified(
      { mail: [{ threadId: '' }, { threadId: 'm0' }, { threadId: 'm0' }, ...manyMail.slice(1)] },
      'm',
    );
    expect(normalized.mail).toHaveLength(UNIFIED_GROUP_LIMIT);
    expect(normalized.mail.map((mail) => mail.threadId)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']);
  });
});

describe('groups and targets', () => {
  const allGroups = sample({
    mail: [mailOne],
    people: [{ id: 'p', displayName: 'A', emails: [] }],
    events: [{ id: 'e', calendarId: '', title: 't', start: '', end: '' }],
    files: [{ id: 'f', name: 'n', size: 0, mimeType: '', updatedAt: '' }],
  });

  it('orders Mail, People, Events and Files; only non-empty groups are shown', () => {
    expect(UNIFIED_GROUPS).toEqual([
      { key: 'mail', title: 'Mail' },
      { key: 'people', title: 'People' },
      { key: 'events', title: 'Events' },
      { key: 'files', title: 'Files' },
    ]);
    expect(visibleGroups(EMPTY_UNIFIED)).toEqual([]);
    expect(
      visibleGroups(
        sample({
          events: [{ id: 'e', calendarId: '', title: 't', start: '', end: '' }],
          files: [{ id: 'f', name: 'n', size: 0, mimeType: '', updatedAt: '' }],
        }),
      ),
    ).toEqual(['events', 'files']);
  });

  it('never duplicates the hosting screen own group and shows mail on every other host', () => {
    const expected: Record<UnifiedGroupKey, UnifiedGroupKey[]> = {
      mail: ['people', 'events', 'files'],
      people: ['mail', 'events', 'files'],
      events: ['mail', 'people', 'files'],
      files: ['mail', 'people', 'events'],
    };
    for (const own of Object.keys(expected) as UnifiedGroupKey[]) {
      expect(visibleGroups(allGroups, own)).toEqual(expected[own]);
      expect(visibleGroups(allGroups, own)).not.toContain(own);
    }
    expect(visibleGroups(allGroups)).toEqual(expected.mail);
    expect(visibleGroups(sample({ mail: [mailOne] }), 'events')).toEqual(['mail']);
    expect(visibleGroups(sample({ mail: [mailOne] }), 'mail')).toEqual([]);
  });

  it('opens mail through the real ThreadDetail route, and each other row on its module route', () => {
    expect(mailTarget(mailOne)).toEqual({ screen: 'ThreadDetail', params: { threadId: 't1', subject: 'Invoice' } });
    expect(mailTarget({ threadId: ' t9 ', subject: '(No subject)', primarySender: '', lastMessageAt: '' })).toEqual({
      screen: 'ThreadDetail',
      params: { threadId: ' t9 ', subject: '(No subject)' },
    });
    expect(eventTarget({ id: 'ev1:2026-03-04T10:00:00Z', calendarId: 'c', title: 't', start: '2026-03-04T10:00:00Z', end: '' })).toEqual({
      screen: 'EventDetail',
      params: { eventId: 'ev1:2026-03-04T10:00:00Z', occurrenceStart: '2026-03-04T10:00:00Z' },
    });
    expect(eventTarget({ id: 'e', calendarId: '', title: 't', start: '', end: '' })).toEqual({ screen: 'EventDetail', params: { eventId: 'e' } });
    expect(personTarget({ id: 'p1', displayName: 'A', emails: [] })).toEqual({ screen: 'ContactDetail', params: { contactId: 'p1' } });
    expect(fileTarget({ id: 'f1', name: 'q3.pdf', size: 1, mimeType: 'application/pdf', updatedAt: '' })).toEqual({
      screen: 'FileViewer',
      params: { fileId: 'f1', filename: 'q3.pdf', contentType: 'application/pdf' },
    });
  });

  it('gives no target, so no button, when an id is missing', () => {
    expect(mailTarget({ threadId: '', subject: 'x', primarySender: '', lastMessageAt: '' })).toBeNull();
    expect(eventTarget({ id: '', calendarId: '', title: '', start: '', end: '' })).toBeNull();
    expect(personTarget({ id: '', displayName: '', emails: [] })).toBeNull();
    expect(fileTarget({ id: '', name: '', size: 0, mimeType: '', updatedAt: '' })).toBeNull();
  });
});

describe('mail search filters', () => {
  it('offers the Wave 63 filters the Inbox chips lack, each once', () => {
    expect(MAIL_SEARCH_FILTERS.map((f) => f.key)).toEqual(['mentions', 'pinned', 'hasAttachment']);
    expect(MAIL_SEARCH_FILTERS.map((f) => f.label)).toEqual(['Mentions me', 'Pinned', 'Attachments']);
  });

  it('toggles one filter at a time and counts active ones', () => {
    const on = toggleMailFilter(NO_MAIL_FILTERS, 'pinned');
    expect(on).toEqual({ ...NO_MAIL_FILTERS, pinned: true });
    expect(activeMailFilterCount(on)).toBe(1);
    expect(toggleMailFilter(on, 'pinned')).toEqual(NO_MAIL_FILTERS);
    expect(NO_MAIL_FILTERS.pinned).toBe(false);
  });

  it('maps only to params the /v1/mail/threads route reads, and omits inactive ones', () => {
    expect(mailFilterParams(NO_MAIL_FILTERS)).toEqual({});
    expect(mailFilterParams({ mentions: true, pinned: true, hasAttachment: true })).toEqual({
      mentions: true,
      pinned: true,
      hasAttachments: true,
    });
  });
});

describe('panel and spoken text', () => {
  it('shows recents only for a focused, empty pill, and results for a real query', () => {
    expect(unifiedPanel({ focused: true, query: '', recentCount: 2 })).toBe('recents');
    expect(unifiedPanel({ focused: true, query: '', recentCount: 0 })).toBe('none');
    expect(unifiedPanel({ focused: false, query: '', recentCount: 3 })).toBe('none');
    expect(unifiedPanel({ focused: true, query: 'a', recentCount: 3 })).toBe('none');
    expect(unifiedPanel({ focused: false, query: 'ab', recentCount: 0 })).toBe('results');
  });

  it('summarises only the cross-app groups actually shown for the hosting screen', () => {
    expect(unifiedSummary(EMPTY_UNIFIED)).toBe('');
    expect(
      unifiedSummary(
        sample({
          mail: [mailOne],
          people: [{ id: 'p', displayName: 'A', emails: [] }],
          files: [
            { id: 'f1', name: 'a', size: 0, mimeType: '', updatedAt: '' },
            { id: 'f2', name: 'b', size: 0, mimeType: '', updatedAt: '' },
          ],
        }),
      ),
    ).toBe('Found 1 person, 2 files in other apps');
    expect(unifiedSummary(sample({ mail: [mailOne] }))).toBe('');
    expect(unifiedSummary(sample({ mail: [mailOne] }), 'mail')).toBe('');
    expect(unifiedSummary(sample({ mail: [mailOne] }), 'events')).toBe('Found 1 email in other apps');
    expect(unifiedSummary(sample({ mail: [mailOne], people: [{ id: 'p', displayName: 'A', emails: [] }] }), 'files')).toBe(
      'Found 1 email, 1 person in other apps',
    );
    expect(unifiedSummary(sample({ mail: [mailOne, mailTwo] }), 'files')).toBe('Found 2 emails in other apps');
  });

  it('formats file sizes compactly', () => {
    expect(sizeText(0)).toBe('');
    expect(sizeText(Number.NaN)).toBe('');
    expect(sizeText(512)).toBe('512 B');
    expect(sizeText(3482)).toBe('3.4 KB');
    expect(sizeText(12 * 1024 * 1024)).toBe('12 MB');
  });
});

describe('unifiedDisplay keeps stale results and failures off the current query', () => {
  it('shows nothing until a query is long enough', () => {
    const stored = { q: 'inv', results: sample({ query: 'inv', mail: [mailOne] }) };
    expect(unifiedDisplay(null, stored, 'inv')).toEqual({ results: EMPTY_UNIFIED, loading: false, failed: false });
  });

  it('hides the prior query hits immediately while a new query debounces or loads', () => {
    const stored = { q: 'old', results: sample({ query: 'old', people: [{ id: 'p', displayName: 'Old', emails: [] }] }) };
    expect(unifiedDisplay('new', stored, null)).toEqual({ results: EMPTY_UNIFIED, loading: true, failed: false });
    expect(unifiedDisplay('new', stored, 'old')).toEqual({ results: EMPTY_UNIFIED, loading: true, failed: false });
  });

  it('shows stored hits for the exact current query', () => {
    const stored = { q: 'inv', results: sample({ query: 'inv', mail: [mailOne] }) };
    expect(unifiedDisplay('inv', stored, null)).toEqual({ results: stored.results, loading: false, failed: false });
  });

  it('shows a failure only for its own query and hides stale hits on the next query', () => {
    const stored = { q: 'inv', results: EMPTY_UNIFIED };
    expect(unifiedDisplay('inv', stored, 'inv')).toEqual({ results: EMPTY_UNIFIED, loading: false, failed: true });
    expect(unifiedDisplay('other', stored, 'inv')).toEqual({ results: EMPTY_UNIFIED, loading: true, failed: false });
  });
});

describe('UnifiedResults component wiring', () => {
  it('renders real Mail rows from the shared group list, never a duplicate in its own list', () => {
    expect(unifiedComponent).toContain("import { Calendar, Clock, FileText, Mail, Paperclip, Users, X } from 'lucide-react-native';");
    expect(unifiedComponent).toContain('ownGroup = \'mail\'');
    expect(unifiedComponent).toContain('const { results, loading, failed } = unifiedDisplay(q, snapshot, failedFor);');
    expect(unifiedComponent).toContain('const groups = visibleGroups(results, ownGroup);');
    expect(unifiedComponent).toContain('const resultsTitle = groupTitle(ownGroup);');
    expect(unifiedComponent).toContain('{key === \'mail\'');
    expect(unifiedComponent).toContain('results.mail.map((mail) => {');
    expect(unifiedComponent).toContain('const target = mailTarget(mail);');
    expect(unifiedComponent).toContain('disabled={!target}');
    expect(unifiedComponent).toContain('accessibilityLabel={`Email ${mail.subject}');
    expect(unifiedComponent).toContain('<SearchSectionTitle title={resultsTitle} />');
    expect(unifiedComponent).not.toContain('resultsTitle?:');
  });

  it('keeps request abort/sequence cleanup, neutral failure copy and mail-only chips', () => {
    expect(unifiedComponent).toContain('let cancelled = false;');
    expect(unifiedComponent).toContain('id !== seq.current');
    expect(unifiedComponent).toContain('clearTimeout(timer);');
    expect(unifiedComponent).toContain('controller?.abort();');
    expect(unifiedComponent).toContain('Couldn’t search other apps.');
    expect(unifiedComponent).not.toContain('Mail results are below');
    expect(unifiedComponent).toContain('{showMailFilters ? (');
    expect(unifiedComponent).toContain('announce(unifiedSummary(next, ownGroup));');
  });
});
