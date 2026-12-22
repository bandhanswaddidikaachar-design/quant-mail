import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, setOwnerId, syncAccount, type MailAccount } from './api';
import { searchThreadsPage } from './api-mail';
import { accountHealth, createRefreshGate, needsReconnect, readAccountReturn, syncFailure, syncNotice } from './mail-refresh';

function stubFetch(status: number, body: unknown) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function account(partial: Partial<MailAccount>): MailAccount {
  return {
    accountId: 'a1',
    ownerId: 'o1',
    provider: 'GMAIL_OAUTH',
    providerName: 'Gmail',
    badgeColor: '',
    email: 'x@example.com',
    displayName: 'X',
    status: 'CONNECTED',
    hasCredentials: true,
    createdAt: '',
    updatedAt: '',
    ...partial,
  };
}

describe('createRefreshGate', () => {
  it('shares one running job for the same scope and starts a new one afterwards', async () => {
    const gate = createRefreshGate();
    let runs = 0;
    let release: () => void = () => undefined;
    const task = () => {
      runs += 1;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    const first = gate.run('a', task);
    const second = gate.run('a', task);
    expect(second).toBe(first);
    await Promise.resolve();
    await Promise.resolve();
    release();
    await first;
    expect(runs).toBe(1);
    const third = gate.run('a', async () => {
      runs += 1;
    });
    await third;
    expect(runs).toBe(2);
  });

  it('marks a job stale once its scope is invalidated', async () => {
    const gate = createRefreshGate();
    let current: boolean | undefined;
    let release: () => void = () => undefined;
    const job = gate.run('a', (isCurrent) =>
      new Promise<void>((resolve) => {
        release = () => {
          current = isCurrent();
          resolve();
        };
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    gate.invalidate();
    release();
    await job;
    expect(current).toBe(false);
  });
});

describe('mailbox sync result', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('accepts only a completed sync for the requested account', async () => {
    setOwnerId('o1');
    stubFetch(200, { ok: true, accountId: 'a1', syncedCount: 3, ingested: 2, duplicates: 1, hasMore: true, status: 'CONNECTED' });
    const result = await syncAccount('a1');
    expect(result).toMatchObject({ accountId: 'a1', syncedCount: 3, ingested: 2, hasMore: true });
    expect(syncNotice(result)).toContain('More mail available');
  });

  it('reads the legacy syncResult shape', async () => {
    setOwnerId('o1');
    stubFetch(200, { ok: true, syncResult: { syncedCount: 4 } });
    await expect(syncAccount('a1')).resolves.toMatchObject({ syncedCount: 4, hasMore: false });
  });

  it('rejects ok:false bodies, errors, other accounts and re-authorization', async () => {
    setOwnerId('o1');
    stubFetch(200, { ok: false, syncError: 'x' });
    await expect(syncAccount('a1')).rejects.toMatchObject({ code: 'SYNC_FAILED' });
    stubFetch(200, { ok: true, accountId: 'other', syncedCount: 1 });
    await expect(syncAccount('a1')).rejects.toMatchObject({ code: 'SYNC_FAILED' });
    stubFetch(200, { ok: true, syncedCount: 1, errors: ['PROVIDER_FETCH_FAILED'] });
    await expect(syncAccount('a1')).rejects.toMatchObject({ code: 'SYNC_FAILED' });
    stubFetch(200, { ok: true, syncedCount: 0, status: 'NEEDS_REAUTH' });
    await expect(syncAccount('a1')).rejects.toMatchObject({ code: 'ACCOUNT_NEEDS_REAUTH' });
  });

  it('keeps the session on a provider re-authorization 409', async () => {
    setOwnerId('o1');
    stubFetch(409, { error: { code: 'ACCOUNT_NEEDS_REAUTH', message: 'Reconnect' } });
    const error = await syncAccount('a1').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect(syncFailure(error)).toContain('Reconnect');
  });
});

describe('account health text', () => {
  it('reports reconnect, failure and last sync without inventing a success', () => {
    expect(accountHealth(account({ status: 'NEEDS_REAUTH' }))).toBe('Needs reconnect');
    expect(needsReconnect(account({ needsReauth: true }))).toBe(true);
    expect(accountHealth(account({ status: 'SYNC_ERROR' }))).toBe('Sync failed');
    expect(accountHealth(account({}))).toBe('Not synced yet');
    expect(accountHealth(account({ syncCursor: { lastSyncedAt: '2026-01-02T03:04:05Z', syncedMessageCount: 7 } }))).toContain('7 synced');
  });
});

describe('OAuth return', () => {
  it('trusts only a matching provider account and strips only the callback parameters', () => {
    const url = new URL('https://quantmail.in/?connected=google&accountId=a1&keep=1#mail');
    const returned = readAccountReturn(url);
    expect(returned?.cleanUrl).toBe('/?keep=1#mail');
    expect(returned?.match([account({ accountId: 'a1' })])?.accountId).toBe('a1');
    expect(returned?.match([account({ accountId: 'a1', provider: 'OUTLOOK_GRAPH' })])).toBeUndefined();
    expect(returned?.match([account({ accountId: 'zzz' })])).toBeUndefined();
  });

  it('shows a generic error for a denied or failed redirect and never echoes its text', () => {
    const returned = readAccountReturn(new URL('https://quantmail.in/?oauthError=<script>'));
    expect(returned?.error).toBe('Account connection was cancelled or could not be completed.');
    expect(returned?.match([account({})])).toBeUndefined();
    expect(readAccountReturn(new URL('https://quantmail.in/?x=1'))).toBeNull();
  });
});

describe('thread pages', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses the server total for hasMore and rejects a malformed list', async () => {
    setOwnerId('o1');
    stubFetch(200, { threads: [{ threadId: 't1' }], total: 51 });
    expect((await searchThreadsPage({ limit: 50, offset: 0 })).hasMore).toBe(true);
    stubFetch(200, { threads: [{ threadId: 't1' }], total: 1 });
    expect((await searchThreadsPage({ limit: 1, offset: 0 })).hasMore).toBe(false);
    stubFetch(200, { error: 'x' });
    await expect(searchThreadsPage({ limit: 50 })).rejects.toMatchObject({ code: 'INVALID_THREAD_LIST' });
  });
});
