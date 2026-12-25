import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  connectAccount,
  getSessionToken,
  replaceImapCredentials,
  resumeAccount as resumeAccountSync,
  setOwnerId,
  setSessionToken,
  syncAccount,
  UNAUTHORIZED_EVENT,
} from './api';
import { accountErrorMessage, isProviderReauthCode, syncFailureText } from './account-errors';
import { resumeAccount, syncAccount as settingsSyncAccount } from './api-settings';
import { syncFailure } from './mail-refresh';

function stubFetch(status: number, body: unknown) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function stubWindow() {
  const store = new Map<string, string>();
  const events: string[] = [];
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
    dispatchEvent: (event: Event) => {
      events.push(event.type);
      return true;
    },
  });
  return { events };
}

const IMAP_CREDENTIALS = {
  imapHost: 'imap.example.com',
  imapPort: 993,
  smtpHost: 'smtp.example.com',
  smtpPort: 587,
  username: 'me@example.com',
  password: 'app-password',
};

describe('account status codes', () => {
  let win: { events: string[] };
  beforeEach(() => {
    win = stubWindow();
    setOwnerId('o1');
    setSessionToken('session-token');
  });
  afterEach(() => vi.unstubAllGlobals());

  it('401 about the QuantMail session clears the session and fires the unauthorized event', async () => {
    stubFetch(401, { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    await expect(syncAccount('a1')).rejects.toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
    expect(getSessionToken()).toBeNull();
    expect(win.events).toContain(UNAUTHORIZED_EVENT);
  });

  it('409 ACCOUNT_NEEDS_REAUTH asks to reconnect and keeps the session', async () => {
    stubFetch(409, { error: { code: 'ACCOUNT_NEEDS_REAUTH', message: 'Reconnect this mailbox' } });
    const error = await syncAccount('a1').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, code: 'ACCOUNT_NEEDS_REAUTH' });
    expect(getSessionToken()).toBe('session-token');
    expect(win.events).not.toContain(UNAUTHORIZED_EVENT);
    expect(syncFailure(error)).toContain('Reconnect');
  });

  it('a provider refresh 401 (OAUTH_REFRESH_*) is a reconnect, not a sign-out', async () => {
    stubFetch(401, { error: { code: 'OAUTH_REFRESH_FAILED', message: 'Provider said no' } });
    const error = await syncAccount('a1').catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: 'ACCOUNT_NEEDS_REAUTH' });
    expect(getSessionToken()).toBe('session-token');
    expect(win.events).not.toContain(UNAUTHORIZED_EVENT);
  });

  it('200 with ok:false is an error carrying the server reason', async () => {
    stubFetch(200, { ok: false, error: { code: 'PROVIDER_TIMEOUT', message: 'Mailbox sync failed' }, syncError: 'PROVIDER_TIMEOUT' });
    const error = await syncAccount('a1').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: 'SYNC_FAILED', message: syncFailureText('PROVIDER_TIMEOUT') });
    expect(syncFailure(error)).toBe(syncFailureText('PROVIDER_TIMEOUT'));
    expect(syncFailure(error)).toContain('did not answer in time');
  });

  it('200 with ok:false and a reauth code is a reconnect', async () => {
    stubFetch(200, { ok: false, error: { code: 'ACCOUNT_NEEDS_REAUTH' }, status: 'CONNECTED' });
    await expect(syncAccount('a1')).rejects.toMatchObject({ code: 'ACCOUNT_NEEDS_REAUTH', status: 409 });
  });

  it('reads the flat sync fields the server sends', async () => {
    const fetchMock = stubFetch(200, {
      ok: true,
      accountId: 'a1',
      status: 'CONNECTED',
      syncedCount: 5,
      ingested: 3,
      duplicates: 2,
      hasMore: true,
      syncedAt: '2026-12-24T10:00:00Z',
    });
    const result = await syncAccount('a1');
    expect(result).toEqual({
      accountId: 'a1',
      syncedCount: 5,
      ingested: 3,
      duplicates: 2,
      hasMore: true,
      syncedAt: '2026-12-24T10:00:00Z',
    });
    expect(String(fetchMock.mock.calls[0][0])).toContain('/v1/accounts/a1/sync');
  });

  it('settings sync and resume surface ok:false and 409 too', async () => {
    stubFetch(200, { ok: false, syncError: 'SYNC_FAILED' });
    await expect(settingsSyncAccount('a1')).rejects.toMatchObject({ code: 'SYNC_FAILED' });
    await expect(resumeAccount('a1')).rejects.toMatchObject({ code: 'SYNC_FAILED' });
    stubFetch(409, { error: { code: 'ACCOUNT_NEEDS_REAUTH', message: 'Reconnect this mailbox' } });
    await expect(settingsSyncAccount('a1')).rejects.toMatchObject({ code: 'ACCOUNT_NEEDS_REAUTH' });
    stubFetch(200, { ok: true, ingested: 2, account: { accountId: 'a1' } });
    await expect(resumeAccount('a1')).resolves.toMatchObject({ ingested: 2 });
    stubFetch(200, { ok: true, accountId: 'a1', status: 'CONNECTED', syncedCount: 1 });
    await expect(resumeAccountSync('a1')).resolves.toMatchObject({ syncedCount: 1 });
  });
});

