import { describe, expect, it } from 'vitest';
import {
  EMPTY_UNIFIED,
  MAIL_SEARCH_FILTERS,
  NO_MAIL_FILTERS,
  UNIFIED_GROUP_LIMIT,
  UNIFIED_MAX_QUERY,
  activeMailFilterCount,
  eventTarget,
  fileTarget,
  mailFilterParams,
  normalizeUnified,
  personTarget,
  sizeText,
  toggleMailFilter,
  unifiedPanel,
  unifiedParams,
  unifiedQuery,
  unifiedSummary,
  visibleGroups,
} from '../apps/mobile/src/lib/unified-search.js';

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
  it('keeps events, people and files, and leaves mail to the inbox list', () => {
    const out = normalizeUnified(
      {
        query: 'ada',
        mail: [{ threadId: 't1' }],
        events: [{ id: 'ev1:2026-03-04T10:00:00Z', calendarId: 'c1', title: 'Standup', start: '2026-03-04T10:00:00Z', end: '2026-03-04T10:15:00Z', location: 'Room 2' }],
        people: [{ id: 'p1', displayName: 'Ada Lovelace', emails: ['ada@example.com', { address: 'a@x.com' }] }],
        files: [{ id: 'f1', name: 'q3.pdf', size: 2048, mimeType: 'application/pdf', updatedAt: '2026-03-01T09:00:00Z' }],
      },
      'ada',
    );
    expect(out).toEqual({
      query: 'ada',
      events: [{ id: 'ev1:2026-03-04T10:00:00Z', calendarId: 'c1', title: 'Standup', start: '2026-03-04T10:00:00Z', end: '2026-03-04T10:15:00Z', location: 'Room 2' }],
      people: [{ id: 'p1', displayName: 'Ada Lovelace', emails: ['ada@example.com', 'a@x.com'] }],
      files: [{ id: 'f1', name: 'q3.pdf', size: 2048, mimeType: 'application/pdf', updatedAt: '2026-03-01T09:00:00Z' }],
    });
    expect(out).not.toHaveProperty('mail');
  });

  it('drops entries without an id, fills blank names, and survives junk bodies', () => {
    const out = normalizeUnified(
      {
        events: [{ title: 'no id' }, { id: 'e2', title: '' }],
        people: [{ id: '', displayName: 'x' }, { id: 'p2', displayName: '', emails: ['b@x.com'] }, { id: 'p3', emails: 'nope' }],
        files: [{ id: 'f2', name: '', size: -5 }, null, 7],
      },
      'q',
    );
    expect(out.events).toEqual([{ id: 'e2', calendarId: '', title: 'Untitled event', start: '', end: '' }]);
    expect(out.people).toEqual([
      { id: 'p2', displayName: 'b@x.com', emails: ['b@x.com'] },
      { id: 'p3', displayName: 'Unnamed contact', emails: [] },
    ]);
    expect(out.files).toEqual([{ id: 'f2', name: 'Untitled file', size: 0, mimeType: '', updatedAt: '' }]);
    expect(normalizeUnified(null, 'q')).toEqual({ ...EMPTY_UNIFIED, query: 'q' });
    expect(normalizeUnified('oops', 'q')).toEqual({ ...EMPTY_UNIFIED, query: 'q' });
  });

  it('caps each group even if the server returns more', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, displayName: `P${i}`, emails: [] }));
    expect(normalizeUnified({ people: many }, 'p').people).toHaveLength(UNIFIED_GROUP_LIMIT);
  });
});

describe('groups and targets', () => {
  it('shows only non-empty groups, People first', () => {
    expect(visibleGroups(EMPTY_UNIFIED)).toEqual([]);
    expect(
      visibleGroups({
        query: 'x',
        events: [{ id: 'e', calendarId: '', title: 't', start: '', end: '' }],
        people: [],
        files: [{ id: 'f', name: 'n', size: 0, mimeType: '', updatedAt: '' }],
      }),
    ).toEqual(['events', 'files']);
  });

  it('opens each row on the same route the module lists use', () => {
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

  it('summarises only the non-mail groups', () => {
    expect(unifiedSummary(EMPTY_UNIFIED)).toBe('');
    expect(
      unifiedSummary({
        query: 'x',
        people: [{ id: 'p', displayName: 'A', emails: [] }],
        events: [],
        files: [
          { id: 'f1', name: 'a', size: 0, mimeType: '', updatedAt: '' },
          { id: 'f2', name: 'b', size: 0, mimeType: '', updatedAt: '' },
        ],
      }),
    ).toBe('Also found 1 person, 2 files');
  });

  it('formats file sizes compactly', () => {
    expect(sizeText(0)).toBe('');
    expect(sizeText(Number.NaN)).toBe('');
    expect(sizeText(512)).toBe('512 B');
    expect(sizeText(3482)).toBe('3.4 KB');
    expect(sizeText(12 * 1024 * 1024)).toBe('12 MB');
  });
});
