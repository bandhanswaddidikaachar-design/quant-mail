import type { Account, AccountCreateInput, AccountProvider, AccountStatus } from '../types';

export type OAuthProvider = 'google' | 'microsoft';
export const MAILBOX_CALLBACK = 'quantmail://accounts/oauth';
export interface MailboxPreset {
  id: OAuthProvider | 'icloud' | 'yahoo' | 'imap';
  imapHost?: string;
  imapPort: number;
  smtpHost?: string;
  smtpPort: number;
  oauthEnabled: boolean;
}

export interface MailboxServerConfig {
  host: string;
  port: number;
}

export interface MailboxConnectInput {
  provider: 'GMAIL' | 'OUTLOOK' | 'ICLOUD' | 'YAHOO' | 'IMAP';
  email: string;
  displayName?: string;
  password: string;
  username?: string;
  imap: MailboxServerConfig;
  smtp: MailboxServerConfig;
}

/** Shared exclusively by the probe and connect requests. Never cache a request body. */
export function mailboxBody(input: MailboxConnectInput): AccountCreateInput {
  const email = input.email.trim().toLowerCase();
  return {
    provider: 'CUSTOM_IMAP', email, displayName: input.displayName?.trim() || email,
    credentials: {
      imapHost: input.imap.host, imapPort: input.imap.port,
      smtpHost: input.smtp.host, smtpPort: input.smtp.port,
      username: input.username?.trim() || email, password: input.password,
    },
  };
}

const providers: Record<string, AccountProvider> = {
  GMAIL_OAUTH: 'GMAIL', OUTLOOK_GRAPH: 'OUTLOOK', CUSTOM_IMAP: 'IMAP', QUANT_MOX: 'QUANT_MOX',
  GMAIL: 'GMAIL', OUTLOOK: 'OUTLOOK', IMAP: 'IMAP', CUSTOM: 'CUSTOM',
};
const statuses: Record<string, AccountStatus> = {
  CONNECTED: 'ACTIVE', SYNC_ERROR: 'ERROR', DISCONNECTED: 'PAUSED', NEEDS_REAUTH: 'NEEDS_REAUTH',
  ACTIVE: 'ACTIVE', PAUSED: 'PAUSED', ERROR: 'ERROR', SYNCING: 'SYNCING',
};
const safeCode = (value: unknown): string =>
  typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(value) ? value : 'SYNC_FAILED';

/** Select only display fields. Never mirror provider cursors or vault metadata to storage. */
export function mapAccount(raw: unknown): Account {
  const row = raw as Omit<Account, 'provider' | 'status'> & { provider: string; status: string };
  if (typeof row?.accountId !== 'string' || !row.accountId || typeof row.email !== 'string' || !row.email) {
    throw new Error('Incomplete mailbox response.');
  }
  const cursor = row.syncCursor;
  const needsReauth = row.needsReauth === true || row.status === 'NEEDS_REAUTH' || cursor?.lastError === 'ACCOUNT_NEEDS_REAUTH';
  return {
    accountId: row.accountId, ownerId: row.ownerId, email: row.email,
    displayName: row.displayName || row.email, createdAt: row.createdAt, updatedAt: row.updatedAt,
    provider: providers[row.provider] ?? 'CUSTOM',
    status: needsReauth ? 'NEEDS_REAUTH' : statuses[row.status] ?? 'PAUSED',
    needsReauth,
    syncCursor: cursor ? {
      lastSyncedAt: cursor.lastSyncedAt,
      syncedMessageCount: cursor.syncedMessageCount,
      lastError: cursor.lastError ? safeCode(cursor.lastError) : null,
      hasMore: cursor.hasMore === true,
    } : undefined,
  };
}

/** Disconnected OAuth mailboxes lose their authorization; IMAP can resume with its stored configuration. */
export function requiresReconnect(account: Account): boolean {
  return account.provider !== 'QUANT_MOX' && (account.needsReauth === true || account.status === 'NEEDS_REAUTH' ||
    (account.status === 'PAUSED' && account.provider !== 'IMAP'));
}

export function canSyncAccount(account?: Account | null): account is Account {
  return !!account?.accountId && account.accountId.toLowerCase() !== 'all' && !account.needsReauth &&
    (account.status === 'ACTIVE' || account.status === 'ERROR') &&
    (account.provider === 'IMAP' || account.provider === 'GMAIL' || account.provider === 'OUTLOOK');
}

/** Human text for a stored sync error code. */
export function syncErrorText(code: string): string {
  return code === 'ACCOUNT_NEEDS_REAUTH' ? 'Needs reconnect' : 'Last sync failed';
}

export function syncSummary(account: Account): string {
  const cursor = account.syncCursor;
  const timestamp = Date.parse(cursor?.lastSyncedAt ?? '');
  const count = cursor?.syncedMessageCount;
  return [Number.isFinite(timestamp) ? `Last synced ${new Date(timestamp).toLocaleString()}` : 'Not synced yet',
    typeof count === 'number' ? `${count} ${count === 1 ? 'message' : 'messages'}` : '',
    cursor?.hasMore ? 'More to sync' : '',
    // "Needs reconnect" already comes from the account status; raw codes never reach the UI.
    cursor?.lastError && cursor.lastError !== 'ACCOUNT_NEEDS_REAUTH' ? syncErrorText(cursor.lastError) : ''].filter(Boolean).join(' · ');
}

