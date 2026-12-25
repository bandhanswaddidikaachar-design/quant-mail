import { describe, expect, it } from 'vitest';
import {
  MultiAccountSyncEngine,
  type RemovedMessageRef,
  type SyncCursor,
} from '../src/multi-account-sync.js';

const MASTER_KEY = 'a'.repeat(64);
const G = 'https://graph.microsoft.com/v1.0/me';
const RAW_MESSAGE = [
  'From: Bob <bob@example.test>',
  'To: alice@example.test',
  'Subject: Hello again',
  'Message-ID: <m1@example.test>',
  'Date: Tue, 01 Dec 2026 10:00:00 +0000',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Body text',
  '',
].join('\r\n');

const mime = (id: string) => RAW_MESSAGE.replace('m1@example.test', `${id}@example.test`);
const json = (data: unknown) => Response.json(data);
const status = (code: number) => new Response('provider detail', { status: code });
const gmailMessage = (url: URL) => json({
  raw: Buffer.from(mime(url.pathname.split('/').pop()!)).toString('base64url'),
  labelIds: ['INBOX', 'UNREAD'],
});
const graphMime = (url: URL) => new Response(mime(url.pathname.split('/').at(-2)!));

function connect(fetchImpl: typeof fetch, provider: 'GMAIL_OAUTH' | 'OUTLOOK_GRAPH' = 'GMAIL_OAUTH') {
  const engine = new MultiAccountSyncEngine({ masterKey: MASTER_KEY, fetchImpl });
  const { accountId } = engine.connectAccount({
    ownerId: 'owner', provider, email: 'mail@example.test', credentials: { accessToken: 'fixture' },
  });
  return { engine, id: accountId };
}

function internals(engine: MultiAccountSyncEngine, id: string): SyncCursor {
  return (engine as unknown as { accounts: Map<string, { syncCursor: SyncCursor }> }).accounts.get(id)!.syncCursor;
}

describe('Gmail history expiry', () => {
  it.each([404, 410])('falls back to a full listing with a fresh /profile baseline on HTTP %i', async (code) => {
    let baseline = '100';
    let expire = false;
    const { engine, id } = connect(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/profile')) return json({ historyId: baseline });
      if (url.pathname.endsWith('/messages')) return json({ messages: [{ id: 'list' }] });
      if (url.pathname.endsWith('/history')) return expire ? status(code) : json({ history: [], historyId: '100' });
      return gmailMessage(url);
    });
    await engine.syncAccountLive(id, 'owner');
    expire = true;
    baseline = '200';
    const result = await engine.syncAccountLive(id, 'owner');
    expect(result.requiresFullResync).toBe(true);
    expect(result.messages.map((m) => m.providerMessageId)).toEqual(['list']);
    expect(engine.getAccount(id)?.syncCursor).toMatchObject({ historyId: '200', requiresFullResync: false, lastError: null });
  });

  it('discards history already read when a later history page expires, then relists', async () => {
    let baseline = '100';
    let expire = false;
    const { engine, id } = connect(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/profile')) return json({ historyId: baseline });
      if (url.pathname.endsWith('/messages')) return json({ messages: [{ id: 'list' }] });
      if (url.pathname.endsWith('/history')) {
        if (!expire) return json({ history: [], historyId: '100' });
        if (url.searchParams.get('pageToken') === 'h2') return status(404);
        return json({ history: [{ messagesAdded: [{ message: { id: 'h1' } }] }], nextPageToken: 'h2' });
      }
      return gmailMessage(url);
    });
    await engine.syncAccountLive(id, 'owner');
    expire = true;
    baseline = '200';
    const result = await engine.syncAccountLive(id, 'owner', { maxMessages: 50 });
    expect(result.requiresFullResync).toBe(true);
    expect(result.messages.map((m) => m.providerMessageId)).toEqual(['list']);
    expect(engine.getAccount(id)?.syncCursor.historyId).toBe('200');
  });
});

