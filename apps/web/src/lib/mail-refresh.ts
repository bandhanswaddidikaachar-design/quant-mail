import { ApiError, type MailAccount, type MailboxSyncResult } from './api';

/** Share a gesture, button and command invocation only while their scope stays current. */
export function createRefreshGate() {
  let current: { scope: string; job: Promise<void> } | undefined;
  return {
    invalidate() {
      current = undefined;
    },
    run(scope: string, task: (isCurrent: () => boolean) => Promise<void>): Promise<void> {
      if (current?.scope === scope) return current.job;
      const isCurrent = (): boolean => current?.job === job;
      const job: Promise<void> = Promise.resolve()
        .then(() => (isCurrent() ? task(isCurrent) : undefined))
        .finally(() => {
          if (isCurrent()) current = undefined;
        });
      current = { scope, job };
      return job;
    },
  };
}

export type AccountHealth = Pick<MailAccount, 'needsReauth' | 'syncCursor'> & { status?: string };

export function needsReconnect(account: AccountHealth): boolean {
  return Boolean(account.needsReauth || account.status === 'NEEDS_REAUTH' || account.status === 'DISCONNECTED');
}

export function accountHealth(account: AccountHealth): string {
  if (needsReconnect(account)) return account.status === 'DISCONNECTED' ? 'Disconnected' : 'Needs reconnect';
  if (account.status === 'SYNC_ERROR') return 'Sync failed';
  const cursor = account.syncCursor;
  if (!cursor?.lastSyncedAt) return 'Not synced yet';
  const time = new Date(cursor.lastSyncedAt);
  const when = Number.isFinite(time.getTime()) ? `Last sync ${time.toLocaleString()}` : 'Last sync time unavailable';
  const count = Number.isSafeInteger(cursor.syncedMessageCount) ? ` · ${cursor.syncedMessageCount} synced` : '';
  return `${when}${count}${cursor.hasMore ? ' · More available' : ''}`;
}

export function syncNotice(result: MailboxSyncResult): string {
  const count = result.ingested === undefined ? `${result.syncedCount} checked` : `${result.ingested} imported`;
  return result.hasMore ? `${count}. More mail available — refresh to continue.` : `Mailbox synced. ${count}.`;
}

export function syncFailure(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'ACCOUNT_NEEDS_REAUTH' || error.code === 'ACCOUNT_DISCONNECTED') {
      return 'Reconnect this mailbox in Settings → Accounts.';
    }
    if (error.code === 'OAUTH_NOT_CONFIGURED') return 'Sign-in with this provider is not available on this server yet.';
    // HTTP 200 with ok:false: the client already turned the server's reason into this message.
    if (error.status === 200 && error.message) return error.message;
    if (error.code === 'NETWORK_ERROR') return 'Cannot reach QuantMail. Check your connection and retry.';
  }
  return 'Mailbox sync failed. Try again in Settings → Accounts.';
}

/** The redirect is only a hint. Never use its text as an identity or a success message. */
export function readAccountReturn(url: URL) {
  const params = url.searchParams;
  if (!params.has('connected') && !params.has('oauthError')) return null;
  const provider = params.get('connected');
  const accountId = params.get('accountId');
  const error = params.get('oauthError');
  const expected = provider === 'google' ? 'GMAIL_OAUTH' : provider === 'microsoft' ? 'OUTLOOK_GRAPH' : undefined;
  for (const name of ['connected', 'account', 'accountId', 'oauthError']) params.delete(name);
  return {
    cleanUrl: `${url.pathname}${url.search}${url.hash}`,
    error:
      error === null
        ? null
        : error === 'OAUTH_NOT_CONFIGURED'
          ? 'Sign-in with this provider is not available on this server yet.'
          : 'Account connection was cancelled or could not be completed.',
    match: (accounts: MailAccount[]) =>
      error === null && expected && accountId
        ? accounts.find((row) => row.accountId === accountId && row.provider === expected)
        : undefined,
  };
}
