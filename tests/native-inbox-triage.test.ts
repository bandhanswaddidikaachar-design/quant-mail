import { describe, expect, it } from 'vitest';
import {
  INBOX_DISMISSALS_KEY, createMutationLock, undoConflicts, STATUS_DISMISS_MS, applyLabelChange, batchLabel, buildUndoItems, dismissAnnouncement,
  dismissStatus, emptyDismissals, forgetStatus, isStatusDismissed, labelChange, labelState, loadDismissals,
  mapBatch, moveNotice, moveTargets, parseDismissals, saveDismissals, selectionAnnouncement, shouldStarAll,
  updatedCaption,
  FOLDER_TITLES, inboxTitle, searchPlaceholder,
} from '../apps/mobile/src/lib/inbox-triage.js';

const NOW = 1_700_000_000_000;

describe('inbox dismissals', () => {
  it('defaults to nothing dismissed for missing, corrupt or mistyped data', () => {
    for (const raw of [null, undefined, '', '{nope', '[]', '"x"', '42', 'null']) {
      expect(parseDismissals(raw, NOW)).toEqual(emptyDismissals());
    }
    expect(parseDismissals('{"announcement":"yes","statuses":[1]}', NOW)).toEqual(emptyDismissals());
  });

  it('round-trips the announcement flag and live status dismissals', () => {
    let value = dismissAnnouncement(emptyDismissals());
    value = dismissStatus(value, 'acc1:ERROR', NOW);
    const parsed = parseDismissals(JSON.stringify(value), NOW + 1000);
    expect(parsed.announcement).toBe(true);
    expect(isStatusDismissed(parsed, 'acc1:ERROR', NOW + 1000)).toBe(true);
    expect(isStatusDismissed(parsed, 'acc1:PAUSED', NOW + 1000)).toBe(false);
  });

  it('lets an account notice return after the dismissal window', () => {
    const value = dismissStatus(emptyDismissals(), 'acc1:ERROR', NOW);
    expect(isStatusDismissed(value, 'acc1:ERROR', NOW + STATUS_DISMISS_MS - 1)).toBe(true);
    expect(isStatusDismissed(value, 'acc1:ERROR', NOW + STATUS_DISMISS_MS)).toBe(false);
    expect(parseDismissals(JSON.stringify(value), NOW + STATUS_DISMISS_MS).statuses).toEqual({});
  });

  it('drops garbage expiry values and caps the number of stored statuses', () => {
    const raw = JSON.stringify({ statuses: { a: 'x', b: null, c: NOW + 5 } });
    expect(Object.keys(parseDismissals(raw, NOW).statuses)).toEqual(['c']);
    let value = emptyDismissals();
    for (let index = 0; index < 40; index += 1) value = dismissStatus(value, `acc${index}:ERROR`, NOW + index);
    expect(Object.keys(value.statuses).length).toBe(20);
  });

  it('forgetStatus re-enables a notice and ignores unknown keys', () => {
    const value = dismissStatus(emptyDismissals(), 'acc1:NEEDS_REAUTH', NOW);
    expect(forgetStatus(value, 'acc1:NEEDS_REAUTH').statuses).toEqual({});
    expect(forgetStatus(value, 'other')).toBe(value);
  });

  it('survives storage that rejects, and writes under the namespaced key', async () => {
    const broken = {
      getItem: async () => { throw new Error('read failed'); },
      setItem: async () => { throw new Error('write failed'); },
    };
    expect(await loadDismissals(broken, NOW)).toEqual(emptyDismissals());
    expect(await saveDismissals(broken, dismissAnnouncement(emptyDismissals()))).toBe(false);

    const memory = new Map<string, string>();
    const store = {
      getItem: async (key: string) => memory.get(key) ?? null,
      setItem: async (key: string, value: string) => { memory.set(key, value); },
    };
    expect(await saveDismissals(store, dismissAnnouncement(emptyDismissals()))).toBe(true);
    expect([...memory.keys()]).toEqual([INBOX_DISMISSALS_KEY]);
    expect((await loadDismissals(store, NOW)).announcement).toBe(true);
  });
});

describe('batch star', () => {
  it('stars everything unless every selected thread is already starred', () => {
    expect(shouldStarAll([{ flagged: true }, { flagged: false }])).toBe(true);
    expect(shouldStarAll([{ flagged: false }, { flagged: false }])).toBe(true);
    expect(shouldStarAll([{ flagged: true }, { flagged: true }])).toBe(false);
    expect(shouldStarAll([])).toBe(true);
  });
});