describe('CUSTOM_IMAP connect and in-place replacement', () => {
  beforeEach(() => {
    stubWindow();
    setOwnerId('o1');
    setSessionToken('session-token');
  });
  afterEach(() => vi.unstubAllGlobals());

  function sentBody(fetchMock: ReturnType<typeof stubFetch>): Record<string, unknown> {
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    return JSON.parse(String(init.body));
  }

  it('posts CUSTOM_IMAP with credentials nested and no flat password', async () => {
    const fetchMock = stubFetch(201, { account: { accountId: 'acc_1', provider: 'CUSTOM_IMAP' } });
    await connectAccount({ provider: 'CUSTOM_IMAP', email: 'me@example.com', credentials: IMAP_CREDENTIALS });
    const body = sentBody(fetchMock);
    expect(body.provider).toBe('CUSTOM_IMAP');
    expect(body.credentials).toEqual(IMAP_CREDENTIALS);
    expect(body).not.toHaveProperty('password');
    expect(body).not.toHaveProperty('imapHost');
    expect(body).not.toHaveProperty('accountId');
  });

  it('replaces credentials in place by sending the existing accountId and address', async () => {
    const fetchMock = stubFetch(201, { account: { accountId: 'acc_1', status: 'CONNECTED' } });
    const account = await replaceImapCredentials({
      accountId: 'acc_1',
      email: 'me@example.com',
      credentials: IMAP_CREDENTIALS,
    });
    const body = sentBody(fetchMock);
    expect(body).toMatchObject({ provider: 'CUSTOM_IMAP', accountId: 'acc_1', email: 'me@example.com' });
    expect((body.credentials as Record<string, unknown>).password).toBe('app-password');
    expect(account.accountId).toBe('acc_1');
  });

  it.each([
    [409, 'ACCOUNT_CONFLICT'],
    [403, 'OWNER_MISMATCH'],
    [403, 'LOCAL_DOMAIN_RESERVED'],
    [500, 'ACCOUNT_SAVE_FAILED'],
    [400, 'INVALID_IMAP_CREDENTIALS'],
  ])('surfaces %i %s as an error and keeps the session', async (status, code) => {
    stubFetch(status, { error: { code, message: 'server text' } });
    const error = await replaceImapCredentials({
      accountId: 'acc_1',
      email: 'me@example.com',
      credentials: IMAP_CREDENTIALS,
    }).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status, code });
    expect(accountErrorMessage(error)).not.toBe('server text');
    expect(getSessionToken()).toBe('session-token');
  });

  it('a 200 without an account or with ok:false is a failed save, never a success', async () => {
    stubFetch(200, { ok: false, error: { code: 'ACCOUNT_SAVE_FAILED' } });
    await expect(
      connectAccount({ provider: 'CUSTOM_IMAP', email: 'me@example.com', credentials: IMAP_CREDENTIALS }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_SAVE_FAILED' });
    stubFetch(200, {});
    await expect(
      connectAccount({ provider: 'CUSTOM_IMAP', email: 'me@example.com', credentials: IMAP_CREDENTIALS }),
    ).rejects.toMatchObject({ code: 'ACCOUNT_SAVE_FAILED' });
  });
});

describe('account error text', () => {
  it('recognises provider re-authorization codes only', () => {
    expect(isProviderReauthCode('ACCOUNT_NEEDS_REAUTH')).toBe(true);
    expect(isProviderReauthCode('OAUTH_REFRESH_REVOKED')).toBe(true);
    expect(isProviderReauthCode('UNAUTHORIZED')).toBe(false);
    expect(isProviderReauthCode(undefined)).toBe(false);
  });

  it('gives a plain sentence for each save failure and passes unknown server text through', () => {
    expect(accountErrorMessage({ code: 'ACCOUNT_SAVE_FAILED' })).toContain('previous credentials are still active');
    expect(accountErrorMessage({ code: 'OWNER_MISMATCH' })).toContain('different QuantMail account');
    expect(accountErrorMessage({ code: 'ACCOUNT_NEEDS_REAUTH' })).toBe('Reconnect this mailbox.');
    expect(accountErrorMessage({ status: 401, code: 'UNAUTHORIZED' })).toContain('Sign in again');
    expect(accountErrorMessage({ status: 400, code: 'SOMETHING_NEW', message: 'Specific server text' })).toBe('Specific server text');
    expect(accountErrorMessage(undefined)).toBe('Something went wrong. Try again.');
  });
});
