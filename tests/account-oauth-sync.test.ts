import { mkdtempSync, rmSync } from 'node:fs';
import { IncomingMessage, type ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OAuthProviderId } from '../src/account-oauth.js';
import { AccountSyncCoordinator, type AccountSyncOutcome } from '../src/account-sync-coordinator.js';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/server.js';
import { SmartInboxEngine } from '../src/smart-inbox.js';
import { PushTokenStore } from '../src/push-notifications.js';

const vaultKey = 'a'.repeat(64);
const privateBody = 'private import body';
const graphDelta = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=private-link';
const active = new Set<QuantMailServerInstance>();
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'qm-import-'));
  vi.stubEnv('QUANTMAIL_DATA_DIR', directory);
  vi.stubEnv('QUANT_MAIL_VAULT_KEY', '');
  vi.stubEnv('QUANTMAIL_PUBLIC_ORIGIN', 'https://quantmail.in');
  for (const name of ['GOOGLE', 'MICROSOFT']) {
    vi.stubEnv(`${name}_OAUTH_CLIENT_ID`, 'test-application');
    vi.stubEnv(`${name}_OAUTH_CLIENT_SECRET`, 'private-client');
  }
});

async function stop(app: QuantMailServerInstance) {
  active.delete(app);
  // These requests run against the real listener in process, without binding a port.
  await app.close().catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ERR_SERVER_NOT_RUNNING') throw err;
  });
}