describe('Graph delta expiry', () => {
  it('restarts from the initial delta when the saved deltaLink returns 410', async () => {
    let expire = false;
    let initialCalls = 0;
    const { engine, id } = connect(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/$value')) return graphMime(url);
      if (url.searchParams.has('delta')) return expire ? status(410) : json({ value: [] });
      initialCalls++;
      return json({ value: [{ id: `m${initialCalls}`, isRead: false }], '@odata.deltaLink': `${G}?delta=${initialCalls}` });
    }, 'OUTLOOK_GRAPH');
    await engine.syncAccountLive(id, 'owner');
    expire = true;
    const result = await engine.syncAccountLive(id, 'owner');
    expect(result.requiresFullResync).toBe(true);
    expect(result.messages.map((m) => m.providerMessageId)).toEqual(['m2']);
    expect(engine.getAccount(id)?.syncCursor.deltaToken).toBe(`${G}?delta=2`);
  });

  it('restarts when a mid-sync nextLink returns 410 and keeps the token unset until the final page drains', async () => {
    let initialCalls = 0;
    const { engine, id } = connect(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/$value')) return graphMime(url);
      const page = url.searchParams.get('page');
      if (page === '2') return status(410);
      if (page === '3') return json({ value: [{ id: 'd', isRead: true }], '@odata.deltaLink': `${G}?delta=2` });
      initialCalls++;
      return initialCalls === 1
        ? json({ value: [{ id: 'b', isRead: false }], '@odata.nextLink': `${G}?page=2` })
        : json({ value: [{ id: 'c', isRead: false }], '@odata.nextLink': `${G}?page=3` });
    }, 'OUTLOOK_GRAPH');

    const first = await engine.syncAccountLive(id, 'owner', { maxMessages: 1 });
    expect(first).toMatchObject({ hasMore: true, messages: [{ providerMessageId: 'b' }] });
    expect(engine.getAccount(id)?.syncCursor.deltaToken).toBeUndefined();

    const restarted = await engine.syncAccountLive(id, 'owner', { maxMessages: 1 });
    expect(restarted).toMatchObject({ requiresFullResync: true, hasMore: true, messages: [{ providerMessageId: 'c' }] });
    expect(engine.getAccount(id)?.syncCursor.deltaToken).toBeUndefined();

    const last = await engine.syncAccountLive(id, 'owner', { maxMessages: 1 });
    expect(last).toMatchObject({ hasMore: false, messages: [{ providerMessageId: 'd', unread: false }] });
    expect(engine.getAccount(id)?.syncCursor.deltaToken).toBe(`${G}?delta=2`);
  });
});

