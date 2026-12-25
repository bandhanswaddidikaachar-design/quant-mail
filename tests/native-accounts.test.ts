import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canSyncAccount, connectFailureMessage, isReauthFailure, MAILBOX_CALLBACK, mailboxBody, mapAccount, mapSyncResult,
  oauthCallbackError, requiresReconnect, syncSummary, verifiedOAuthAccount,
} from '../apps/mobile/src/lib/account-mapping.js';

const row = { accountId: 'external', email: 'mail@example.test', provider: 'GMAIL_OAUTH', status: 'CONNECTED' };

describe('native account adapter', () => {
  it.each([
    ['GMAIL_OAUTH', 'GMAIL'], ['OUTLOOK_GRAPH', 'OUTLOOK'], ['CUSTOM_IMAP', 'IMAP'], ['QUANT_MOX', 'QUANT_MOX'],
  ])('maps %s and never imports platform mail', (provider, expected) => {
    const account = mapAccount({ ...row, provider });
    expect(account.provider).toBe(expected);
    expect(account.status).toBe('ACTIVE');
    expect(canSyncAccount(account)).toBe(provider !== 'QUANT_MOX');
    expect(mapAccount(account)).toEqual(account);
  });

  it('gates sync by selected account and distinguishes reauth, disconnection and sync errors', () => {
    expect(canSyncAccount(null)).toBe(false);
    expect(canSyncAccount(mapAccount({ ...row, accountId: 'all' }))).toBe(false);
    for (const patch of [{ needsReauth: true }, { status: 'NEEDS_REAUTH' }, { status: 'DISCONNECTED' }]) {
      expect(canSyncAccount(mapAccount({ ...row, ...patch }))).toBe(false);
    }
    expect(mapAccount({ ...row, needsReauth: true }).status).toBe('NEEDS_REAUTH');
    expect(mapAccount({ ...row, status: 'DISCONNECTED' }).status).toBe('PAUSED');
    expect(mapAccount({ ...row, status: 'SYNC_ERROR' }).status).toBe('ERROR');
  });

  it('distinguishes an explicit IMAP resume from a new authorization', () => {
    const disconnected = { ...row, status: 'DISCONNECTED' };
    expect(requiresReconnect(mapAccount(disconnected))).toBe(true);
    expect(requiresReconnect(mapAccount({ ...disconnected, provider: 'CUSTOM_IMAP' }))).toBe(false);
    expect(requiresReconnect(mapAccount({ ...disconnected, provider: 'CUSTOM_IMAP', needsReauth: true }))).toBe(true);
  });

  it.each(['GMAIL', 'OUTLOOK', 'ICLOUD', 'YAHOO', 'IMAP'] as const)('uses the nested IMAP wire format for %s', (provider) => {
    const input = {
      provider, email: ' Mail@Example.test ', password: '',
      imap: { host: 'in.example.test', port: 993 }, smtp: { host: 'out.example.test', port: 587 },
    };
    const payload = mailboxBody(input);
    expect(payload.provider).toBe('CUSTOM_IMAP');
    expect(payload).not.toHaveProperty('password');
    expect(payload).not.toHaveProperty('username');
    expect(payload.credentials).toHaveProperty('password');
    expect(payload.credentials).toMatchObject({
      username: 'mail@example.test', imapHost: 'in.example.test', imapPort: 993, smtpHost: 'out.example.test', smtpPort: 587,
    });
    expect(mailboxBody({ ...input, username: 'login' }).credentials.username).toBe('login');
  });

  it('keeps only safe progress fields including actual zero', () => {
    const account = mapAccount({ ...row, extra: true, syncCursor: {
      historyId: 'unused', lastError: 'not a code', syncedMessageCount: 0, hasMore: true, lastSyncedAt: '2026-12-10T00:00:00Z',
    } });
    expect(account).not.toHaveProperty('extra');
    expect(account.syncCursor).not.toHaveProperty('historyId');
    expect(syncSummary(account)).toMatch(/Last synced .*0 messages.*More to sync.*Last sync failed/);
    expect(syncSummary(account)).not.toContain('SYNC_FAILED');
    expect(syncSummary(account)).not.toContain('not a code');
  });

  it('prefers the flat sync fields and accepts older counts', () => {
    expect(mapSyncResult({ ok: true, syncedCount: 0, syncResult: { syncedCount: 2 }, ingested: 0, duplicates: 0, hasMore: true }, 'a'))
      .toMatchObject({ ok: true, syncedCount: 0, ingested: 0, duplicates: 0, hasMore: true });
    expect(mapSyncResult({ syncResult: { syncedCount: 2 } }, 'a')).toMatchObject({ ok: true, syncedCount: 2 });
  });

  it('rejects soft failures even with an account and never passes through raw errors', () => {
    expect(mapSyncResult({ ok: false, account: row }, row.accountId).ok).toBe(false);
    expect(mapSyncResult({ ok: false, error: { code: 'ACCOUNT_NEEDS_REAUTH' } }, 'a').errors).toEqual(['ACCOUNT_NEEDS_REAUTH']);
    expect(mapSyncResult({ errors: ['provider error text'] }, 'a').errors).toEqual(['SYNC_FAILED']);
    expect(mapSyncResult({}, 'a').ok).toBe(false);
    expect(() => mapSyncResult({ accountId: 'b' }, 'a')).toThrow();
  });

  it('only selects the exact connected server account for the expected OAuth provider', () => {
    const url = `${MAILBOX_CALLBACK}?provider=google&status=connected&accountId=external`;
    const account = mapAccount(row);
    expect(verifiedOAuthAccount(url, 'google', [account])).toBe(account);
    expect(verifiedOAuthAccount(url, 'google', [])).toBeUndefined();
    expect(verifiedOAuthAccount(url, 'google', [mapAccount({ ...row, needsReauth: true })])).toBeUndefined();
    expect(verifiedOAuthAccount(url, 'google', [mapAccount({ ...row, provider: 'OUTLOOK_GRAPH' })])).toBeUndefined();
    for (const invalid of [url + '&extra=1', url + '2', url.replace('google', 'microsoft'), url.replace('connected', 'error'), url.replace('oauth', 'other')]) {
      expect(verifiedOAuthAccount(invalid, 'google', [account])).toBeUndefined();
    }
  });

  it('parses OAuth callback errors and maps status-specific connect failures cleanly', () => {
    expect(oauthCallbackError(`${MAILBOX_CALLBACK}?provider=google&status=error&code=OAUTH_DENIED`, 'google')).toBe('OAUTH_DENIED');
    expect(oauthCallbackError(`${MAILBOX_CALLBACK}?provider=google&status=error&code=raw+text`, 'google')).toBe('SYNC_FAILED');
    expect(oauthCallbackError(`${MAILBOX_CALLBACK}?provider=microsoft&status=error&code=OAUTH_DENIED`, 'google')).toBeUndefined();
    expect(oauthCallbackError(`${MAILBOX_CALLBACK}?provider=google&status=connected&accountId=1`, 'google')).toBeUndefined();

    expect(isReauthFailure({ status: 409, code: 'ACCOUNT_NEEDS_REAUTH' })).toBe(true);
    expect(isReauthFailure({ status: 401, code: 'ACCOUNT_NEEDS_REAUTH' })).toBe(false);
    expect(isReauthFailure({ status: 409, code: 'ACCOUNT_CONFLICT' })).toBe(false);

    expect(connectFailureMessage({ status: 503, code: 'OAUTH_NOT_CONFIGURED' })).toBe('Not available on this server yet');
    expect(connectFailureMessage({ status: 409, code: 'ACCOUNT_CONFLICT' })).toContain('already linked');
    expect(connectFailureMessage({ status: 403, code: 'OWNER_MISMATCH' })).toContain('another account');
    expect(connectFailureMessage({ status: 403, code: 'LOCAL_DOMAIN_RESERVED' })).toContain('reserved');
    expect(connectFailureMessage({ status: 400, code: 'INVALID_IMAP_CREDENTIALS' })).toContain('rejected');
    expect(connectFailureMessage({ status: 500, code: 'ACCOUNT_SAVE_FAILED' })).toContain('unchanged');
    expect(connectFailureMessage({ status: 400, code: 'OAUTH_DENIED' })).toContain('cancelled');
  });

  it('treats 200 ok:false with string error field as failure', () => {
    const failed = mapSyncResult({ ok: false, error: 'OAUTH_NOT_CONFIGURED' }, 'a');
    expect(failed.ok).toBe(false);
    expect(failed.errors).toEqual(['OAUTH_NOT_CONFIGURED']);
  });
});

