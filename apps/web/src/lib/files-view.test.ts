import { describe, expect, it } from 'vitest';
import {
  FILES_LOAD_AHEAD_PX,
  FILES_SORT_OPTIONS,
  canInlinePdf,
  fileDetailDate,
  fileRowLabel,
  filesCountText,
  parseSortOption,
  shouldLoadMore,
  sortOptionValue,
} from './files-view';

describe('phone sort menu', () => {
  it('covers every sort key in both orders exactly once', () => {
    const values = FILES_SORT_OPTIONS.map((option) => option.value);
    expect(new Set(values).size).toBe(6);
    for (const sort of ['date', 'name', 'size'] as const) {
      for (const order of ['asc', 'desc'] as const) {
        expect(values).toContain(sortOptionValue(sort, order));
      }
    }
    expect(FILES_SORT_OPTIONS[0]).toMatchObject({ sort: 'date', order: 'desc', label: 'Newest first' });
  });

  it('round-trips every option and falls back to newest first for junk', () => {
    for (const option of FILES_SORT_OPTIONS) {
      expect(parseSortOption(option.value)).toEqual({ sort: option.sort, order: option.order });
      expect(sortOptionValue(option.sort, option.order)).toBe(option.value);
    }
    expect(parseSortOption('size:sideways')).toEqual({ sort: 'date', order: 'desc' });
    expect(parseSortOption('')).toEqual({ sort: 'date', order: 'desc' });
  });
});

describe('inline PDF preview', () => {
  it('falls back only when the browser says it has no PDF viewer', () => {
    expect(canInlinePdf({ pdfViewerEnabled: false })).toBe(false);
    expect(canInlinePdf({ pdfViewerEnabled: true })).toBe(true);
    expect(canInlinePdf({})).toBe(true);
    expect(canInlinePdf(undefined)).toBe(true);
  });
});

describe('infinite scroll', () => {
  const base = { scrollHeight: 3000, clientHeight: 800, hasMore: true, busy: false };

  it('loads the next page only within the look-ahead distance of the bottom', () => {
    const bottom = base.scrollHeight - base.clientHeight;
    expect(shouldLoadMore({ ...base, scrollTop: bottom - FILES_LOAD_AHEAD_PX - 1 })).toBe(false);
    expect(shouldLoadMore({ ...base, scrollTop: bottom - FILES_LOAD_AHEAD_PX })).toBe(true);
    expect(shouldLoadMore({ ...base, scrollTop: bottom })).toBe(true);
  });

  it('never loads when there is nothing more, a load is in flight, the list does not scroll, or input is bad', () => {
    expect(shouldLoadMore({ ...base, scrollTop: 2200, hasMore: false })).toBe(false);
    expect(shouldLoadMore({ ...base, scrollTop: 2200, busy: true })).toBe(false);
    expect(shouldLoadMore({ scrollTop: 0, scrollHeight: 700, clientHeight: 800, hasMore: true, busy: false })).toBe(false);
    expect(shouldLoadMore({ ...base, scrollTop: Number.NaN })).toBe(false);
  });
});

describe('spoken text', () => {
  it('counts files with the right plural and clamps bad totals', () => {
    expect(filesCountText(0)).toBe('0 files');
    expect(filesCountText(1)).toBe('1 file');
    expect(filesCountText(12)).toBe('12 files');
    expect(filesCountText(-3)).toBe('0 files');
    expect(filesCountText(Number.NaN)).toBe('0 files');
  });

  it('names a row in reading order and says who sent it', () => {
    expect(fileRowLabel({ filename: 'q3.pdf', direction: 'received', from: 'Ada', date: 'Mar 4', size: '2 MB' }))
      .toBe('q3.pdf, from Ada, Mar 4, 2 MB');
    expect(fileRowLabel({ filename: 'deck.pptx', direction: 'sent', from: 'Me', date: '', size: '' }))
      .toBe('deck.pptx, sent by Me');
    expect(fileRowLabel({ filename: '  ', direction: 'received', from: ' ', date: '', size: '' })).toBe('Untitled file');
  });

  it('shows a dash for an unparseable date instead of "Invalid Date"', () => {
    expect(fileDetailDate('not a date')).toBe('—');
    expect(fileDetailDate('2026-03-04T10:00:00Z', (date) => date.toISOString())).toBe('2026-03-04T10:00:00.000Z');
  });
});
