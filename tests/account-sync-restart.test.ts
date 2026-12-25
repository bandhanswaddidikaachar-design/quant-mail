import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';

// A2b persistence across a real SQLite file and a full server restart. The inbox is in memory
// until restart, so each assertion after a restart proves the row was written and hydrated.

const OWNER = 'usr_restart';
const ACCOUNT = 'acc_restart';
const VAULT_KEY = 'a'.repeat(64);
const active: QuantMailServerInstance[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (active.length > 0) await active.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function boot(dbPath: string, accountFetch?: typeof fetch): Promise<QuantMailServerInstance> {
  const app = createQuantMailServer({ dbPath, authSecret: 'a2b-restart-test-secret', quantId: false, masterKey: VAULT_KEY, accountFetch });
  active.push(app);
  await app.listen(0, '127.0.0.1');
  return app;
}

async function stop(app: QuantMailServerInstance): Promise<void> {
  const index = active.indexOf(app);
  if (index >= 0) active.splice(index, 1);
  await app.close();
}

function raw(messageId: string, subject: string, body: string, extraHeaders: string[] = []): string {
  return [
    `Message-ID: <${messageId}>`,
    ...extraHeaders,
    'From: Bank <statements@bank.example>',
    'To: alice@example.test',
    `Subject: ${subject}`,
    'Date: Mon, 21 Dec 2026 09:00:00 +0000',
    '',
    body,
  ].join('\r\n');
}

function freshDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qm-a2b-restart-'));
  dirs.push(dir);
  return join(dir, 'quantmail.sqlite');
}