describe('batch move and undo', () => {
  it('offers every target except one all selected threads already sit in', () => {
    expect(moveTargets(['INBOX', 'INBOX'])).toEqual(['ARCHIVE', 'SPAM', 'TRASH']);
    expect(moveTargets(['INBOX', 'ARCHIVE'])).toEqual(['INBOX', 'ARCHIVE', 'SPAM', 'TRASH']);
    expect(moveTargets(['TRASH'])).toEqual(['INBOX', 'ARCHIVE', 'SPAM']);
    expect(moveTargets([])).toEqual([]);
  });

  it('records each thread previous folder and skips unknown ids and no-op moves', () => {
    const threads = [
      { threadId: 'a', folder: 'INBOX' },
      { threadId: 'b', folder: 'ARCHIVE' },
      { threadId: 'c', folder: 'SNOOZED' },
    ];
    expect(buildUndoItems(threads, ['a', 'b', 'c', 'gone'])).toEqual([
      { threadId: 'a', previousFolder: 'INBOX' },
      { threadId: 'b', previousFolder: 'ARCHIVE' },
      { threadId: 'c', previousFolder: 'SNOOZED' },
    ]);
    expect(buildUndoItems(threads, ['a', 'b'], 'ARCHIVE')).toEqual([{ threadId: 'a', previousFolder: 'INBOX' }]);
  });

  it('captures snooze deadlines and Sent instead of defaulting to Inbox', () => {
    const snoozedUntil = '2031-02-20T00:00:00.000Z';
    expect(buildUndoItems([{ threadId: 's', folder: 'SNOOZED', snoozedUntil },
      { threadId: 'm', folder: 'SENT' }], ['s', 'm'], 'SPAM')).toEqual([
      { threadId: 's', previousFolder: 'SNOOZED', snoozedUntil }, { threadId: 'm', previousFolder: 'SENT' },
    ]);
  });

  it('bounds in-flight mutations and preserves result order including partial failures', async () => {
    let peak = 0;
    let pending = 0;
    const ids = Array.from({ length: 100 }, (_, i) => i);
    const results = await mapBatch(ids, async (id) => {
      peak = Math.max(++pending, peak);
      await Promise.resolve();
      pending--;
      return id % 3 ? id : null;
    });
    expect(peak).toBe(6);
    expect(results).toEqual(ids.map((id) => id % 3 ? id : null));
    expect(await mapBatch([], async () => true)).toEqual([]);
  });

  it('words the notices and labels with counts', () => {
    expect(moveNotice(1, 'ARCHIVE')).toBe('Archived 1 conversation');
    expect(moveNotice(3, 'SPAM')).toBe('Moved 3 conversations to Spam');
    expect(batchLabel('Star', 3)).toBe('Star 3 selected conversations');
    expect(batchLabel('Star', 1)).toBe('Star 1 selected conversation');
  });
});

describe('mutation lock and undo conflicts', () => {
  it('admits one writer until release, so a rapid double Undo runs once', async () => {
    const lock = createMutationLock();
    let runs = 0;
    const undo = async () => {
      if (!lock.acquire()) return false;
      try {
        runs += 1;
        await Promise.resolve();
        return true;
      } finally {
        lock.release();
      }
    };
    expect(await Promise.all([undo(), undo()])).toEqual([true, false]);
    expect(runs).toBe(1);
    expect(lock.held).toBe(false);
    expect(await undo()).toBe(true);
  });

  it('keeps an Undo out while a batch is pending and releases after a failure', async () => {
    const lock = createMutationLock();
    expect(lock.acquire()).toBe(true);
    expect(lock.acquire()).toBe(false);
    lock.release();
    const failing = async () => {
      if (!lock.acquire()) throw new Error('locked');
      try { throw new Error('offline'); } finally { lock.release(); }
    };
    await expect(failing()).rejects.toThrow('offline');
    expect(lock.held).toBe(false);
  });

  it('Starred: Archive, reselect, Move to Trash drops the old Undo for that thread', () => {
    const threads = [{ threadId: 'a', folder: 'INBOX' }, { threadId: 'b', folder: 'INBOX' }];
    const bar = { items: buildUndoItems(threads, ['a', 'b']) };
    expect(bar.items).toEqual([
      { threadId: 'a', previousFolder: 'INBOX' }, { threadId: 'b', previousFolder: 'INBOX' },
    ]);
    expect(undoConflicts(bar, ['b'])).toBe(true);
    expect(undoConflicts(bar, ['z'])).toBe(false);
    expect(undoConflicts({ items: [] }, ['a'])).toBe(false);
    expect(undoConflicts(null, ['a'])).toBe(false);
  });
});

