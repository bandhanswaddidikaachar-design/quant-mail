import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_THREAD_MESSAGE_LIMIT,
  HOT_PATH_INDEXES,
  SqliteMailStore,
  SqliteStoreError,
  type SqliteMessageRecord,
  type SqliteThreadRecord,
} from '../src/sqlite-store.js';

const OWNER = 'usr_paging';
const stores: SqliteMailStore[] = [];
const dirs: string[] = [];

afterEach(() => {
  while (stores.length > 0) stores.pop()?.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function open(path = ':memory:'): SqliteMailStore {
  const store = new SqliteMailStore({ path });
  stores.push(store);
  return store;
}

function thread(id: string, lastMessageAt: string, extra: Partial<SqliteThreadRecord> = {}): SqliteThreadRecord {
  return {
    threadId: id,
    ownerId: OWNER,
    accountIds: ['acc_1'],
    subject: `Subject ${id}`,
    snippet: '',
    participants: ['a@example.com'],
    primarySender: 'a@example.com',
    folder: 'INBOX',
    category: 'PRIMARY',
    focus: 'FOCUSED',
    unread: true,
    flagged: false,
    highestPhishingRisk: 0,
    phishingVerdict: 'SAFE',
    messageCount: 1,
    lastMessageAt,
    createdAt: lastMessageAt,
    updatedAt: lastMessageAt,
    ...extra,
  };
}

function message(id: string, threadId: string, sentAt: string): SqliteMessageRecord {
  return {
    id,
    threadId,
    ownerId: OWNER,
    accountId: 'acc_1',
    messageId: `<${id}@example.com>`,
    references: [],
    from: 'a@example.com',
    to: ['b@example.com'],
    cc: [],
    replyTo: [],
    subject: 'Hello',
    body: `body ${id}`,
    attachments: [],
    phishingSignals: [],
    sentAt,
    createdAt: sentAt,
    updatedAt: sentAt,
  } as SqliteMessageRecord;
}

function pageAllThreads(store: SqliteMailStore, limit: number, onPage?: (page: number) => void): string[] {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 1_000; page += 1) {
    const result = store.listThreadsPage({ ownerId: OWNER, folder: 'INBOX', limit, ...(cursor ? { cursor } : {}) });
    ids.push(...result.threads.map((t) => t.threadId));
    onPage?.(page);
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
  return ids;
}

const SAME_TS = '2026-12-01T10:00:00.000Z';

describe('listThreads keyset paging', () => {
  it('walks ties on the same timestamp without skipping or repeating', () => {
    const store = open();
    for (let i = 0; i < 25; i += 1) store.upsertThread(thread(`t_${String(i).padStart(2, '0')}`, SAME_TS));
    store.upsertThread(thread('t_newer', '2026-12-02T00:00:00.000Z'));
    store.upsertThread(thread('t_pinned', '2026-11-01T00:00:00.000Z', { pinned: true }));

    const ids = pageAllThreads(store, 4);
    expect(ids).toHaveLength(27);
    expect(new Set(ids).size).toBe(27);
    // Same order as one unpaged read (pinned first, then newest, then thread_id DESC).
    expect(ids).toEqual(store.listThreads({ ownerId: OWNER, folder: 'INBOX', limit: 1_000 }).map((t) => t.threadId));
    expect(ids[0]).toBe('t_pinned');
    expect(ids[1]).toBe('t_newer');
  });

  it('is stable when threads are inserted while paging', () => {
    const store = open();
    for (let i = 0; i < 20; i += 1) {
      store.upsertThread(thread(`t_${String(i).padStart(2, '0')}`, `2026-12-01T10:00:${String(i).padStart(2, '0')}.000Z`));
    }
    const original = store.listThreads({ ownerId: OWNER, folder: 'INBOX', limit: 1_000 }).map((t) => t.threadId);
    const ids = pageAllThreads(store, 3, (page) => {
      // New mail arrives at the top between page reads.
      store.upsertThread(thread(`t_new_${page}`, `2026-12-05T00:00:0${page % 10}.000Z`));
    });
    expect(ids).toEqual(original);
  });

  it('returns nextCursor only when more rows exist and rejects bad cursors', () => {
    const store = open();
    store.upsertThread(thread('t_a', SAME_TS));
    store.upsertThread(thread('t_b', SAME_TS));
    expect(store.listThreadsPage({ ownerId: OWNER, limit: 2 }).nextCursor).toBeNull();
    const first = store.listThreadsPage({ ownerId: OWNER, limit: 1 });
    expect(first.threads.map((t) => t.threadId)).toEqual(['t_b']);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(store.listThreadsPage({ ownerId: OWNER, limit: 1, cursor: first.nextCursor! }).threads.map((t) => t.threadId)).toEqual([
      't_a',
    ]);
    expect(() => store.listThreads({ ownerId: OWNER, cursor: 'not-a-cursor' })).toThrow(SqliteStoreError);
  });

  it('keeps legacy offset paging working', () => {
    const store = open();
    for (let i = 0; i < 10; i += 1) store.upsertThread(thread(`t_${i}`, `2026-12-01T10:00:0${i}.000Z`));
    const all = store.listThreads({ ownerId: OWNER, limit: 100 }).map((t) => t.threadId);
    expect(all).toHaveLength(10);
    expect(store.listThreads({ ownerId: OWNER, limit: 3, offset: 3 }).map((t) => t.threadId)).toEqual(all.slice(3, 6));
    // Default limit is still 50.
    for (let i = 10; i < 60; i += 1) store.upsertThread(thread(`t_${i}`, SAME_TS));
    expect(store.listThreads({ ownerId: OWNER })).toHaveLength(50);
  });
});

describe('listMessagesByThread limit and cursor', () => {
  function seedBigThread(store: SqliteMailStore): void {
    store.upsertThread(thread('t_big', SAME_TS));
    for (let i = 0; i < 250; i += 1) {
      store.upsertMessage(message(`m_${String(i).padStart(3, '0')}`, 't_big', `2026-12-01T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`));
    }
  }

  it('keeps existing callers uncapped: no options returns every message, oldest first', async () => {
    const store = open();
    seedBigThread(store);
    for (const messages of [store.listMessagesByThread('t_big'), await store.listMessagesByThreadAsync('t_big')]) {
      expect(messages).toHaveLength(250);
      expect(messages[0]?.id).toBe('m_000');
      expect(messages[249]?.id).toBe('m_249');
    }
    expect(store.listAllMessagesByThread('t_big')).toHaveLength(250);
  });

  it('opt-in paging defaults to the newest 200 messages, oldest first', () => {
    const store = open();
    seedBigThread(store);
    const page = store.listMessagesByThreadPage('t_big');
    expect(DEFAULT_THREAD_MESSAGE_LIMIT).toBe(200);
    expect(page.messages).toHaveLength(200);
    expect(page.messages[0]?.id).toBe('m_050');
    expect(page.messages[199]?.id).toBe('m_249');
    expect(page.nextCursor).toEqual(expect.any(String));
    const older = store.listMessagesByThread('t_big', { cursor: page.nextCursor! });
    expect(older.map((m) => m.id)).toEqual(Array.from({ length: 50 }, (_, i) => `m_${String(i).padStart(3, '0')}`));
    expect(store.listMessagesByThread('t_big', { limit: 10 }).map((m) => m.id)[0]).toBe('m_240');
  });

  it('pages toward older messages across timestamp ties and concurrent inserts', () => {
    const store = open();
    store.upsertThread(thread('t_tie', SAME_TS));
    for (let i = 0; i < 23; i += 1) store.upsertMessage(message(`m_${String(i).padStart(2, '0')}`, 't_tie', SAME_TS));
    const expected = store.listAllMessagesByThread('t_tie').map((m) => m.id);

    const pages: string[][] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 100; i += 1) {
      const page = store.listMessagesByThreadPage('t_tie', { limit: 5, ...(cursor ? { cursor } : {}) });
      pages.push(page.messages.map((m) => m.id));
      store.upsertMessage(message(`m_late_${i}`, 't_tie', '2026-12-09T00:00:00.000Z'));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    // Pages come newest-first; each page is oldest-first inside.
    const walked = pages.reverse().flat();
    expect(walked).toEqual(expected);
    expect(new Set(walked).size).toBe(23);
  });
});

describe('hot path indexes', () => {
  function plan(db: DatabaseSync, sql: string, params: Array<string | number>): string {
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
      .map((row) => row.detail)
      .join('\n');
  }

  it('creates every index on a fresh database', () => {
    const store = open();
    const names = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map(
      (row) => row.name,
    );
    for (const index of HOT_PATH_INDEXES) expect(names).toContain(index.name);
  });

  it('migrates an existing database that predates the indexes and the pinned column', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qm-index-'));
    dirs.push(dir);
    const path = join(dir, 'mail.sqlite');
    const first = open(path);
    first.upsertThread(thread('t_keep', SAME_TS));
    for (const index of HOT_PATH_INDEXES) first.db.exec(`DROP INDEX ${index.name}`);
    first.close();
    stores.pop();

    const reopened = open(path);
    const names = (reopened.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map(
      (row) => row.name,
    );
    for (const index of HOT_PATH_INDEXES) expect(names).toContain(index.name);
    expect(reopened.getThread('t_keep')?.threadId).toBe('t_keep');
    reopened.close();
    stores.pop();
    // Opening again is a no-op (IF NOT EXISTS).
    expect(() => open(path)).not.toThrow();
  });

  it('serves the hot queries from indexes without a temp sort', () => {
    const { db } = open();
    const folderList = plan(
      db,
      `SELECT * FROM threads WHERE owner_id = ? AND folder = ? AND (pinned, last_message_at, thread_id) < (?, ?, ?)
       ORDER BY pinned DESC, last_message_at DESC, thread_id DESC LIMIT ?`,
      [OWNER, 'INBOX', 1, SAME_TS, 't', 50],
    );
    expect(folderList).toContain('idx_threads_owner_folder_keyset');
    expect(folderList).not.toContain('TEMP B-TREE');

    const ownerList = plan(db, 'SELECT * FROM threads WHERE owner_id = ? ORDER BY pinned DESC, last_message_at DESC, thread_id DESC LIMIT ?', [
      OWNER,
      50,
    ]);
    expect(ownerList).toContain('idx_threads_owner_keyset');
    expect(ownerList).not.toContain('TEMP B-TREE');

    const unread = plan(db, 'SELECT COUNT(*) FROM threads WHERE owner_id = ? AND folder = ? AND unread = 1', [OWNER, 'INBOX']);
    expect(unread).toContain('COVERING INDEX idx_threads_owner_folder_unread');

    const byThread = plan(db, 'SELECT * FROM messages WHERE thread_id = ? AND (sent_at, id) < (?, ?) ORDER BY sent_at DESC, id DESC LIMIT ?', [
      't',
      SAME_TS,
      'm',
      200,
    ]);
    expect(byThread).toContain('idx_messages_thread_keyset');
    expect(byThread).not.toContain('TEMP B-TREE');

    const search = plan(db, 'SELECT * FROM messages WHERE owner_id = ? ORDER BY sent_at DESC LIMIT ?', [OWNER, 50]);
    expect(search).toContain('idx_messages_owner');
    expect(search).not.toContain('TEMP B-TREE');
  });
});