describe('provider removal and identity across a server restart (A2b)', () => {
  it('keeps a provider-removed copy hidden, its thread unread state correct, and its tombstone durable', async () => {
    const dbPath = freshDb();
    const first = await boot(dbPath);
    const gone = first.inbox.ingestEmail({
      ownerId: OWNER, accountId: ACCOUNT, rawEmail: raw('gone@x', 'Gone soon', 'Gone body zebrafish'),
      providerMessageId: 'gmail-gone', unread: true,
    });
    const kept = first.inbox.ingestEmail({
      ownerId: OWNER, accountId: ACCOUNT, rawEmail: raw('kept@x', 'Kept', 'Kept body narwhal'),
      providerMessageId: 'gmail-kept', unread: false,
    });
    const goneThread = gone.thread.threadId;
    const keptThread = kept.thread.threadId;

    expect(first.inbox.removeByProviderId(OWNER, ACCOUNT, 'gmail-gone')).toBe(1);
    expect(first.inbox.getThread(goneThread, OWNER)?.messages).toEqual([]);
    expect(first.inbox.getThread(goneThread, OWNER)?.unread).toBe(false);
    await stop(first);

    const second = await boot(dbPath);
    // Removed stays removed after restart: hidden from the thread, the list and search.
    expect(second.inbox.getThread(goneThread, OWNER)?.messages).toEqual([]);
    expect(second.sqliteStore!.listMessagesByThread(goneThread)).toEqual([]);
    expect(second.sqliteStore!.searchMessages(OWNER, 'zebrafish')).toEqual([]);
    expect(second.sqliteStore!.searchMessages(OWNER, '')).toEqual([expect.objectContaining({ id: kept.message.id })]);
    // The tombstone is written: the row still exists, with removedAt set, and is never hard-deleted.
    const tombstone = second.sqliteStore!.getMessage(gone.message.id);
    expect(tombstone?.removedAt).toEqual(expect.any(String));
    expect(tombstone?.providerMessageId).toBe('gmail-gone');
    expect(second.inbox.getThread(goneThread, OWNER)?.unread).toBe(false);

    // Provider identity and the kept copy survive hydration.
    const keptCopy = second.inbox.getThread(keptThread, OWNER)?.messages[0];
    expect(keptCopy).toMatchObject({ id: kept.message.id, providerMessageId: 'gmail-kept', unread: false });
    expect(second.sqliteStore!.getMessage(kept.message.id)?.providerMessageId).toBe('gmail-kept');

    // Other owners never see the kept copy, and a repeated removal after restart is a no-op.
    expect(second.inbox.getThread(keptThread, 'usr_other')).toBeNull();
    expect(second.inbox.removeByProviderId(OWNER, ACCOUNT, 'gmail-gone')).toBe(0);
    await stop(second);
  });

  it('keeps unread state reconciled by a duplicate ingest after a restart', async () => {
    const dbPath = freshDb();
    const first = await boot(dbPath);
    const original = first.inbox.ingestEmail({
      ownerId: OWNER, accountId: ACCOUNT, rawEmail: raw('dup@x', 'Duplicate', 'Dup body okapi'),
      providerMessageId: 'gmail-dup', unread: true,
    });
    expect(original.thread.unread).toBe(true);
    const again = first.inbox.ingestEmail({
      ownerId: OWNER, accountId: ACCOUNT, rawEmail: raw('dup@x', 'Duplicate', 'Dup body okapi'),
      providerMessageId: 'gmail-dup-renamed', unread: false,
    });
    expect(again.duplicate).toBe(true);
    expect(first.inbox.getThread(original.thread.threadId, OWNER)).toMatchObject({ unread: false, messageCount: 1 });
    await stop(first);

    const second = await boot(dbPath);
    const thread = second.inbox.getThread(original.thread.threadId, OWNER);
    expect(thread).toMatchObject({ unread: false, messageCount: 1 });
    expect(thread?.messages).toEqual([expect.objectContaining({ id: original.message.id, unread: false, providerMessageId: 'gmail-dup-renamed' })]);
    expect(second.sqliteStore!.getMessage(original.message.id)).toMatchObject({ unread: false, providerMessageId: 'gmail-dup-renamed' });
    await stop(second);
  });

  it('persists a provider-removed tombstone through the real sync route and only advances after the write lands', async () => {
    const gmailMessage = (id: string, subject: string) => ({
      id,
      labelIds: ['INBOX', 'UNREAD'],
      raw: Buffer.from(raw(`${id}@x`, subject, `Body for ${id}`)).toString('base64url'),
    });
    const json = (data: unknown) => Response.json(data);
    let phase: 'initial' | 'deleted' | 'after' = 'initial';
    const accountFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/profile')) return json({ historyId: '100' });
      if (url.pathname.endsWith('/messages')) {
        return json(phase === 'initial' ? { messages: [{ id: 'm1' }, { id: 'm2' }] } : { messages: [] });
      }
      if (url.pathname.endsWith('/history')) {
        return json(phase === 'initial'
          ? { historyId: '100', history: [] }
          : { historyId: '110', history: [{ messagesDeleted: [{ message: { id: 'm1' } }] }] });
      }
      if (url.pathname.endsWith('/m1')) return json(gmailMessage('m1', 'Gone m1'));
      if (url.pathname.endsWith('/m2')) return json(gmailMessage('m2', 'Kept m2'));
      throw new Error(`unexpected fetch ${url.href}`);
    };
    const dbPath = freshDb();
    const first = await boot(dbPath, accountFetch);
    const token = first.developerApi.createApiKey(OWNER, { name: 'restart test' }).token;
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const port = (first.server.address() as { port: number }).port;
    const call = async (path: string, method = 'GET', body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method, headers: auth, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
    const linked = await call('/v1/accounts', 'POST', {
      provider: 'GMAIL_OAUTH', ownerId: OWNER, email: 'linked@example.test',
      credentials: { accessToken: 'fixture-access-token', clientId: 'fixture-client' },
    });
    expect(linked.status).toBe(201);
    const accountId = linked.body.account.accountId as string;
    const initial = await call(`/v1/accounts/${accountId}/sync`, 'POST', { ownerId: OWNER });
    expect(initial.status).toBe(200);
    expect(initial.body).toMatchObject({ ok: true, ingested: 2 });
    const stored = first.inbox.listThreads(OWNER).flatMap((t) => t.messages);
    expect(stored.map((m) => m.providerMessageId).sort()).toEqual(['m1', 'm2']);
    const m1Row = stored.find((m) => m.providerMessageId === 'm1')!;
    const m2Row = stored.find((m) => m.providerMessageId === 'm2')!;
    expect(first.accountSync.getAccount(accountId, OWNER)?.syncCursor).toMatchObject({ historyId: '100' });

    // Make every durable write fail during the removal pass (disk full / SQLITE_BUSY):
    // the write-through hook catches its own error, and the unguarded tombstone write must throw.
    const store = first.sqliteStore!;
    const failure = () => { throw new Error('SQLITE_BUSY'); };
    const spies = [
      vi.spyOn(store, 'upsertThread').mockImplementation(failure),
      vi.spyOn(store, 'upsertMessage').mockImplementation(failure),
      vi.spyOn(store, 'markMessageRemovedByProviderId').mockImplementation(failure),
    ];
    phase = 'deleted';
    const blocked = await call(`/v1/accounts/${accountId}/sync`, 'POST', { ownerId: OWNER });
    expect(blocked.status).toBe(500);
    expect(blocked.body.ok).toBe(false);
    expect(blocked.body.errors?.[0] ?? blocked.body.syncError).toBe('IMPORT_SAVE_FAILED');
    expect(first.accountSync.getAccount(accountId, OWNER)?.syncCursor).toMatchObject({ historyId: '100', lastError: 'IMPORT_SAVE_FAILED' });
    for (const spy of spies) spy.mockRestore();
    await stop(first);

    const second = await boot(dbPath, accountFetch);
    // The failed pass did not durably remove m1: it is still live after restart, and its provider id survived hydration.
    const rehydrated = second.inbox.listThreads(OWNER).flatMap((t) => t.messages);
    expect(rehydrated.find((m) => m.providerMessageId === 'm1')).toMatchObject({ id: m1Row.id, unread: true, providerMessageId: 'm1' });
    expect(second.sqliteStore!.getMessage(m1Row.id)?.removedAt ?? null).toBeNull();

    // Retry succeeds now that the store accepts writes; the tombstone is durable and the thread disappears from the list.
    const token2 = second.developerApi.createApiKey(OWNER, { name: 'restart test 2' }).token;
    const port2 = (second.server.address() as { port: number }).port;
    const retry = await fetch(`http://127.0.0.1:${port2}/v1/accounts/${accountId}/sync`, {
      method: 'POST', headers: { authorization: `Bearer ${token2}`, 'content-type': 'application/json' }, body: JSON.stringify({ ownerId: OWNER }),
    });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ ok: true });
    await stop(second);

    phase = 'after';
    const third = await boot(dbPath, accountFetch);
    // Removed stays removed after a second restart, and the kept sibling copy with its provider id and read state is intact.
    expect(third.inbox.listThreads(OWNER).flatMap((t) => t.messages)).toEqual([
      expect.objectContaining({ id: m2Row.id, providerMessageId: 'm2', unread: true }),
    ]);
    const tombstone = third.sqliteStore!.getMessage(m1Row.id);
    expect(tombstone?.removedAt).toEqual(expect.any(String));
    expect(tombstone?.providerMessageId).toBe('m1');
    const thirdToken = third.developerApi.createApiKey(OWNER, { name: 'restart test 3' }).token;
    const port3 = (third.server.address() as { port: number }).port;
    const listed = await fetch(`http://127.0.0.1:${port3}/v1/mail/threads?limit=100`, {
      headers: { authorization: `Bearer ${thirdToken}` },
    });
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as { threads: Array<{ messages?: unknown[]; unread: boolean }> };
    expect(listedBody.threads.some((t) => (t.messages ?? []).some((m: any) => m?.providerMessageId === 'm1'))).toBe(false);
    await stop(third);
  });

  it('heals a stale thread summary row when a partial removal fails and is retried in the same process', async () => {
    const gmailMessage = (id: string, extraHeaders: string[] = [], labelIds: string[] = ['INBOX', 'UNREAD']) => ({
      id,
      labelIds,
      raw: Buffer.from(raw(`${id}@x`, 'Quarterly report', `Body for ${id}`, extraHeaders)).toString('base64url'),
    });
    const json = (data: unknown) => Response.json(data);
    let phase: 'initial' | 'deleted' = 'initial';
    const accountFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/profile')) return json({ historyId: '200' });
      if (url.pathname.endsWith('/messages')) {
        return json(phase === 'initial' ? { messages: [{ id: 'g1' }, { id: 'g2' }] } : { messages: [] });
      }
      if (url.pathname.endsWith('/history')) {
        return json(phase === 'initial'
          ? { historyId: '200', history: [] }
          : { historyId: '210', history: [{ messagesDeleted: [{ message: { id: 'g2' } }] }] });
      }
      if (url.pathname.endsWith('/g1')) return json(gmailMessage('g1', [], ['INBOX']));
      if (url.pathname.endsWith('/g2')) return json(gmailMessage('g2', ['In-Reply-To: <g1@x>'], ['INBOX', 'UNREAD']));
      throw new Error(`unexpected fetch ${url.href}`);
    };
    const dbPath = freshDb();
    const first = await boot(dbPath, accountFetch);
    const token = first.developerApi.createApiKey(OWNER, { name: 'partial test' }).token;
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const port = (first.server.address() as { port: number }).port;
    const call = async (path: string, method = 'GET', body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method, headers: auth, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
    const linked = await call('/v1/accounts', 'POST', {
      provider: 'GMAIL_OAUTH', ownerId: OWNER, email: 'linked@example.test',
      credentials: { accessToken: 'fixture-access-token', clientId: 'fixture-client' },
    });
    expect(linked.status).toBe(201);
    const accountId = linked.body.account.accountId as string;
    const initial = await call(`/v1/accounts/${accountId}/sync`, 'POST', { ownerId: OWNER });
    expect(initial.status).toBe(200);
    expect(initial.body).toMatchObject({ ok: true, ingested: 2 });
    const threads = first.inbox.listThreads(OWNER);
    expect(threads).toHaveLength(1);
    const thread0 = threads[0]!;
    const threadId = thread0.threadId;
    // g1 is read, g2 is unread in the same thread.
    const g1 = thread0.messages.find((m) => m.providerMessageId === 'g1')!;
    const g2 = thread0.messages.find((m) => m.providerMessageId === 'g2')!;
    expect(g1.unread).toBe(false);
    expect(g2.unread).toBe(true);
    expect(thread0).toMatchObject({ messageCount: 2, unread: true });

    // First removal pass: every durable write fails (disk full / SQLITE_BUSY). Memory hides g2, but
    // the thread summary row stays at messageCount 2 / unread 1 when the unguarded tombstone throws.
    const store = first.sqliteStore!;
    const fail = () => { throw new Error('SQLITE_BUSY'); };
    const spies = [
      vi.spyOn(store, 'upsertThread').mockImplementation(fail),
      vi.spyOn(store, 'upsertMessage').mockImplementation(fail),
      vi.spyOn(store, 'markMessageRemovedByProviderId').mockImplementation(fail),
    ];
    phase = 'deleted';
    const blocked = await call(`/v1/accounts/${accountId}/sync`, 'POST', { ownerId: OWNER });
    expect(blocked.status).toBe(500);
    expect(blocked.body.syncError).toBe('IMPORT_SAVE_FAILED');
    expect(first.accountSync.getAccount(accountId, OWNER)?.syncCursor).toMatchObject({ historyId: '200', lastError: 'IMPORT_SAVE_FAILED' });
    expect(first.inbox.getThread(threadId, OWNER)).toMatchObject({ messageCount: 1, unread: false });
    expect(store.getThread(threadId)).toMatchObject({ messageCount: 2, unread: true });
    expect(store.getMessage(g2.id)?.removedAt ?? null).toBeNull();
    for (const spy of spies) spy.mockRestore();

    // Same-process retry after the store recovers: memory removes 0, the tombstone lands, and the
    // stale thread summary row is repaired from the in-memory thread.
    const retry = await call(`/v1/accounts/${accountId}/sync`, 'POST', { ownerId: OWNER });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ ok: true });
    expect(first.inbox.getThread(threadId, OWNER)).toMatchObject({ messageCount: 1, unread: false });
    expect(store.getThread(threadId)).toMatchObject({ messageCount: 1, unread: false });
    expect(store.getMessage(g2.id)?.removedAt).toEqual(expect.any(String));
    await stop(first);

    const second = await boot(dbPath, accountFetch);
    const thread = second.inbox.getThread(threadId, OWNER);
    expect(thread).toMatchObject({ messageCount: 1, unread: false });
    expect(thread?.messages).toEqual([
      expect.objectContaining({ id: g1.id, providerMessageId: 'g1', unread: false }),
    ]);
    expect(second.sqliteStore!.getThread(threadId)).toMatchObject({ messageCount: 1, unread: false });
    expect(second.sqliteStore!.getMessage(g2.id)?.removedAt).toEqual(expect.any(String));
    await stop(second);
  });
});