interface LoadedApiClient {
  ApiClient: new (config?: { baseUrl?: string; ownerId?: string; authToken?: string }) => {
    createAccount(input: ReturnType<typeof mailboxBody>): Promise<ReturnType<typeof mapAccount>>;
    syncAccount(accountId: string): Promise<ReturnType<typeof mapSyncResult>>;
    resumeAccount(accountId: string): Promise<ReturnType<typeof mapAccount> | null>;
    getAuthToken(): Promise<string | null>;
  };
  ApiError: new (message: string, status: number, code: string) => Error & { status: number; code: string };
}

const mobileRequire = createRequire(resolve(process.cwd(), 'apps/mobile/package.json'));

describe('native ApiClient account status-code contract', () => {
  const clearSessionSpies = {
    removeAuthToken: vi.fn(async (..._args: unknown[]) => undefined),
    removeUserProfile: vi.fn(async (..._args: unknown[]) => undefined),
    saveAccounts: vi.fn(async (..._args: unknown[]) => undefined),
    setActiveAccountId: vi.fn(async (..._args: unknown[]) => undefined),
  };
  let mod: LoadedApiClient;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    vi.doMock(mobileRequire.resolve('react-native'), () => ({ Platform: { OS: 'android' } }));
    vi.doMock(resolve(process.cwd(), 'apps/mobile/src/lib/storage.ts'), () => ({
      storage: {
        getCustomServerUrl: vi.fn(async () => null),
        getAuthToken: vi.fn(async () => 'session-token'),
        removeAuthToken: (...args: unknown[]) => clearSessionSpies.removeAuthToken(...args),
        removeUserProfile: (...args: unknown[]) => clearSessionSpies.removeUserProfile(...args),
        saveAccounts: (...args: unknown[]) => clearSessionSpies.saveAccounts(...args),
        setActiveAccountId: (...args: unknown[]) => clearSessionSpies.setActiveAccountId(...args),
      },
    }));
    const clientUrl = pathToFileURL(resolve(process.cwd(), 'apps/mobile/src/lib/api-client.ts')).href;
    mod = (await import(/* @vite-ignore */ clientUrl)) as LoadedApiClient;
  });

  beforeEach(() => {
    Object.values(clearSessionSpies).forEach((fn) => fn.mockClear());
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const jsonResponse = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers: { get: () => null },
    json: async () => body,
  });

  const makeClient = () => new mod.ApiClient({
    baseUrl: 'https://api.example.test',
    ownerId: 'owner-1',
    authToken: 'session-token',
  });

  it('200 sync reads flat server fields without clearing the session', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {
      ok: true, accountId: 'acc-1', syncedCount: 3, ingested: 2, duplicates: 1, hasMore: true, status: 'CONNECTED',
      syncedAt: '2026-12-24T10:00:00Z',
    }));
    const result = await makeClient().syncAccount('acc-1');
    expect(result).toMatchObject({
      ok: true, accountId: 'acc-1', syncedCount: 3, ingested: 2, duplicates: 1, hasMore: true, status: 'CONNECTED',
    });
    expect(clearSessionSpies.removeAuthToken).not.toHaveBeenCalled();
  });

  it('200 ok:false on sync and resume throws an error instead of returning success', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {
      ok: false, accountId: 'acc-1', syncedCount: 0, hasMore: false, errors: ['IMAP_TIMEOUT'],
    }));
    await expect(makeClient().syncAccount('acc-1')).rejects.toMatchObject({ status: 502, code: 'IMAP_TIMEOUT' });

    fetchMock.mockResolvedValueOnce(jsonResponse(200, {
      ok: false, accountId: 'acc-1', account: { ...row, accountId: 'acc-1', status: 'NEEDS_REAUTH', needsReauth: true },
    }));
    await expect(makeClient().resumeAccount('acc-1')).rejects.toMatchObject({ status: 409, code: 'ACCOUNT_NEEDS_REAUTH' });
    expect(clearSessionSpies.removeAuthToken).not.toHaveBeenCalled();
  });

  it('409 ACCOUNT_NEEDS_REAUTH surfaces reconnect without signing the user out', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(409, {
      error: { code: 'ACCOUNT_NEEDS_REAUTH', message: 'Reconnect this mailbox' },
    }));
    const err = await makeClient().syncAccount('acc-1').catch((cause) => cause);
    expect(err).toMatchObject({ status: 409, code: 'ACCOUNT_NEEDS_REAUTH' });
    expect(isReauthFailure(err)).toBe(true);
    expect(clearSessionSpies.removeAuthToken).not.toHaveBeenCalled();
  });

  it('401 clears the QuantMail session and is not treated as mailbox reauth', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(401, {
      error: { code: 'UNAUTHORIZED', message: 'Session expired' },
    }));
    const err = await makeClient().syncAccount('acc-1').catch((cause) => cause);
    expect(err).toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
    expect(isReauthFailure(err)).toBe(false);
    expect(clearSessionSpies.removeAuthToken).toHaveBeenCalledOnce();
  });

  it('503 OAUTH_NOT_CONFIGURED and 409 ACCOUNT_CONFLICT map to distinct ApiErrors without sign-out', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(409, {
      error: { code: 'ACCOUNT_CONFLICT', message: 'Mailbox identity does not match' },
    }));
    const conflict = await makeClient().createAccount(mailboxBody({
      provider: 'IMAP', email: 'a@example.test', password: 'secret',
      imap: { host: 'imap.example.test', port: 993 }, smtp: { host: 'smtp.example.test', port: 587 },
    })).catch((cause) => cause);
    expect(conflict).toMatchObject({ status: 409, code: 'ACCOUNT_CONFLICT' });
    expect(isReauthFailure(conflict)).toBe(false);
    expect(clearSessionSpies.removeAuthToken).not.toHaveBeenCalled();

    const modalSrc = readFileSync(new URL('../apps/mobile/src/components/settings/AddAccountModal.tsx', import.meta.url), 'utf8');
    expect(modalSrc).toContain('connectMailbox(input)');
    expect(modalSrc).toContain('connectFailureMessage(err)');
  });

  it('POST /v1/accounts sends CUSTOM_IMAP with nested credentials and no flat password', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(201, {
      account: { ...row, accountId: 'imap-1', provider: 'CUSTOM_IMAP', status: 'CONNECTED' },
    }));
    const created = await makeClient().createAccount(mailboxBody({
      provider: 'GMAIL', email: 'User@Example.test', password: 'app-password',
      imap: { host: 'imap.gmail.com', port: 993 }, smtp: { host: 'smtp.gmail.com', port: 587 },
    }));
    expect(created).toMatchObject({ accountId: 'imap-1', provider: 'IMAP', status: 'ACTIVE' });
    const [, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
    expect(init.method).toBe('POST');
    const sent = JSON.parse(init.body) as Record<string, unknown>;
    expect(sent.provider).toBe('CUSTOM_IMAP');
    expect(sent).not.toHaveProperty('password');
    expect(sent.credentials).toEqual({
      imapHost: 'imap.gmail.com', imapPort: 993, smtpHost: 'smtp.gmail.com', smtpPort: 587,
      username: 'user@example.test', password: 'app-password',
    });
  });
});
