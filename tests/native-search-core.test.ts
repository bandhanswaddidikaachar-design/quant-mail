import { describe, expect, it } from 'vitest';
import {
  EMPTY_FILTERS,
  SEARCH_FILTER_PILLS,
  addRecent,
  buildSearchParams,
  dedupePeople,
  hasActiveFilter,
  parseParticipant,
  parseRecents,
  peopleFromParticipants,
  personShortLabel,
  removeRecent,
  resultSummary,
  searchKey,
  threadResultLabel,
  toggleFilter,
} from '../apps/mobile/src/lib/search-core.js';

describe('search filters', () => {
  it('starts empty and detects any active filter', () => {
    expect(hasActiveFilter(EMPTY_FILTERS)).toBe(false);
    for (const { key } of SEARCH_FILTER_PILLS) {
      expect(hasActiveFilter(toggleFilter(EMPTY_FILTERS, key))).toBe(true);
    }
  });

  it('toggles one filter without touching the others, and toggles back', () => {
    const on = toggleFilter(EMPTY_FILTERS, 'flagged');
    expect(on).toEqual({ ...EMPTY_FILTERS, flagged: true });
    expect(toggleFilter(on, 'flagged')).toEqual(EMPTY_FILTERS);
    expect(EMPTY_FILTERS.flagged).toBe(false);
  });

  it('offers each pill once, with a label', () => {
    const keys = SEARCH_FILTER_PILLS.map((pill) => pill.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(SEARCH_FILTER_PILLS.every((pill) => pill.label.length > 0)).toBe(true);
  });
});

describe('search request params', () => {
  it('omits inactive filters and blank text', () => {
    expect(buildSearchParams('  ', EMPTY_FILTERS, 40)).toEqual({
      q: undefined,
      unread: undefined,
      hasAttachments: undefined,
      flaggedOnly: undefined,
      pinned: undefined,
      mentions: undefined,
      limit: 40,
      offset: 0,
    });
  });

  it('sends only keys the /v1/mail/threads route reads, never from', () => {
    const params = buildSearchParams(' invoice ', {
      unread: true,
      flagged: true,
      pinned: true,
      hasAttachment: true,
      mentions: true,
    }, 40, 80);
    expect(params).toEqual({
      q: 'invoice',
      unread: true,
      hasAttachments: true,
      flaggedOnly: true,
      pinned: true,
      mentions: true,
      limit: 40,
      offset: 80,
    });
    expect(Object.keys(params)).not.toContain('from');
  });

  it('gives a new key when a filter changes, and the same key for the same search', () => {
    const base = searchKey('invoice', EMPTY_FILTERS);
    expect(searchKey(' invoice ', EMPTY_FILTERS)).toBe(base);
    expect(searchKey('invoice', toggleFilter(EMPTY_FILTERS, 'unread'))).not.toBe(base);
    expect(searchKey('other', EMPTY_FILTERS)).not.toBe(base);
  });

  it('removing a filter returns the exact params of the unfiltered search', () => {
    const filtered = toggleFilter(EMPTY_FILTERS, 'mentions');
    const cleared = toggleFilter(filtered, 'mentions');
    expect(buildSearchParams('x', cleared, 40)).toEqual(buildSearchParams('x', EMPTY_FILTERS, 40));
    expect(searchKey('x', cleared)).toBe(searchKey('x', EMPTY_FILTERS));
  });
});

describe('people', () => {
  it('parses name and address forms and rejects non-addresses', () => {
    expect(parseParticipant('Ada Lovelace <ada@example.com>')).toEqual({ name: 'Ada Lovelace', email: 'ada@example.com' });
    expect(parseParticipant('"Grace" <grace@example.com>')).toEqual({ name: 'Grace', email: 'grace@example.com' });
    expect(parseParticipant('<only@example.com>')).toEqual({ email: 'only@example.com' });
    expect(parseParticipant('bare@example.com')).toEqual({ email: 'bare@example.com' });
    expect(parseParticipant('   ')).toBeNull();
    expect(parseParticipant('not an address')).toBeNull();
  });

  it('de-duplicates by address ignoring case, keeps the first position, fills a missing name, and caps', () => {
    const people = dedupePeople(
      [
        { email: 'Ada@Example.com' },
        { email: 'bob@example.com', name: 'Bob' },
        { email: 'ada@example.com', name: 'Ada' },
        { email: '' },
        { email: 'cy@example.com' },
      ],
      3,
    );
    expect(people).toEqual([
      { email: 'Ada@Example.com', name: 'Ada' },
      { email: 'bob@example.com', name: 'Bob' },
      { email: 'cy@example.com' },
    ]);
    expect(dedupePeople(people, 2)).toHaveLength(2);
  });

  it('finds matching senders in result participants, most frequent first, and ignores a blank query', () => {
    const lists = [
      ['Ada Lovelace <ada@example.com>', 'me@quant.in'],
      ['ada@example.com', 'bob@example.com'],
      ['Bob <bob@example.com>'],
      undefined,
    ];
    expect(peopleFromParticipants(lists, 'ada', 5)).toEqual([{ email: 'ada@example.com', name: 'Ada Lovelace', count: 2 }]);
    const both = peopleFromParticipants(lists, 'example', 5);
    expect(both.map((p) => p.email)).toEqual(['ada@example.com', 'bob@example.com']);
    expect(peopleFromParticipants(lists, '  ', 5)).toEqual([]);
    expect(peopleFromParticipants(lists, 'example', 1)).toHaveLength(1);
  });

  it('labels an avatar with the first name, else the address local part', () => {
    expect(personShortLabel({ email: 'a@x.com', name: 'Ada Lovelace' })).toBe('Ada');
    expect(personShortLabel({ email: 'grace.hopper@x.com' })).toBe('grace.hopper');
    expect(personShortLabel({ email: 'x@x.com', name: '   ' })).toBe('x');
  });
});

describe('recent searches', () => {
  it('parses safely and caps stored history', () => {
    expect(parseRecents(null)).toEqual([]);
    expect(parseRecents('not json')).toEqual([]);
    expect(parseRecents('{"a":1}')).toEqual([]);
    expect(parseRecents(JSON.stringify(['a', 3, '  ', ' b '].concat(Array.from({ length: 20 }, (_, i) => `t${i}`))))).toHaveLength(8);
    expect(parseRecents(JSON.stringify(['a', 3, '  ', ' b ']))).toEqual(['a', 'b']);
  });

  it('adds newest first, de-duplicates ignoring case, trims, caps, and ignores blanks', () => {
    expect(addRecent(['b', 'a'], ' A ')).toEqual(['A', 'b']);
    expect(addRecent(['b', 'a'], '   ')).toEqual(['b', 'a']);
    const many = Array.from({ length: 8 }, (_, i) => `t${i}`);
    const next = addRecent(many, 'new');
    expect(next).toHaveLength(8);
    expect(next[0]).toBe('new');
    expect(next).not.toContain('t7');
  });

  it('removes one entry ignoring case', () => {
    expect(removeRecent(['Invoice', 'receipt'], ' invoice ')).toEqual(['receipt']);
    expect(removeRecent(['a'], 'zzz')).toEqual(['a']);
  });
});

describe('spoken text', () => {
  it('summarizes results for a polite live region', () => {
    expect(resultSummary(0, 0, 40)).toBe('No results');
    expect(resultSummary(1, 0, 40)).toBe('1 conversation found');
    expect(resultSummary(3, 2, 40)).toBe('3 conversations and 2 people found');
    expect(resultSummary(0, 1, 40)).toBe('1 person found');
    expect(resultSummary(40, 0, 40)).toBe('40 or more conversations found');
  });

  it('builds a reading-order row label', () => {
    expect(threadResultLabel({ unread: true, flagged: true, hasAttachments: true, sender: 'Ada', subject: 'Lunch', date: 'Mon' }))
      .toBe('Unread. Flagged. Ada. Lunch. Has attachments. Mon');
    expect(threadResultLabel({ unread: false, sender: '', subject: '', date: '' })).toBe('Unknown sender. No subject');
  });
});