describe('batch label', () => {
  const work = { id: 'lbl_1', name: 'Work' };

  it('reports how many selected threads carry the label, by id or by name', () => {
    expect(labelState([['lbl_1'], ['work'], ['x']], work)).toBe('some');
    expect(labelState([['lbl_1'], ['Work']], work)).toBe('all');
    expect(labelState([['x'], []], work)).toBe('none');
    expect(labelState([], work)).toBe('none');
  });

  it('adds when not every thread has it and removes only when all do', () => {
    expect(labelChange('none', work)).toEqual({ add: ['lbl_1'] });
    expect(labelChange('some', work)).toEqual({ add: ['lbl_1'] });
    expect(labelChange('all', work)).toEqual({ remove: ['lbl_1', 'Work'] });
    expect(labelChange('all', { id: 'same', name: 'same' })).toEqual({ remove: ['same'] });
  });

  it('never replaces: other labels stay, duplicates collapse, remove wins', () => {
    expect(applyLabelChange(['keep', 'Other'], { add: ['lbl_1'] })).toEqual(['keep', 'Other', 'lbl_1']);
    expect(applyLabelChange(['keep', 'lbl_1'], { add: ['LBL_1'] })).toEqual(['keep', 'lbl_1']);
    expect(applyLabelChange(['keep', 'lbl_1', 'Work'], labelChange('all', work))).toEqual(['keep']);
    expect(applyLabelChange(undefined, { add: ['a'], remove: ['a'] })).toEqual([]);
  });
});

describe('freshness caption and selection announcement', () => {
  const T = 1_700_000_000_000;
  it('is empty before the first successful load', () => {
    expect(updatedCaption(null, T)).toBeNull();
    expect(updatedCaption(Number.NaN, T)).toBeNull();
  });

  it('steps from just now to minutes, hours and a day', () => {
    expect(updatedCaption(T, T)).toBe('Updated just now');
    expect(updatedCaption(T, T + 59_999)).toBe('Updated just now');
    expect(updatedCaption(T, T + 60_000)).toBe('Updated 1 min ago');
    expect(updatedCaption(T, T + 59 * 60_000)).toBe('Updated 59 min ago');
    expect(updatedCaption(T, T + 60 * 60_000)).toBe('Updated 1 h ago');
    expect(updatedCaption(T, T + 24 * 3_600_000)).toBe('Updated over a day ago');
  });

  it('treats a clock that moved backwards as just now', () => {
    expect(updatedCaption(T, T - 5_000)).toBe('Updated just now');
  });

  it('announces counts and the select-all state', () => {
    expect(selectionAnnouncement(1, 10)).toBe('1 conversation selected');
    expect(selectionAnnouncement(3, 10)).toBe('3 conversations selected');
    expect(selectionAnnouncement(10, 10)).toBe('All 10 conversations selected');
    expect(selectionAnnouncement(1, 1)).toBe('1 conversation selected');
  });
});

describe('inbox header title', () => {
  const none = { viewFilter: 'ALL' as const };

  it('names every folder the drawer can open', () => {
    for (const [folder, title] of Object.entries(FOLDER_TITLES)) {
      expect(inboxTitle({ ...none, folder })).toBe(title);
    }
    expect(inboxTitle({ ...none, folder: 'INBOX' })).toBe('Inbox');
    expect(inboxTitle({ ...none, folder: 'DRAFTS' })).toBe('Drafts');
    expect(inboxTitle({ ...none, folder: 'SENT' })).toBe('Sent');
  });

  it('follows the Unread and Starred chips, which live in the inbox folder', () => {
    expect(inboxTitle({ viewFilter: 'UNREAD', folder: 'INBOX' })).toBe('Unread');
    expect(inboxTitle({ viewFilter: 'STARRED', folder: 'INBOX' })).toBe('Starred');
  });

  it('prefers a saved view, then a label, then the chip, then the folder', () => {
    expect(inboxTitle({ viewFilter: 'UNREAD', folder: 'INBOX', viewName: 'Receipts', labelName: 'Work' })).toBe('Receipts');
    expect(inboxTitle({ viewFilter: 'UNREAD', folder: 'INBOX', labelName: 'Work' })).toBe('Work');
    expect(inboxTitle({ viewFilter: 'STARRED', folder: 'DRAFTS' })).toBe('Starred');
  });

  it('ignores blank names and falls back safely for an unknown folder', () => {
    expect(inboxTitle({ viewFilter: 'ALL', folder: 'INBOX', viewName: '   ', labelName: '' })).toBe('Inbox');
    expect(inboxTitle({ viewFilter: 'ALL', folder: 'NOPE' })).toBe('Mail');
    expect(inboxTitle({ viewFilter: 'ALL', folder: 'INBOX', viewName: ' Receipts ' })).toBe('Receipts');
  });

  it('builds the pill placeholder from the same title', () => {
    expect(searchPlaceholder(inboxTitle({ ...none, folder: 'DRAFTS' }))).toBe('Search drafts');
    expect(searchPlaceholder('Unread')).toBe('Search unread');
    expect(searchPlaceholder('  ')).toBe('Search mail');
  });
});
