import { mkdtempSync, rmSync } from 'node:fs';
import { IncomingMessage, type ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MultiAccountSyncEngine, type AccountCredentials } from '../src/multi-account-sync.js';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/server.js';
import { SqliteMailStore } from '../src/sqlite-store.js';

const OLD: AccountCredentials = { imapHost: 'imap.example.test', smtpHost: 'smtp.example.test', username: 'alice@example.test', password: 'old-pass' };
const NEW: AccountCredentials = { ...OLD, password: 'new-pass' };
const active = new Set<QuantMailServerInstance>();
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'qm-imap-replace-'));
  vi.stubEnv('QUANTMAIL_DATA_DIR', directory);
  vi.stubEnv('QUANT_MAIL_VAULT_KEY', '');
});

afterEach(async () => {
  for (const app of active) await app.close().catch(() => undefined);
  active.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function engine() {
  return new MultiAccountSyncEngine({
    masterKey: 'b'.repeat(64),
    fetchImpl: async () => { throw new Error('network disabled'); },
  });
}

const imap = (credentials = OLD, extra: Record<string, unknown> = {}) =>
  ({ ownerId: 'owner', provider: 'CUSTOM_IMAP' as const, email: 'Alice@Example.test', credentials, ...extra });

describe('MultiAccountSyncEngine.linkAccount for CUSTOM_IMAP', () => {
  it('replaces credentials in place, keeping accountId, aliases and the cursor for the same login', () => {
    const sync = engine();
    const first = sync.linkAccount(imap(OLD, { aliases: [{ email: 'a2@example.test' }] }), []);
    sync.updateSyncCursor(first.accountId, 'owner', { uidValidity: 7, lastUid: 42 });
    sync.updateAccountStatus(first.accountId, 'owner', 'SYNC_ERROR', 'AUTH failed');

    const replaced = sync.linkAccount(imap(NEW, { accountId: first.accountId }), []);
    expect(replaced.accountId).toBe(first.accountId);
    expect(replaced.status).toBe('CONNECTED');
    expect(replaced.aliases.map((a) => a.email)).toEqual(['a2@example.test']);
    expect(replaced.syncCursor).toMatchObject({ uidValidity: 7, lastUid: 42, lastError: null });
    expect(sync.decryptAccountCredentials(first.accountId, 'owner').password).toBe('new-pass');
    expect(sync.listAccounts('owner')).toHaveLength(1);
  });

  it('starts a full resync when the server or username changes', () => {
    const sync = engine();
    const first = sync.linkAccount(imap(), []);
    sync.updateSyncCursor(first.accountId, 'owner', { uidValidity: 7, lastUid: 42 });
    const moved = sync.linkAccount(imap({ ...NEW, imapHost: 'imap.other.test' }), []);
    expect(moved.accountId).toBe(first.accountId);
    expect(moved.syncCursor).toMatchObject({ requiresFullResync: true });
    expect(moved.syncCursor.lastUid).toBeUndefined();
  });

  it('rejects owner mismatch, identity mismatch and invalid credentials without changing the account', () => {
    const sync = engine();
    const first = sync.linkAccount(imap(), []);
    const other = sync.linkAccount({ ...imap(), email: 'bob@example.test' }, []);
    expect(() => sync.linkAccount({ ...imap(NEW), ownerId: 'intruder', accountId: first.accountId }, []))
      .toThrowError(expect.objectContaining({ code: 'OWNER_MISMATCH', statusCode: 403 }));
    expect(() => sync.linkAccount(imap(NEW, { accountId: other.accountId }), []))
      .toThrowError(expect.objectContaining({ code: 'ACCOUNT_CONFLICT', statusCode: 409 }));
    expect(() => sync.linkAccount(imap(NEW, { accountId: 'acc_stale_unknown' }), []))
      .toThrowError(expect.objectContaining({ code: 'ACCOUNT_CONFLICT', statusCode: 409 }));
    expect(() => sync.linkAccount({ ...imap(), provider: 'QUANT_MOX', credentials: { moxApiKey: 'k' } }, []))
      .toThrowError(expect.objectContaining({ code: 'ACCOUNT_CONFLICT' }));
    expect(() => sync.linkAccount(imap({ ...NEW, password: '' }), []))
      .toThrowError(expect.objectContaining({ code: 'INVALID_IMAP_CREDENTIALS' }));
    expect(sync.decryptAccountCredentials(first.accountId, 'owner').password).toBe('old-pass');
    // Another owner linking the same external address gets a separate mailbox, and may supply a custom id on creation.
    const intruderCreated = sync.linkAccount({ ...imap(NEW), ownerId: 'intruder', accountId: 'acc_custom_new' }, []);
    expect(intruderCreated.accountId).toBe('acc_custom_new');
    expect(intruderCreated.accountId).not.toBe(first.accountId);
  });

  it('keeps the old credentials when the save hook fails', () => {
    const sync = engine();
    const first = sync.linkAccount(imap(), []);
    sync.setAccountPersistence(() => { throw new Error('disk full'); });
    expect(() => sync.linkAccount(imap(NEW), [])).toThrow('disk full');
    expect(sync.decryptAccountCredentials(first.accountId, 'owner').password).toBe('old-pass');
    expect(sync.listAccounts('owner')).toHaveLength(1);
  });
});

describe('SqliteMailStore.upsertAccount', () => {
  it('reports a second accountId for the same owner and address as ACCOUNT_CONFLICT', () => {
    const store = new SqliteMailStore({ path: join(directory, 'store.sqlite') });
    const row = { accountId: 'acc_1', ownerId: 'owner', provider: 'CUSTOM_IMAP', email: 'alice@example.test', displayName: 'Alice',
      encryptedCredentials: 'fingerprint', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' };
    store.upsertAccount(row);
    expect(() => store.upsertAccount({ ...row, accountId: 'acc_2' })).toThrowError(expect.objectContaining({ code: 'ACCOUNT_CONFLICT' }));
    expect(() => store.upsertAccount({ ...row, ownerId: 'other' })).toThrowError(expect.objectContaining({ code: 'ACCOUNT_CONFLICT' }));
    store.upsertAccount({ ...row, displayName: 'Alice 2', status: 'CONNECTED' });
    expect(store.getAccount('acc_1')?.displayName).toBe('Alice 2');
    store.close();
  });
});

describe('POST /v1/accounts CUSTOM_IMAP replacement', { timeout: 30_000 }, () => {
  function boot() {
    const app = createQuantMailServer({ dbPath: join(directory, 'mail.sqlite'), requireAuth: true,
      authSecret: 'test-only-imap-replace-server', quantId: false });
    active.add(app);
    const owner = app.developerApi.createApiKey('owner', { name: 'imap test' }).token;
    const other = app.developerApi.createApiKey('other', { name: 'imap intruder' }).token;
    async function post(body: unknown, token = owner) {
      const req = new IncomingMessage(new Socket());
      req.method = 'POST';
      req.url = '/v1/accounts';
      req.headers = { 'content-type': 'application/json', host: 'local.test', authorization: `Bearer ${token}` };
      req.push(Buffer.from(JSON.stringify(body)));
      req.push(null);
      const res = await new Promise<Response>((resolve) => {
        let status = 0;
        let output = '';
        const out = {
          writeHead(code: number) { status = code; },
          write(data: string) { output += data; },
          end(data?: string) { resolve(new Response(output + (data ?? ''), { status })); },
        } as unknown as ServerResponse;
        app.server.emit('request', req, out);
      });
      const data = (await res.json()) as { account?: { accountId: string; status: string; needsReauth?: boolean }; error?: { code: string } };
      expect(JSON.stringify(data)).not.toMatch(/old-pass|new-pass|ciphertext/);
      return { status: res.status, data };
    }
    return { app, owner, other, post };
  }

  it('replaces in place, persists, survives a restart and rejects owner mismatch and reserved addresses', async () => {
    const server = boot();
    const body = { provider: 'CUSTOM_IMAP', email: 'alice@example.test', credentials: OLD };
    const created = await server.post(body);
    expect(created.status).toBe(201);
    const id = created.data.account!.accountId;

    const replaced = await server.post({ ...body, accountId: id, credentials: NEW });
    expect(replaced).toMatchObject({ status: 201, data: { account: { accountId: id, status: 'CONNECTED' } } });
    expect(server.app.accountSync.decryptAccountCredentials(id, 'owner').password).toBe('new-pass');
    expect(server.app.sqliteStore!.listAccounts('owner').map((row) => row.accountId)).toEqual([id]);

    const intruder = await server.post({ ...body, accountId: id, credentials: NEW }, server.other);
    expect(intruder).toMatchObject({ status: 403, data: { error: { code: 'OWNER_MISMATCH' } } });
    const reserved = await server.post({ ...body, email: 'postmaster@quantmail.in', credentials: NEW });
    expect(reserved).toMatchObject({ status: 403, data: { error: { code: 'LOCAL_DOMAIN_RESERVED' } } });

    // After a restart IMAP passwords are not restored; reconnecting must reuse the same row.
    // In-process requests never bind a port, so close() reports ERR_SERVER_NOT_RUNNING.
    await server.app.close().catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ERR_SERVER_NOT_RUNNING') throw err;
    });
    active.delete(server.app);
    const restarted = boot();
    const again = await restarted.post({ ...body, credentials: NEW });
    expect(again).toMatchObject({ status: 201, data: { account: { accountId: id, status: 'CONNECTED' } } });
    expect(restarted.app.sqliteStore!.getAccount(id)?.status).toBe('CONNECTED');
  });

  it('surfaces a failed save as 500 ACCOUNT_SAVE_FAILED and keeps the old credentials', async () => {
    const server = boot();
    const body = { provider: 'CUSTOM_IMAP', email: 'alice@example.test', credentials: OLD };
    const id = (await server.post(body)).data.account!.accountId;
    vi.spyOn(server.app.sqliteStore!, 'upsertAccount').mockImplementationOnce(() => { throw new Error('disk full'); });
    const failed = await server.post({ ...body, credentials: NEW });
    expect(failed).toMatchObject({ status: 500, data: { error: { code: 'ACCOUNT_SAVE_FAILED' } } });
    expect(server.app.accountSync.decryptAccountCredentials(id, 'owner').password).toBe('old-pass');
  });
});