afterEach(async () => {
  for (const app of active) await stop(app);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function boot(accountFetch: typeof fetch, masterKey?: string) {
  const inbox = new SmartInboxEngine();
  const observer = vi.fn<() => void>();
  const install = inbox.setIngestObserver.bind(inbox);
  vi.spyOn(inbox, 'setIngestObserver').mockImplementation((callback) => install((event) => {
    observer();
    callback?.(event);
  }));
  const app = createQuantMailServer({ inbox, accountFetch, masterKey, dbPath: join(directory, 'mail.sqlite'),
    requireAuth: true, authSecret: 'test-only-linked-mail-server', quantId: false });
  active.add(app);
  const send = vi.spyOn(app.moxClient, 'sendMessage');
  const providerSend = vi.spyOn(app.accountSync, 'sendAccountMail');
  const owner = app.developerApi.createApiKey('owner', { name: 'import test' }).token;
  const other = app.developerApi.createApiKey('other', { name: 'isolation test' }).token;
  function request(path: string, method = 'GET', body?: unknown, token = owner) {
    const req = new IncomingMessage(new Socket());
    req.method = method;
    req.url = path;
    req.headers = { 'content-type': 'application/json', host: 'untrusted.test', ...(token ? { authorization: `Bearer ${token}` } : {}) };
    if (body !== undefined) req.push(Buffer.from(JSON.stringify(body)));
    req.push(null);
    return new Promise<Response>((resolve) => {
      let status = 0;
      let headers: Record<string, string> = {};
      let output = '';
      const res = {
        writeHead(code: number, fields: Record<string, string>) { status = code; headers = fields; },
        write(data: string) { output += data; },
        end() { resolve(new Response(output, { status, headers })); },
      } as unknown as ServerResponse;
      app.server.emit('request', req, res);
    });
  }
  async function start(provider: OAuthProviderId, client: 'mobile' | 'web' = 'web') {
    const res = await request(`/v1/accounts/oauth/${provider}/start`, 'POST', { ownerId: 'other', client, returnUrl: 'https://untrusted.test' });
    expect(res.status).toBe(200);
    const url = new URL(((await res.json()) as { authUrl: string }).authUrl);
    expect(url.searchParams.get('redirect_uri')).toBe(`https://quantmail.in/v1/accounts/oauth/${provider}/callback`);
    return `/v1/accounts/oauth/${provider}/callback?state=${encodeURIComponent(url.searchParams.get('state')!)}`;
  }
  async function callback(path: string, suffix = '&code=test-code') {
    const res = await request(path + suffix, 'GET', undefined, '');
    expect(res.status).toBe(302);
    return res.headers.get('location')!;
  }
  async function list() {
    const res = await request('/v1/accounts?ownerId=other');
    const body = (await res.json()) as { accounts: AccountSyncOutcome['account'][] };
    assertRedacted(body);
    return body.accounts;
  }
  async function threads(accountId: string) {
    const res = await request(`/v1/mail/threads?accountId=${accountId}&limit=100`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { threads: Array<{ subject: string; unread: boolean; messageCount: number }> }).threads;
  }
  async function sync(id: string, action = 'sync') {
    const res = await request(`/v1/accounts/${id}/${action}`, 'POST');
    const data = (await res.json()) as AccountSyncOutcome;
    assertRedacted(data);
    return { status: res.status, data };
  }
  return { app, other, observer, send, providerSend, request, start, callback, list, threads, sync };
}

function assertRedacted(data: unknown) {
  expect(/private-|private import body|ciphertextB64|ivHex|authTagHex|historyId|deltaToken|graph\.microsoft\.com|"messages"|"raw"|"sealed"/.test(JSON.stringify(data))).toBe(false);
}

function providerFixture(count = 1) {
  const state = { count, address: 'Linked@Example.test', rawStatus: 200, refreshStatus: 200, shortExpiry: false,
    rotation: 0, usedRotatedGrant: false, rawRequests: 0, historyReads: 0, deltaReads: 0, unexpected: 0 };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;
    if (path.endsWith('/token')) {
      const form = new URLSearchParams(String(init?.body));
      if (form.get('grant_type') === 'refresh_token') {
        if (state.refreshStatus !== 200) return new Response('private-provider', { status: state.refreshStatus });
        state.usedRotatedGrant = form.get('refresh_token') === 'private-rotated';
        state.rotation++;
        return Response.json({ access_token: 'private-new', refresh_token: 'private-rotated', expires_in: state.rotation === 1 ? 5 : 3600 });
      }
      return Response.json({ access_token: 'private-access', refresh_token: 'private-refresh', expires_in: state.shortExpiry ? 5 : 3600 });
    }
    if (path === '/oauth2/v3/userinfo' || path === '/v1.0/me') {
      return Response.json({ email: state.address, mail: state.address, name: 'Linked', displayName: 'Linked' });
    }
    if (path.endsWith('/profile')) return Response.json({ historyId: '123' });
    if (path.endsWith('/history')) {
      state.historyReads++;
      return Response.json({ historyId: '124', history: [{ messagesAdded: [{ message: { id: 'm0' } }] }] });
    }
    const messages = Array.from({ length: state.count }, (_, index) => ({ id: `m${index}`, isRead: index % 2 === 0 }));
    if (path.endsWith('/messages')) return Response.json({ messages });
    if (path.endsWith('/delta')) {
      if (url.href === graphDelta) state.deltaReads++;
      return Response.json({ value: url.href === graphDelta ? messages.slice(0, 1) : messages, '@odata.deltaLink': graphDelta });
    }
    const match = /\/messages\/m(\d+)(?:\/\$value)?$/.exec(path);
    if (match) {
      state.rawRequests++;
      if (state.rawStatus !== 200) return new Response('private-provider', { status: state.rawStatus });
      const i = Number(match[1]);
      const raw = [`From: sender${i}@example.test`, `Subject: Import ${i}`, ...(i ? [`Message-ID: <m${i}@example.test>`] : []),
        'To: linked@example.test', 'Date: Tue, 01 Dec 2026 10:00:00 +0000', '', privateBody].join('\r\n');
      return path.endsWith('/$value') ? new Response(raw) : Response.json({ raw: Buffer.from(raw).toString('base64url'),
        labelIds: i % 2 ? ['INBOX', 'UNREAD'] : ['INBOX'] });
    }
    state.unexpected++;
    throw new Error('Unexpected operation');
  };
  return { state, fetchImpl };
}

describe.each(['google', 'microsoft'] as const)('%s linked inbox', (provider) => {
  it('imports a bounded first batch, restores the tail, and deduplicates without any inbound side effects', async () => {
    const fixture = providerFixture(51);
    const first = boot(fixture.fetchImpl, vaultKey);
    const pushes = vi.spyOn(PushTokenStore.prototype, 'countForAccount');
    const mobile = provider === 'microsoft';
    const path = await first.start(provider, mobile ? 'mobile' : 'web');
    const location = await first.callback(path);
    const [account] = await first.list();
    expect(account).toMatchObject({ ownerId: 'owner', status: 'CONNECTED', email: 'linked@example.test',
      syncCursor: { syncedMessageCount: 50, hasMore: true } });
    const id = account!.accountId;
    expect(location).toBe(mobile ? `quantmail://accounts/oauth?provider=microsoft&status=connected&accountId=${id}` : `/?connected=google&accountId=${id}`);
    expect(await first.callback(path)).toBe('/?oauthError=INVALID_OAUTH_STATE');
    expect(fixture.state.rawRequests).toBe(50);
    const threads = await first.threads(id);
    expect(threads).toHaveLength(50);
    expect(threads.find((row) => row.subject === 'Import 0')?.unread).toBe(false);
    expect(threads.find((row) => row.subject === 'Import 1')?.unread).toBe(true);
    expect(first.observer).not.toHaveBeenCalled();
    expect(first.send).not.toHaveBeenCalled();
    expect(first.providerSend).not.toHaveBeenCalled();
    expect(pushes).not.toHaveBeenCalled();
    const row = first.app.sqliteStore!.getAccount(id)!;
    expect(row.encryptedCredentials).toHaveProperty('ciphertextB64');
    expect(JSON.stringify(row).includes('private-')).toBe(false);
    await stop(first.app);

    vi.stubEnv('QUANT_MAIL_VAULT_KEY', vaultKey);
    const second = boot(fixture.fetchImpl);
    expect((await second.threads(id)).length).toBe(50);
    expect(await second.sync(id, 'resume')).toMatchObject({ status: 200, data: { ok: true, accountId: id,
      status: 'CONNECTED', syncedCount: 1, ingested: 1, duplicates: 0, hasMore: false, syncResult: { syncedCount: 1 } } });
    expect(await second.sync(id)).toMatchObject({ status: 200, data: { ok: true, ingested: 0, duplicates: 1 } });
    expect(fixture.state.historyReads + fixture.state.deltaReads).toBe(1);
    expect(await second.threads(id)).toHaveLength(51);
    expect(second.observer).not.toHaveBeenCalled();
    expect(second.providerSend).not.toHaveBeenCalled();
    expect(fixture.state.unexpected).toBe(0);
  }, 20_000);

  it.each(['missing', 'wrong', 'fingerprint'])('requires reconnect after restart with %s key or legacy material and reuses the account ID', async (mode) => {
    const fixture = providerFixture();
    const first = boot(fixture.fetchImpl, mode === 'fingerprint' ? undefined : vaultKey);
    await first.callback(await first.start(provider));
    const id = (await first.list())[0]!.accountId;
    if (mode === 'fingerprint') expect(typeof first.app.sqliteStore!.getAccount(id)!.encryptedCredentials).toBe('string');
    await stop(first.app);
    const second = boot(fixture.fetchImpl, mode === 'missing' ? undefined : mode === 'wrong' ? 'b'.repeat(64) : vaultKey);
    expect(await second.list()).toMatchObject([{ accountId: id, status: 'NEEDS_REAUTH', needsReauth: true }]);
    for (const action of ['sync', 'resume']) {
      expect(await second.sync(id, action)).toMatchObject({ status: 409, data: { ok: false, error: { code: 'ACCOUNT_NEEDS_REAUTH' } } });
    }
    expect(fixture.state.rawRequests).toBe(1);
    fixture.state.address = 'linked@example.test';
    expect(await second.callback(await second.start(provider))).toBe(`/?connected=${provider}&accountId=${id}`);
    expect(await second.list()).toMatchObject([{ accountId: id, status: 'CONNECTED' }]);
    expect(await second.threads(id)).toMatchObject([{ messageCount: 1 }]);
    const pending = await second.start(provider);
    expect((await second.request(`/v1/accounts/${id}`, 'DELETE')).status).toBe(200);
    expect(await second.callback(pending)).toBe('/?oauthError=INVALID_OAUTH_STATE');
    assertRedacted(second.app.sqliteStore!.getAccount(id));
    expect((await second.sync(id, 'resume')).status).toBe(409);
    expect(await second.callback(await second.start(provider))).toBe(`/?connected=${provider}&accountId=${id}`);
  });

  it('retains a rotated refresh grant when the following message download fails, and maps revoked grants to 409', async () => {
    const fixture = providerFixture();
    fixture.state.shortExpiry = true;
    fixture.state.rawStatus = 503;
    const first = boot(fixture.fetchImpl, vaultKey);
    expect(await first.callback(await first.start(provider))).toBe('/?oauthError=OAUTH_INITIAL_SYNC_FAILED');
    const [account] = await first.list();
    expect(account).toMatchObject({ status: 'SYNC_ERROR', syncCursor: { syncedMessageCount: 0 } });
    await stop(first.app);
    fixture.state.rawStatus = 200;
    const second = boot(fixture.fetchImpl, vaultKey);
    expect((await second.list())[0]?.syncCursor.lastError).toBe(provider === 'google' ? 'GMAIL_MESSAGE_FETCH_FAILED' : 'GRAPH_MESSAGE_FETCH_FAILED');
    expect((await second.sync(account!.accountId)).status).toBe(200);
    expect(fixture.state.usedRotatedGrant).toBe(true);
    fixture.state.refreshStatus = 400;
    expect(await second.callback(await second.start(provider))).toBe('/?oauthError=ACCOUNT_NEEDS_REAUTH');
    expect(await second.sync(account!.accountId, 'resume')).toMatchObject({ status: 409,
      data: { ok: false, status: 'NEEDS_REAUTH', error: { code: 'ACCOUNT_NEEDS_REAUTH' } } });
  });
});

describe('account import contract', () => {
  it('authenticates starts, pins owners, consumes denial and refuses reserved addresses or unsafe redirects', async () => {
    const fixture = providerFixture();
    const server = boot(fixture.fetchImpl);
    const start = '/v1/accounts/oauth/google/start';
    expect((await server.request(start, 'POST', {}, '')).status).toBe(401);
    expect((await server.request(start, 'POST', { client: 'unknown' })).status).toBe(400);
    const denied = await server.start('google', 'mobile');
    expect(await server.callback(denied, '&error=private-provider&code=ignored')).toBe('quantmail://accounts/oauth?provider=google&status=error&code=OAUTH_DENIED');
    expect(await server.callback(denied)).toBe('/?oauthError=INVALID_OAUTH_STATE');
    fixture.state.address = 'reserved@quantmail.in';
    expect(await server.callback(await server.start('google'))).toBe('/?oauthError=LOCAL_DOMAIN_RESERVED');
    expect(await server.list()).toHaveLength(0);
    fixture.state.address = 'linked@example.test';
    await server.callback(await server.start('google'));
    const id = (await server.list())[0]!.accountId;
    for (const suffix of ['/sync', '/resume', '']) {
      const res = await server.request(`/v1/accounts/${id}${suffix}?ownerId=owner`, suffix ? 'POST' : 'DELETE', { ownerId: 'owner' }, server.other);
      expect([403, 404]).toContain(res.status);
    }
    expect(fixture.state.rawRequests).toBe(1);
    expect((await server.list())[0]?.status).toBe('CONNECTED');
    vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', '');
    expect((await server.request(start, 'POST')).status).toBe(503);
  });

  it('fails closed on a lost write, repairs a duplicate on retry, and never checkpoints a missing row', async () => {
    const fixture = providerFixture();
    const server = boot(fixture.fetchImpl, vaultKey);
    const store = server.app.sqliteStore!;
    const lost = vi.spyOn(store, 'upsertMessage').mockImplementation(() => undefined);
    expect(await server.callback(await server.start('google'))).toBe('/?oauthError=OAUTH_INITIAL_SYNC_FAILED');
    const [account] = await server.list();
    const id = account!.accountId;
    expect(account?.syncCursor).toMatchObject({ lastError: 'IMPORT_SAVE_FAILED', syncedMessageCount: 0 });
    expect(await server.sync(id)).toMatchObject({ status: 500, data: { ok: false, errors: ['IMPORT_SAVE_FAILED'] } });
    expect(fixture.state.historyReads).toBe(0);
    lost.mockRestore();
    expect(await server.sync(id, 'resume')).toMatchObject({ status: 200, data: { ingested: 0, duplicates: 1, status: 'CONNECTED' } });
    const thread = server.app.inbox.listThreads('owner')[0]!;
    expect(store.listMessagesByThread(thread.threadId)).toHaveLength(1);
    await stop(server.app);
    const restored = boot(fixture.fetchImpl, vaultKey);
    expect(await restored.threads(id)).toMatchObject([{ messageCount: 1, unread: false }]);
  });

  it('rejects cross-account vault material and never trusts a substituted plaintext checkpoint', async () => {
    const fixture = providerFixture();
    const first = boot(fixture.fetchImpl, vaultKey);
    await first.callback(await first.start('microsoft'));
    const store = first.app.sqliteStore!;
    const [row] = store.listAccounts('owner');
    store.upsertAccount({ ...row!, ownerId: 'other', accountId: 'different' });
    store.upsertAccount({ ...row!, syncCursor: { mailbox: 'inbox', deltaToken: graphDelta, syncedMessageCount: 500 } });
    await stop(first.app);
    const second = boot(fixture.fetchImpl, vaultKey);
    expect(second.app.accountSync.getAccount('different', 'other')).toMatchObject({ status: 'NEEDS_REAUTH', hasCredentials: false });
    expect((await second.list())[0]?.syncCursor.syncedMessageCount).toBe(0);
    expect((await second.sync(row!.accountId)).status).toBe(200);
    expect(fixture.state.deltaReads).toBe(0);
    expect(fixture.state.unexpected).toBe(0);
  });

  it('rolls back the in-memory checkpoint when its SQLite commit fails', async () => {
    const fixture = providerFixture();
    const server = boot(fixture.fetchImpl, vaultKey);
    await server.callback(await server.start('google'));
    const id = (await server.list())[0]!.accountId;
    const prior = server.app.accountSync.getAccount(id)!.syncCursor;
    vi.spyOn(server.app.sqliteStore!, 'upsertAccount').mockImplementationOnce(() => { throw new Error('private-store'); });
    expect(await server.sync(id)).toMatchObject({ status: 500, data: { ok: false, errors: ['ACCOUNT_SAVE_FAILED'] } });
    expect(server.app.accountSync.getAccount(id)?.syncCursor).toMatchObject({ historyId: prior.historyId,
      lastSyncedAt: prior.lastSyncedAt, syncedMessageCount: prior.syncedMessageCount });
    await stop(server.app);
    const restored = boot(fixture.fetchImpl, vaultKey);
    expect(restored.app.accountSync.getAccount(id)?.syncCursor.historyId).toBe(prior.historyId);
    expect(await restored.sync(id)).toMatchObject({ status: 200, data: { status: 'CONNECTED', duplicates: 1 } });
  });

  it('does not claim success or leave a new account in memory if the link write fails', async () => {
    const fixture = providerFixture();
    const server = boot(fixture.fetchImpl, vaultKey);
    vi.spyOn(server.app.sqliteStore!, 'upsertAccount').mockImplementationOnce(() => { throw new Error('private-store'); });
    expect(await server.callback(await server.start('google'))).toBe('/?oauthError=ACCOUNT_SAVE_FAILED');
    expect(await server.list()).toHaveLength(0);
    expect(fixture.state.rawRequests).toBe(0);
  });

  it('shares first import, sync and resume, rejects a stale result after disconnect and never commits stale mail', async () => {
    const fixture = providerFixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const fetching = new Promise<void>((resolve) => { entered = resolve; });
    const server = boot(async (input, init) => {
      if (String(input).includes('?format=raw')) { entered(); await gate; }
      return fixture.fetchImpl(input, init);
    }, vaultKey);
    const original = AccountSyncCoordinator.prototype.run;
    let joined!: () => void;
    const ready = new Promise<void>((resolve) => { joined = resolve; });
    let calls = 0;
    const runs = vi.spyOn(AccountSyncCoordinator.prototype, 'run').mockImplementation(function (this: AccountSyncCoordinator, ...args) {
      const flight = original.apply(this, args);
      if (++calls === 3) joined();
      return flight;
    });
    const first = server.callback(await server.start('google'));
    await fetching;
    const id = (await server.list())[0]!.accountId;
    const sync = server.sync(id);
    const resume = server.sync(id, 'resume');
    await ready;
    expect(runs.mock.results[0]?.value === runs.mock.results[1]?.value && runs.mock.results[1]?.value === runs.mock.results[2]?.value).toBe(true);
    await server.request(`/v1/accounts/${id}`, 'DELETE');
    release();
    expect(await first).toBe('/?oauthError=OAUTH_INITIAL_SYNC_FAILED');
    expect((await sync).status).toBe(409);
    expect((await resume).status).toBe(409);
    expect(fixture.state.rawRequests).toBe(1);
    expect(await server.threads(id)).toHaveLength(0);
    expect((await server.list())[0]?.status).toBe('DISCONNECTED');
    assertRedacted(server.app.sqliteStore!.getAccount(id));
  });

  it('ignores client OAuth cursors, maps provider 401 to 409, and cannot suppress observers over HTTP', async () => {
    const fixture = providerFixture();
    const server = boot(fixture.fetchImpl, vaultKey);
    const linked = await server.request('/v1/accounts', 'POST', { provider: 'OUTLOOK_GRAPH', ownerId: 'other',
      email: 'linked@example.test', credentials: { accessToken: 'private-access' }, initialCursor: { deltaToken: 'https://untrusted.test' } });
    expect(linked.status).toBe(201);
    assertRedacted(await linked.json());
    const id = (await server.list())[0]!.accountId;
    fixture.state.rawStatus = 401;
    expect(await server.sync(id)).toMatchObject({ status: 409, data: { status: 'NEEDS_REAUTH', error: { code: 'ACCOUNT_NEEDS_REAUTH' } } });
    expect(fixture.state.unexpected).toBe(0);
    const ingest = await server.request('/v1/mail/ingest', 'POST', { accountId: id, from: 'source@example.test',
      to: ['linked@example.test'], subject: 'ordinary delivery', suppressObserver: true });
    expect(ingest.status).toBe(201);
    expect(server.observer).toHaveBeenCalledTimes(1);
  });
});