describe('per-folder cursors', () => {
  it('keeps each folder checkpoint across interleaved syncs and a restart', async () => {
    let profiles = 0;
    const listed: URL[] = [];
    const fetchImpl = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/profile')) {
        profiles++;
        return json({ historyId: '100' });
      }
      if (url.pathname.endsWith('/messages')) {
        listed.push(url);
        const label = url.searchParams.get('labelIds');
        const token = url.searchParams.get('pageToken');
        if (label === 'INBOX') return json(token === 'p2' ? { messages: [{ id: 'b' }] } : { messages: [{ id: 'a' }], nextPageToken: 'p2' });
        return json(token === 'q2' ? { messages: [{ id: 'y' }] } : { messages: [{ id: 'x' }], nextPageToken: 'q2' });
      }
      return json({
        raw: Buffer.from(mime(url.pathname.split('/').pop()!)).toString('base64url'),
        labelIds: [url.pathname.endsWith('/x') || url.pathname.endsWith('/y') ? 'Label_1' : 'INBOX'],
      });
    };
    const { engine, id } = connect(fetchImpl);
    expect(await engine.syncAccountLive(id, 'owner', { maxMessages: 1 })).toMatchObject({ hasMore: true, messages: [{ providerMessageId: 'a' }] });
    expect(await engine.syncAccountLive(id, 'owner', { mailbox: 'Label_1', maxMessages: 1 })).toMatchObject({ hasMore: true, messages: [{ providerMessageId: 'x' }] });

    const folders = engine.getAccount(id)!.syncCursor.folderCursors!;
    expect(folders.INBOX?.page?.next).toBe('p2');
    expect(folders.Label_1?.page?.next).toBe('q2');
    expect(engine.getAccount(id)?.syncCursor.mailbox).toBe('Label_1');

    const saved = engine.exportStoredCursor(id, 'owner');
    const envelope = engine.exportEncryptedEnvelope(id, 'owner');
    const restarted = new MultiAccountSyncEngine({ masterKey: MASTER_KEY, fetchImpl });
    restarted.restoreAccount({
      accountId: id, ownerId: 'owner', provider: 'GMAIL_OAUTH', email: 'mail@example.test',
      status: 'CONNECTED', syncCursor: saved, oauthEnvelope: envelope,
    });

    const profilesBefore = profiles;
    const inbox = await restarted.syncAccountLive(id, 'owner', { maxMessages: 1 });
    expect(inbox).toMatchObject({ hasMore: false, requiresFullResync: false, messages: [{ providerMessageId: 'b' }] });
    expect(profiles).toBe(profilesBefore);
    expect(listed.at(-1)?.searchParams.get('pageToken')).toBe('p2');

    const label = await restarted.syncAccountLive(id, 'owner', { mailbox: 'Label_1', maxMessages: 1 });
    expect(label).toMatchObject({ hasMore: false, requiresFullResync: false, messages: [{ providerMessageId: 'y' }] });
    expect(listed.at(-1)?.searchParams.get('pageToken')).toBe('q2');
  });

  it('caps folder checkpoints at 32 and evicts the least recently synced folder', () => {
    const { engine, id } = connect(async () => json({}));
    for (let i = 0; i < 33; i++) {
      engine.updateSyncCursor(id, 'owner', { mailbox: `F${i}`, historyId: String(i + 1) });
    }
    const folders = engine.getAccount(id, 'owner')!.syncCursor.folderCursors!;
    expect(Object.keys(folders)).toHaveLength(32);
    expect(folders.F0).toBeUndefined();
    expect(folders.F1?.historyId).toBe('2');
    expect(folders.F32?.historyId).toBe('33');
  });

  it('continues a checkpoint saved without folderCursors from its top-level mirror', async () => {
    const requested: string[] = [];
    const fetchImpl = async (input: string | URL | Request) => {
      const url = new URL(String(input));
      requested.push(url.href);
      if (url.pathname.endsWith('/$value')) return graphMime(url);
      if (url.searchParams.get('delta') === '1') return json({ value: [], '@odata.deltaLink': `${G}?delta=2` });
      return json({ value: [{ id: 'a', isRead: true }], '@odata.deltaLink': `${G}?delta=1` });
    };
    const { engine, id } = connect(fetchImpl, 'OUTLOOK_GRAPH');
    await engine.syncAccountLive(id, 'owner');
    delete internals(engine, id).folderCursors;
    const saved = engine.exportStoredCursor(id, 'owner');
    const envelope = engine.exportEncryptedEnvelope(id, 'owner');

    const restarted = new MultiAccountSyncEngine({ masterKey: MASTER_KEY, fetchImpl });
    restarted.restoreAccount({
      accountId: id, ownerId: 'owner', provider: 'OUTLOOK_GRAPH', email: 'mail@example.test',
      status: 'CONNECTED', syncCursor: saved, oauthEnvelope: envelope,
    });
    const result = await restarted.syncAccountLive(id, 'owner');
    expect(result.requiresFullResync).toBe(false);
    expect(requested.at(-1)).toContain('delta=1');
    expect(restarted.getAccount(id)?.syncCursor.folderCursors?.inbox?.deltaToken).toBe(`${G}?delta=2`);
  });
});