export interface AccountSyncResult {
  ok: boolean;
  accountId: string;
  syncedCount: number;
  ingested?: number;
  duplicates?: number;
  hasMore: boolean;
  status?: string;
  syncedAt?: string;
  errors?: string[];
  account?: Account;
}

export function mapSyncResult(raw: unknown, accountId: string): AccountSyncResult {
  const row = raw as Partial<AccountSyncResult> & {
    syncResult?: { syncedCount?: number; hasMore?: boolean };
    syncError?: string;
    error?: string | { code?: string };
  };
  if (!row || (row.accountId && row.accountId !== accountId) || (row.account && row.account.accountId !== accountId)) {
    throw new Error('Invalid mailbox sync response.');
  }
  const count = row.syncedCount ?? row.syncResult?.syncedCount;
  const errors = Array.isArray(row.errors) ? row.errors.map(safeCode) : [];
  if (row.error || row.syncError) errors.push(safeCode(typeof row.error === 'string' ? row.error : row.error?.code ?? row.syncError));
  const account = row.account ? mapAccount(row.account) : undefined;
  if (row.status === 'NEEDS_REAUTH' || account?.needsReauth) errors.unshift('ACCOUNT_NEEDS_REAUTH');
  const ok = row.ok !== false && !errors.length && row.status !== 'SYNC_ERROR' && row.status !== 'DISCONNECTED' &&
    account?.status !== 'ERROR' && account?.status !== 'PAUSED' &&
    (row.ok === true || typeof count === 'number' || account?.status === 'ACTIVE');
  return {
    ok, accountId, account, syncedCount: count ?? 0, ingested: row.ingested, duplicates: row.duplicates,
    status: row.status, syncedAt: row.syncedAt, hasMore: row.hasMore ?? row.syncResult?.hasMore ?? false,
    errors: ok ? undefined : errors.length ? [...new Set(errors)] : ['SYNC_FAILED'],
  };
}

/** Stable code from a `quantmail://accounts/oauth?...&status=error&code=<CODE>` return, or undefined for any other URL. */
export function oauthCallbackError(url: string, provider: OAuthProvider): string | undefined {
  if (!url.startsWith(`${MAILBOX_CALLBACK}?`) || url.includes('#')) return undefined;
  const params = new URLSearchParams(url.slice(MAILBOX_CALLBACK.length + 1));
  if (params.get('provider') !== provider || params.get('status') !== 'error') return undefined;
  return safeCode(params.get('code'));
}

function failureOf(err: unknown): { status?: number; code?: string } {
  if (!err || typeof err !== 'object') return {};
  const { status, code } = err as { status?: unknown; code?: unknown };
  return { status: typeof status === 'number' ? status : undefined, code: typeof code === 'string' ? code : undefined };
}

/** True only for the server's 409 reconnect signal. A 401 means the QuantMail session ended, never this. */
export function isReauthFailure(err: unknown): boolean {
  const { status, code } = failureOf(err);
  return status === 409 && code === 'ACCOUNT_NEEDS_REAUTH';
}

/** User-facing text for a failed connect, reconnect or replace. Never echoes server or provider text. */
export function connectFailureMessage(err: unknown): string {
  const { status, code } = failureOf(err);
  if (status === 503 && code === 'OAUTH_NOT_CONFIGURED') return 'Not available on this server yet';
  switch (code) {
    case 'OAUTH_DENIED': return 'Authorization was cancelled. The mailbox was not connected.';
    case 'ACCOUNT_NEEDS_REAUTH': return 'This mailbox needs to be reconnected. Sign in to it again.';
    case 'ACCOUNT_CONFLICT': return 'This address is already linked. Manage the existing mailbox in Accounts.';
    case 'OWNER_MISMATCH':
    case 'ADDRESS_NOT_OWNED':
    case 'LOCAL_DOMAIN_RESERVED': return 'This address belongs to another account or is reserved by QuantMail.';
    case 'INVALID_IMAP_CREDENTIALS': return 'The mail server rejected these credentials. Check the address, password and servers.';
    case 'ACCOUNT_SAVE_FAILED': return 'The server could not save this mailbox. Your previous settings are unchanged. Try again.';
    default: return 'The server could not confirm the connection. Check your account and try again.';
  }
}

/** The callback selects a row, never establishes its identity, status, or ownership. */
export function verifiedOAuthAccount(url: string, provider: OAuthProvider, accounts: Account[]): Account | undefined {
  if (!url.startsWith(`${MAILBOX_CALLBACK}?`) || url.includes('#')) return undefined;
  const params = new URLSearchParams(url.slice(MAILBOX_CALLBACK.length + 1));
  let fields = 0;
  params.forEach(() => { fields++; });
  if (fields !== 3 || params.get('provider') !== provider || params.get('status') !== 'connected') return undefined;
  const expected = provider === 'google' ? 'GMAIL' : 'OUTLOOK';
  return accounts.find((row) => row.accountId === params.get('accountId') && row.provider === expected &&
    row.status === 'ACTIVE' && !row.needsReauth);
}
