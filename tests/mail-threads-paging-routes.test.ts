import { afterEach, describe, expect, it } from 'vitest';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';
import { SqliteMailStore, type SqliteMessageRecord, type SqliteThreadRecord } from '../src/sqlite-store.js';

const OWNER = 'usr_pager';
const OTHER = 'usr_other';
const apps: QuantMailServerInstance[] = [];
const stores: SqliteMailStore[] = [];

afterEach(async () => {
  while (apps.length > 0) await apps.pop()?.close();
  while (stores.length > 0) stores.pop()?.close();
});

function threadRecord(id: string, ownerId: string, lastMessageAt: string, extra: Partial<SqliteThreadRecord> = {}): SqliteThreadRecord {
  return {
    threadId: id,
    ownerId,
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

function messageRecord(id: string, threadId: string, ownerId: string, sentAt: string): SqliteMessageRecord {
  return {
    id,
    threadId,
    ownerId,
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

const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString();

async function boot(withStore = true) {
  const store = withStore ? new SqliteMailStore({ path: ':memory:' }) : undefined;
  if (store) stores.push(store);
  const app = createQuantMailServer(store ? { sqliteStore: store } : {});
  apps.push(app);
  const { url } = await app.listen(0, '127.0.0.1');
  return { url, store };
}

type ThreadList = { threads: Array<{ threadId: string }>; total: number; nextCursor?: string | null };
const getList = async (url: string, query: string) => {
  const res = await fetch(`${url}/v1/mail/threads?ownerId=${OWNER}${query}`);
  return { status: res.status, body: (await res.json()) as ThreadList & { error?: { code: string } } };
};

describe('GET /v1/mail/threads opt-in cursor paging', () => {
  it('keeps the default response unchanged: no nextCursor, offset paging still works', async () => {
    const { url, store } = await boot();
    for (let i = 0; i < 5; i += 1) store!.upsertThread(threadRecord(`t${i}`, OWNER, at(i)));
    const { status, body } = await getList(url, '&limit=2&offset=1');
    expect(status).toBe(200);
    expect('nextCursor' in body).toBe(false);
    expect(body.threads).toHaveLength(2);
  });

  it('walks every thread once with limit and cursor, ending with a null nextCursor', async () => {
    const { url, store } = await boot();
    for (let i = 0; i < 7; i += 1) store!.upsertThread(threadRecord(`t${i}`, OWNER, at(i)));
    store!.upsertThread(threadRecord('o1', OTHER, at(99)));

    const seen: string[] = [];
    let cursor: string | null | undefined;
    const sizes: number[] = [];
    for (let page = 0; page < 10; page += 1) {
      const { status, body } = await getList(url, `&limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : '&paging=keyset'}`);
      expect(status).toBe(200);
      sizes.push(body.threads.length);
      seen.push(...body.threads.map((t) => t.threadId));
      expect(body.total).toBe(7);
      cursor = body.nextCursor;
      if (!cursor) break;
    }
    expect(sizes).toEqual([3, 3, 1]);
    expect(cursor).toBeNull();
    expect(new Set(seen).size).toBe(7);
    // Newest first, and the other owner's thread never appears.
    expect(seen).toEqual(['t6', 't5', 't4', 't3', 't2', 't1', 't0']);
  });

  it('returns nextCursor null on a single page that holds everything', async () => {
    const { url, store } = await boot();
    store!.upsertThread(threadRecord('only', OWNER, at(1)));
    const { body } = await getList(url, '&paging=keyset&limit=10');
    expect(body.threads.map((t) => t.threadId)).toEqual(['only']);
    expect(body.nextCursor).toBeNull();
  });

  it('applies the same filters on every page', async () => {
    const { url, store } = await boot();
    for (let i = 0; i < 4; i += 1) store!.upsertThread(threadRecord(`inbox${i}`, OWNER, at(i)));
    for (let i = 0; i < 4; i += 1) store!.upsertThread(threadRecord(`arch${i}`, OWNER, at(10 + i), { folder: 'ARCHIVE' }));
    const first = await getList(url, '&folder=INBOX&limit=3&paging=keyset');
    expect(first.body.threads.every((t) => t.threadId.startsWith('inbox'))).toBe(true);
    const second = await getList(url, `&folder=INBOX&limit=3&cursor=${encodeURIComponent(first.body.nextCursor ?? '')}`);
    expect(second.body.threads.map((t) => t.threadId)).toEqual(['inbox0']);
    expect(second.body.nextCursor).toBeNull();
  });

  it('rejects a malformed or foreign-kind cursor with 400 INVALID_PAGINATION', async () => {
    const { url, store } = await boot();
    store!.upsertThread(threadRecord('t1', OWNER, at(1)));
    for (const cursor of ['not-a-cursor', Buffer.from('{"v":1,"k":"m","p":["a","b"]}').toString('base64url')]) {
      const { status, body } = await getList(url, `&cursor=${encodeURIComponent(cursor)}`);
      expect(status).toBe(400);
      expect(body.error?.code).toBe('INVALID_PAGINATION');
    }
  });

  it('answers 400 instead of mixing stores when there is no sqlite store to page through', async () => {
    const { url } = await boot(false);
    const { status, body } = await getList(url, '&paging=keyset');
    expect(status).toBe(400);
    expect(body.error?.code).toBe('INVALID_PAGINATION');
    // The default request on the same server still works.
    expect((await getList(url, '')).status).toBe(200);
  });

  it('never returns another owner\'s threads, even with a cursor taken from the first owner', async () => {
    const { url, store } = await boot();
    for (let i = 0; i < 4; i += 1) store!.upsertThread(threadRecord(`mine${i}`, OWNER, at(i)));
    for (let i = 0; i < 4; i += 1) store!.upsertThread(threadRecord(`theirs${i}`, OTHER, at(i)));
    const first = await getList(url, '&limit=2&paging=keyset');
    const res = await fetch(`${url}/v1/mail/threads?ownerId=${OTHER}&limit=10&cursor=${encodeURIComponent(first.body.nextCursor ?? '')}`);
    const body = (await res.json()) as ThreadList;
    expect(body.threads.every((t) => t.threadId.startsWith('theirs'))).toBe(true);
  });
});

describe('accountId filter on the sqlite-backed thread lists', () => {
  // acc_a: a0..a3, acc_b: b0..b2, shared (both accounts): s0. Another owner also has an acc_a thread.
  async function multiAccount() {
    const ctx = await boot();
    const store = ctx.store!;
    for (let i = 0; i < 4; i += 1) store.upsertThread(threadRecord(`a${i}`, OWNER, at(i), { accountIds: ['acc_a'] }));
    for (let i = 0; i < 3; i += 1) store.upsertThread(threadRecord(`b${i}`, OWNER, at(10 + i), { accountIds: ['acc_b'] }));
    store.upsertThread(threadRecord('s0', OWNER, at(20), { accountIds: ['acc_a', 'acc_b'] }));
    store.upsertThread(threadRecord('other_a', OTHER, at(30), { accountIds: ['acc_a'] }));
    return ctx;
  }
  type FocusList = ThreadList & { focusCounts: { all: number; focused: number; other: number } };
  const list = async (url: string, query: string) => {
    const res = await fetch(`${url}/v1/mail/threads?ownerId=${OWNER}${query}`);
    return (await res.json()) as FocusList;
  };

  it('keyset paging keeps the account filter on every page, with matching total and focus counts', async () => {
    const { url } = await multiAccount();
    const seen: string[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < 10; page += 1) {
      const body = await list(url, `&accountId=acc_b&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : '&paging=keyset'}`);
      seen.push(...body.threads.map((t) => t.threadId));
      expect(body.total).toBe(4);
      expect(body.focusCounts.all).toBe(4);
      cursor = body.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(['s0', 'b2', 'b1', 'b0']);
  });

  it('keyset paging without accountId still returns every account\'s threads for the owner', async () => {
    const { url } = await multiAccount();
    const body = await list(url, '&paging=keyset&limit=50');
    expect(body.threads).toHaveLength(8);
    expect(body.total).toBe(8);
    expect(body.threads.some((t) => t.threadId === 'other_a')).toBe(false);
  });

  it('the default sqlite fallback honors accountId too, including the focus counts', async () => {
    const { url } = await multiAccount();
    const body = await list(url, '&accountId=acc_a');
    expect(body.threads.map((t) => t.threadId).sort()).toEqual(['a0', 'a1', 'a2', 'a3', 's0']);
    expect(body.focusCounts.all).toBe(5);
    expect('nextCursor' in body).toBe(false);
  });

  it('an unknown account returns an empty page, not the owner\'s other accounts', async () => {
    const { url } = await multiAccount();
    const body = await list(url, '&paging=keyset&accountId=acc_missing');
    expect(body.threads).toEqual([]);
    expect(body.total).toBe(0);
    expect(body.nextCursor).toBeNull();
  });
});

describe('GET /v1/mail/threads/:id opt-in message paging', () => {
  async function seeded(count = 5) {
    const ctx = await boot();
    ctx.store!.upsertThread(threadRecord('big', OWNER, at(count), { messageCount: count }));
    for (let i = 1; i <= count; i += 1) ctx.store!.upsertMessage(messageRecord(`m${i}`, 'big', OWNER, at(i)));
    return ctx;
  }
  type ThreadBody = {
    thread: { messages: Array<{ id: string }> };
    messagesNextCursor?: string | null;
    error?: { code: string };
  };
  const getThread = async (url: string, query = '', owner = OWNER, id = 'big') => {
    const res = await fetch(`${url}/v1/mail/threads/${id}?ownerId=${owner}${query}`);
    return { status: res.status, body: (await res.json()) as ThreadBody };
  };

  it('returns the full thread with no paging fields when no paging parameter is sent', async () => {
    const { url } = await seeded();
    const { status, body } = await getThread(url);
    expect(status).toBe(200);
    expect(body.thread.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    expect('messagesNextCursor' in body).toBe(false);
  });

  it('pages newest-first windows (oldest first within a page) and ends with null', async () => {
    const { url } = await seeded();
    const first = await getThread(url, '&messageLimit=2');
    expect(first.body.thread.messages.map((m) => m.id)).toEqual(['m4', 'm5']);
    expect(first.body.messagesNextCursor).toBeTruthy();
    const second = await getThread(url, `&messageLimit=2&messageCursor=${encodeURIComponent(first.body.messagesNextCursor ?? '')}`);
    expect(second.body.thread.messages.map((m) => m.id)).toEqual(['m2', 'm3']);
    const third = await getThread(url, `&messageLimit=2&messageCursor=${encodeURIComponent(second.body.messagesNextCursor ?? '')}`);
    expect(third.body.thread.messages.map((m) => m.id)).toEqual(['m1']);
    expect(third.body.messagesNextCursor).toBeNull();
  });

  it('rejects an out-of-range messageLimit and a malformed messageCursor with 400 INVALID_PAGINATION', async () => {
    const { url } = await seeded();
    for (const query of ['&messageLimit=0', '&messageLimit=1001', '&messageLimit=abc', '&messageCursor=garbage']) {
      const { status, body } = await getThread(url, query);
      expect(status, query).toBe(400);
      expect(body.error?.code, query).toBe('INVALID_PAGINATION');
    }
  });

  it('does not reveal another owner\'s thread through paging parameters', async () => {
    const { url } = await seeded();
    const { status, body } = await getThread(url, '&messageLimit=2', OTHER);
    expect(status).toBe(404);
    expect(body.error?.code).toBe('THREAD_NOT_FOUND');
  });

  it('refuses a messageCursor when there is no persisted copy, instead of applying it to another store', async () => {
    const { url } = await boot(false);
    const res = await fetch(`${url}/v1/mail/threads/none?ownerId=${OWNER}&messageCursor=abc`);
    // The thread does not exist at all, so that is reported first.
    expect(res.status).toBe(404);
  });
});