describe('partial failure and retry', () => {
  it('fails a multi-page listing without advancing, then retries from the start', async () => {
    let failSecondPage = true;
    const { engine, id } = connect(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/profile')) return json({ historyId: '100' });
      if (url.pathname.endsWith('/messages')) {
        if (url.searchParams.get('pageToken') === 'p2') return failSecondPage ? status(503) : json({ messages: [{ id: 'b' }] });
        return json({ messages: [{ id: 'a' }], nextPageToken: 'p2' });
      }
      return gmailMessage(url);
    });
    await expect(engine.syncAccountLive(id, 'owner', { maxMessages: 5 })).rejects.toMatchObject({ code: 'GMAIL_LIST_FAILED' });
    expect(engine.getAccount(id)?.syncCursor).toMatchObject({ syncState: 'ERROR', lastError: 'GMAIL_LIST_FAILED', syncedMessageCount: 0 });
    expect(engine.getAccount(id)?.syncCursor.historyId).toBeUndefined();
    expect(engine.getAccount(id)?.syncCursor.page).toBeUndefined();

    failSecondPage = false;
    const retry = await engine.syncAccountLive(id, 'owner', { maxMessages: 5 });
    expect(retry.messages.map((m) => m.providerMessageId)).toEqual(['a', 'b']);
    expect(engine.getAccount(id)?.syncCursor.historyId).toBe('100');
  });

  it('keeps the cursor when the second message fetch fails, then delivers both on retry', async () => {
    let failB = true;
    const { engine, id } = connect(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/profile')) return json({ historyId: '100' });
      if (url.pathname.endsWith('/messages')) return json({ messages: [{ id: 'a' }, { id: 'b' }] });
      if (url.pathname.endsWith('/b')) return failB ? status(503) : gmailMessage(url);
      return gmailMessage(url);
    });
    await expect(engine.syncAccountLive(id, 'owner', { maxMessages: 5 })).rejects.toMatchObject({ code: 'GMAIL_MESSAGE_FETCH_FAILED' });
    expect(engine.getAccount(id)?.syncCursor.syncedMessageCount).toBe(0);
    expect(engine.getAccount(id)?.syncCursor.historyId).toBeUndefined();

    failB = false;
    const seen: string[] = [];
    const retry = await engine.syncAccountLive(id, 'owner', {
      maxMessages: 5,
      onMessage: (m) => { seen.push(m.providerMessageId); },
    });
    expect(seen).toEqual(['a', 'b']);
    expect(retry.syncedCount).toBe(2);
    expect(engine.getAccount(id)?.syncCursor.historyId).toBe('100');
  });

  it('keeps the cursor when onMessage throws on the second message, then delivers both on retry', async () => {
    const { engine, id } = connect(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/profile')) return json({ historyId: '100' });
      if (url.pathname.endsWith('/messages')) return json({ messages: [{ id: 'a' }, { id: 'b' }] });
      return gmailMessage(url);
    });
    const attempts: string[] = [];
    await expect(engine.syncAccountLive(id, 'owner', {
      maxMessages: 5,
      onMessage: async (m) => {
        attempts.push(m.providerMessageId);
        if (m.providerMessageId === 'b') throw new Error('private-store');
      },
    })).rejects.toMatchObject({ code: 'SYNC_FAILED' });
    expect(attempts).toEqual(['a', 'b']);
    expect(engine.getAccount(id)?.syncCursor.historyId).toBeUndefined();

    const seen: string[] = [];
    await engine.syncAccountLive(id, 'owner', { maxMessages: 5, onMessage: (m) => { seen.push(m.providerMessageId); } });
    expect(seen).toEqual(['a', 'b']);
    expect(engine.getAccount(id)?.syncCursor.historyId).toBe('100');
  });

  it('skips a Gmail message that vanished (404) and advances, with a MESSAGE_NOT_FOUND warning', async () => {
    const { engine, id } = connect(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/profile')) return json({ historyId: '100' });
      if (url.pathname.endsWith('/messages')) return json({ messages: [{ id: 'a' }, { id: 'b' }] });
      if (url.pathname.endsWith('/a')) return status(404);
      return gmailMessage(url);
    });
    const result = await engine.syncAccountLive(id, 'owner', { maxMessages: 5 });
    expect(result.messages.map((m) => m.providerMessageId)).toEqual(['b']);
    expect(result.warnings).toEqual(['MESSAGE_NOT_FOUND']);
    expect(result.hasMore).toBe(false);
    expect(engine.getAccount(id)?.syncCursor).toMatchObject({ historyId: '100', lastError: null });
  });

  it('skips a Graph message that vanished (404) and advances the delta token', async () => {
    const { engine, id } = connect(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/gone1/$value')) return status(404);
      if (url.pathname.endsWith('/$value')) return graphMime(url);
      return json({ value: [{ id: 'gone1' }, { id: 'b', isRead: false }], '@odata.deltaLink': `${G}?delta=1` });
    }, 'OUTLOOK_GRAPH');
    const result = await engine.syncAccountLive(id, 'owner');
    expect(result.messages.map((m) => m.providerMessageId)).toEqual(['b']);
    expect(result.warnings).toEqual(['MESSAGE_NOT_FOUND']);
    expect(engine.getAccount(id)?.syncCursor.deltaToken).toBe(`${G}?delta=1`);
  });

  it('still fails and rolls back on a 503 message fetch', async () => {
    const { engine, id } = connect(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/profile')) return json({ historyId: '100' });
      if (url.pathname.endsWith('/messages')) return json({ messages: [{ id: 'a' }] });
      return status(503);
    });
    await expect(engine.syncAccountLive(id, 'owner')).rejects.toMatchObject({ code: 'GMAIL_MESSAGE_FETCH_FAILED' });
    expect(engine.getAccount(id)?.syncCursor.historyId).toBeUndefined();
  });
});

