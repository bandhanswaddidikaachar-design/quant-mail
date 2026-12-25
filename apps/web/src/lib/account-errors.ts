/**
 * Account error contract shared by the web clients.
 *
 * Server rules this file encodes (src/server.ts, src/account-sync-coordinator.ts,
 * src/multi-account-sync.ts):
 * - A provider refusal (revoked or expired provider token) is HTTP 409 `ACCOUNT_NEEDS_REAUTH`.
 *   It is never a QuantMail sign-out. Only a 401 about the QuantMail session ends the session.
 * - A sync or test can answer HTTP 200 with `ok:false`; the body then carries the failure.
 * - Connecting a mailbox that already exists as CUSTOM_IMAP replaces its credentials in place.
 *
 * No imports on purpose, so `api.ts` and the feature modules can both use it.
 */

/** Error codes that mean "the provider no longer accepts this mailbox", not "the QuantMail session ended". */
export function isProviderReauthCode(code: string | undefined): boolean {
  if (!code) return false;
  return (
    code === 'ACCOUNT_NEEDS_REAUTH' ||
    code === 'ACCOUNT_DISCONNECTED' ||
    code === 'OAUTH_CLIENT_ID_REQUIRED' ||
    code.startsWith('OAUTH_REFRESH_')
  );
}

const CONNECTION_ERRORS: Record<string, string> = {
  AUTH_FAILED: 'the server rejected the username or app password',
  TIMEOUT: 'the server did not answer in time',
  CONNECT_FAILED: 'could not reach the server; check the host and port',
  TLS_FAILED: 'a secure connection could not be set up; check the port',
  NOT_CONFIGURED: 'server details are missing',
  ERROR: 'the server returned an error',
};

const OAUTH_ERRORS: Record<string, string> = {
  OAUTH_NOT_CONFIGURED: 'Sign-in with this provider is not set up on QuantMail yet.',
  OAUTH_TOKEN_INVALID: 'The provider sign-in has expired. Connect the account again.',
  OAUTH_TIMEOUT: 'The provider did not answer in time. Try again.',
};

/** Turns a connection error code such as IMAP_AUTH_FAILED into a sentence. Unknown text passes through. */
export function connectionErrorText(code: string | undefined): string {
  if (!code) return 'Connection failed.';
  if (OAUTH_ERRORS[code]) return OAUTH_ERRORS[code];
  const match = /^(IMAP|SMTP)_([A-Z_]+)$/.exec(code);
  if (match && CONNECTION_ERRORS[match[2]]) {
    return `${match[1] === 'IMAP' ? 'Incoming mail (IMAP)' : 'Outgoing mail (SMTP)'}: ${CONNECTION_ERRORS[match[2]]}.`;
  }
  return code;
}

const SYNC_ERRORS: Record<string, string> = {
  PROVIDER_TIMEOUT: 'The mail provider did not answer in time. Try again.',
  PROVIDER_NETWORK_ERROR: 'Could not reach the mail provider. Try again.',
  PROVIDER_HTTP_ERROR: 'The mail provider returned an error. Try again later.',
  INVALID_IMAP_CONFIG: 'The IMAP server details are incomplete. Update the mailbox settings.',
  INVALID_IMAP_CREDENTIALS: 'Enter the IMAP server, username and password.',
};

/** Message for a sync body that said `ok:false` (HTTP 200 or an error status). */
export function syncFailureText(code: string | undefined): string {
  if (code && SYNC_ERRORS[code]) return SYNC_ERRORS[code];
  if (code && /^(IMAP|SMTP)_[A-Z_]+$/.test(code)) {
    const text = connectionErrorText(code);
    if (text !== code) return text;
  }
  return 'Mailbox sync did not complete.';
}

interface ErrorLike {
  status?: number;
  code?: string;
  message?: string;
}

/**
 * Message for a failed connect, replace, test or sync request. Falls back to the server's
 * own message for codes it does not know, so nothing is hidden.
 */
export function accountErrorMessage(error: unknown, fallback = 'Something went wrong. Try again.'): string {
  const e = (error && typeof error === 'object' ? error : {}) as ErrorLike;
  const code = e.code;
  if (isProviderReauthCode(code)) return 'Reconnect this mailbox.';
  switch (code) {
    case 'ACCOUNT_CONFLICT':
      return 'This address is already linked in a way that does not match. Remove it, then add it again.';
    case 'OWNER_MISMATCH':
      return 'This mailbox belongs to a different QuantMail account.';
    case 'LOCAL_DOMAIN_RESERVED':
    case 'ADDRESS_NOT_OWNED':
      return 'This address belongs to QuantMail and cannot be linked as an outside mailbox.';
    case 'INVALID_IMAP_CREDENTIALS':
      return 'Enter the IMAP server, username and password.';
    case 'ACCOUNT_SAVE_FAILED':
      return 'The new credentials could not be saved. Your previous credentials are still active. Try again.';
    case 'ACCOUNT_CHANGED':
      return 'This mailbox changed while you were editing it. Reload and try again.';
    default:
      break;
  }
  if (e.status === 401) return 'Your session has expired. Sign in again.';
  if (e.status === 0) return 'Cannot reach QuantMail. Check your connection and try again.';
  if (e.status === 429) return 'Too many attempts. Wait a moment and try again.';
  return e.message || fallback;
}
