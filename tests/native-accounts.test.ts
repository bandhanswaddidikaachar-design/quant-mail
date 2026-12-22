import { describe, expect, it } from 'vitest';
import {
  canSyncAccount, MAILBOX_CALLBACK, mailboxBody, mapAccount, mapSyncResult, requiresReconnect, syncSummary, verifiedOAuthAccount,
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
    expect(syncSummary(account)).toMatch(/Last synced .*0 messages.*More to sync.*SYNC_FAILED/);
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
});
