/**
 * Account security endpoints: password recovery, active sessions, sign-in protection and passkeys.
 *
 * Uses its own small fetch wrapper (same auth and 401 handling as `request` in ./api) so it can
 * read `retryAfterSeconds` from 429 responses and send the `x-quantmail-client` label the server
 * uses for the device list. Codes, passwords and tokens are never logged.
 */
import {
  ApiError,
  apiBase,
  clearSession,
  getSessionToken,
  UNAUTHORIZED_EVENT,
  type AuthSession,
} from './api';
import { MIN_PASSWORD_LENGTH, persistSession } from './api-settings';
import {
  createPasskey,
  getPasskey,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from './webauthn';

export const CLIENT_LABEL = 'QuantMail web';

/** ApiError plus the server's retry hint for 429 responses. */
export class ApiSecurityError extends ApiError {
  readonly retryAfterSeconds?: number;

  constructor(message: string, status: number, code: string, retryAfterSeconds?: number) {
    super(message, status, code);
    this.name = 'ApiSecurityError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

interface SecurityRequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
}

async function securityRequest<T>(path: string, options: SecurityRequestOptions = {}): Promise<T> {
  const { method = 'GET', body } = options;
  const headers: Record<string, string> = { accept: 'application/json', 'x-quantmail-client': CLIENT_LABEL };
  const token = getSessionToken();
  if (token) headers['authorization'] = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';

  let response: Response;
  try {
    response = await fetch(`${apiBase()}${path}`, {
      method,
      headers,
      cache: 'no-store',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (cause) {
    throw new ApiSecurityError(cause instanceof Error ? cause.message : 'Network unreachable', 0, 'NETWORK_ERROR');
  }

  const text = response.status === 204 ? '' : await response.text();
  let parsed: unknown;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }

  if (!response.ok) {
    const envelope = parsed as { error?: { code?: string; message?: string; retryAfterSeconds?: number } } | undefined;
    if (response.status === 401 && token && typeof window !== 'undefined') {
      clearSession();
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
    }
    let retryAfter = envelope?.error?.retryAfterSeconds;
    if (typeof retryAfter !== 'number') {
      const header = Number(response.headers.get('retry-after'));
      retryAfter = Number.isFinite(header) && header > 0 ? header : undefined;
    }
    throw new ApiSecurityError(
      envelope?.error?.message ?? `Request failed with status ${response.status}`,
      response.status,
      envelope?.error?.code ?? 'REQUEST_FAILED',
      retryAfter,
    );
  }
  return parsed as T;
}

/** One sentence for a 429, using the server's retry hint. Null for any other error. */
export function rateLimitMessage(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 429) return null;
  const seconds = err instanceof ApiSecurityError ? err.retryAfterSeconds : undefined;
  if (typeof seconds === 'number' && seconds > 0) {
    const minutes = Math.max(1, Math.ceil(seconds / 60));
    return `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
  }
  return 'Too many attempts. Try again later.';
}

/* ------------------------------------------------------------------ */
/* Login-shaped responses                                              */
/* ------------------------------------------------------------------ */

interface RawLoginResult {
  token?: string;
  user?: { id?: string; email?: string; handle?: string; displayName?: string; name?: string; avatarUrl?: string | null; createdAt?: string };
  account?: AuthSession['account'];
  accounts?: Array<NonNullable<AuthSession['account']>>;
}

function toSession(raw: RawLoginResult | undefined): AuthSession {
  if (!raw?.token || !raw.user) throw new ApiSecurityError('The server returned an incomplete session', 502, 'INVALID_SESSION');
  const handle = raw.user.handle ?? '';
  const account =
    raw.account ?? raw.accounts?.find((a) => a.provider === 'QUANT_MOX') ?? (Array.isArray(raw.accounts) ? raw.accounts[0] : undefined);
  return {
    token: raw.token,
    user: {
      id: raw.user.id ?? handle,
      email: raw.user.email ?? '',
      handle,
      name: raw.user.displayName || raw.user.name || handle,
      avatarUrl: raw.user.avatarUrl ?? undefined,
      createdAt: raw.user.createdAt,
    },
    account,
  };
}

/* ------------------------------------------------------------------ */
/* Password recovery                                                   */
/* ------------------------------------------------------------------ */

/**
 * Always resolves the same way whether or not the account exists. `resetId` ties the emailed
 * code to this request and must be sent back with it.
 */
export async function forgotPassword(identifier: string): Promise<{ expiresInMinutes: number; resetId: string }> {
  const id = identifier.trim();
  if (!id) throw new ApiSecurityError('Enter your QuantMail address or recovery email', 400, 'INVALID_IDENTIFIER');
  const data = await securityRequest<{ expiresInMinutes?: number; resetId?: string }>('/v1/auth/password/forgot', {
    method: 'POST',
    body: { identifier: id },
  });
  return {
    expiresInMinutes: typeof data?.expiresInMinutes === 'number' ? data.expiresInMinutes : 15,
    resetId: typeof data?.resetId === 'string' ? data.resetId : '',
  };
}

/** Resets the password with the emailed code and signs this browser in. Other sessions are signed out. */
export async function resetPassword(input: {
  identifier: string;
  resetId: string;
  code: string;
  newPassword: string;
}): Promise<AuthSession> {
  const code = input.code.replace(/\D/g, '');
  if (code.length !== 6) throw new ApiSecurityError('Enter the 6-digit code', 400, 'INVALID_CODE');
  if (input.newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new ApiSecurityError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`, 400, 'WEAK_PASSWORD');
  }
  const data = await securityRequest<RawLoginResult>('/v1/auth/password/reset', {
    method: 'POST',
    body: { identifier: input.identifier.trim(), resetId: input.resetId, code, newPassword: input.newPassword },
  });
  const session = toSession(data);
  persistSession(session);
  return session;
}

/* ------------------------------------------------------------------ */
/* Sessions                                                            */
/* ------------------------------------------------------------------ */

export interface Session {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  deviceLabel: string;
  userAgent: string | null;
  current: boolean;
}

export async function listSessions(): Promise<Session[]> {
  const data = await securityRequest<{ sessions?: Session[] }>('/v1/auth/sessions');
  return Array.isArray(data?.sessions) ? data.sessions : [];
}

export async function revokeSession(id: string): Promise<void> {
  await securityRequest<void>(`/v1/auth/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function revokeOtherSessions(): Promise<number> {
  const data = await securityRequest<{ revoked?: number }>('/v1/auth/sessions/revoke-others', { method: 'POST', body: {} });
  return typeof data?.revoked === 'number' ? data.revoked : 0;
}

/** Signs out every device including this one. The local session is cleared either way. */
export async function signOutEverywhere(): Promise<void> {
  try {
    await securityRequest<void>('/v1/auth/sign-out-everywhere', { method: 'POST', body: {} });
  } finally {
    clearSession();
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
  }
}

/* ------------------------------------------------------------------ */
/* Passkeys                                                            */
/* ------------------------------------------------------------------ */

export interface Passkey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  transports: string[];
  backedUp: boolean;
  deviceType: 'multiDevice' | 'singleDevice';
}

export async function listPasskeys(): Promise<Passkey[]> {
  const data = await securityRequest<{ passkeys?: Passkey[] }>('/v1/auth/passkeys');
  return Array.isArray(data?.passkeys) ? data.passkeys : [];
}

export async function renamePasskey(id: string, name: string): Promise<Passkey> {
  const clean = name.trim();
  if (clean.length < 1 || clean.length > 64) throw new ApiSecurityError('Use 1 to 64 characters', 400, 'INVALID_NAME');
  const data = await securityRequest<{ passkey: Passkey }>(`/v1/auth/passkeys/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { name: clean },
  });
  return data.passkey;
}

export async function deletePasskey(id: string): Promise<void> {
  await securityRequest<void>(`/v1/auth/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** Runs the full registration ceremony. A cancelled browser sheet rejects with a DOMException. */
export async function addPasskey(name?: string): Promise<Passkey> {
  const options = await securityRequest<{ challengeId: string; publicKey: PublicKeyCredentialCreationOptionsJSON }>(
    '/v1/auth/passkeys/register/options',
    { method: 'POST', body: {} },
  );
  const credential = await createPasskey(options.publicKey);
  const data = await securityRequest<{ passkey: Passkey }>('/v1/auth/passkeys/register/verify', {
    method: 'POST',
    body: { challengeId: options.challengeId, ...(name?.trim() ? { name: name.trim() } : {}), credential },
  });
  return data.passkey;
}

/**
 * Signs in with a passkey. Returns null when the user cancels the browser sheet
 * (or a conditional request is aborted). On success the session is stored.
 */
export async function signInWithPasskey(options: { conditional?: boolean; signal?: AbortSignal } = {}): Promise<AuthSession | null> {
  const challenge = await securityRequest<{ challengeId: string; publicKey: PublicKeyCredentialRequestOptionsJSON }>(
    '/v1/auth/passkeys/login/options',
    { method: 'POST', body: {} },
  );
  const credential = await getPasskey(challenge.publicKey, options);
  if (!credential) return null;
  const data = await securityRequest<RawLoginResult>('/v1/auth/passkeys/login/verify', {
    method: 'POST',
    body: { challengeId: challenge.challengeId, credential },
  });
  const session = toSession(data);
  persistSession(session);
  return session;
}