describe('removed message reporting', () => {
  it('reports Graph tombstones through onMessageRemoved before the checkpoint moves, and rolls back if it throws', async () => {
    const { engine, id } = connect(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/$value')) return graphMime(url);
      if (url.searchParams.get('delta') === '1') return json({ value: [{ id: 'gone2', '@removed': {} }], '@odata.deltaLink': `${G}?delta=2` });
      return json({ value: [{ id: 'gone', '@removed': { reason: 'deleted' } }, { id: 'a', isRead: false }], '@odata.deltaLink': `${G}?delta=1` });
    }, 'OUTLOOK_GRAPH');

    const seen: RemovedMessageRef[] = [];
    const tokensDuringCallback: Array<string | undefined> = [];
    const first = await engine.syncAccountLive(id, 'owner', {
      onMessageRemoved: (ref) => {
        seen.push(ref);
        tokensDuringCallback.push(engine.getAccount(id)?.syncCursor.deltaToken);
      },
    });
    expect(first.removedIds).toEqual(['gone']);
    expect(seen).toEqual([{ providerMessageId: 'gone', mailbox: 'inbox', reason: 'removed' }]);
    expect(tokensDuringCallback).toEqual([undefined]);
    expect(engine.getAccount(id)?.syncCursor.deltaToken).toBe(`${G}?delta=1`);

    await expect(engine.syncAccountLive(id, 'owner', {
      onMessageRemoved: () => { throw new Error('private-store'); },
    })).rejects.toMatchObject({ code: 'SYNC_FAILED' });
    expect(engine.getAccount(id)?.syncCursor.deltaToken).toBe(`${G}?delta=1`);

    const retry = await engine.syncAccountLive(id, 'owner');
    expect(retry.removedIds).toEqual(['gone2']);
    expect(retry.cursor.deltaToken).toBe(`${G}?delta=2`);
  });

  it('reports Gmail messageDeleted history with reason deleted and requests both history types', async () => {
    const historyTypes: string[][] = [];
    const { engine, id } = connect(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/profile')) return json({ historyId: '100' });
      if (url.pathname.endsWith('/messages')) return json({ messages: [] });
      if (url.pathname.endsWith('/history')) {
        historyTypes.push(url.searchParams.getAll('historyTypes'));
        return json({ history: [{ messagesDeleted: [{ message: { id: 'd1' } }] }], historyId: '120' });
      }
      return gmailMessage(url);
    });
    await engine.syncAccountLive(id, 'owner');
    const seen: RemovedMessageRef[] = [];
    const result = await engine.syncAccountLive(id, 'owner', { onMessageRemoved: (ref) => { seen.push(ref); } });
    expect(result.removedIds).toEqual(['d1']);
    expect(result.messages).toEqual([]);
    expect(seen).toEqual([{ providerMessageId: 'd1', mailbox: 'INBOX', reason: 'deleted' }]);
    expect(historyTypes).toEqual([['messageAdded', 'messageDeleted']]);
    expect(engine.getAccount(id)?.syncCursor.historyId).toBe('120');
  });
});

describe('forceFullResync', () => {
  it('restarts only the target folder and leaves another folder checkpoint intact', async () => {
    let baseline = '100';
    let forced = false;
    const listed: URL[] = [];
    const { engine, id } = connect(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/profile')) return json({ historyId: baseline });
      if (url.pathname.endsWith('/messages')) {
        listed.push(url);
        const label = url.searchParams.get('labelIds');
        if (label === 'Label_1') return json({ messages: [{ id: 'x' }] });
        if (forced) return json({ messages: [{ id: 'z' }] });
        return json({ messages: [{ id: 'a' }], nextPageToken: 'p2' });
      }
      return gmailMessage(url);
    });

    await engine.syncAccountLive(id, 'owner', { mailbox: 'Label_1', maxMessages: 5 });
    await engine.syncAccountLive(id, 'owner', { maxMessages: 1 });
    expect(engine.getAccount(id)?.syncCursor.folderCursors?.INBOX?.page?.next).toBe('p2');

    forced = true;
    baseline = '300';
    const result = await engine.syncAccountLive(id, 'owner', { forceFullResync: true, maxMessages: 5 });
    expect(result.requiresFullResync).toBe(true);
    expect(result.messages.map((m) => m.providerMessageId)).toEqual(['z']);
    expect(listed.at(-1)?.searchParams.get('pageToken')).toBeNull();

    const folders = engine.getAccount(id)!.syncCursor.folderCursors!;
    expect(folders.INBOX).toMatchObject({ historyId: '300' });
    expect(folders.INBOX?.page).toBeUndefined();
    expect(folders.Label_1).toMatchObject({ historyId: '100' });
  });
});
