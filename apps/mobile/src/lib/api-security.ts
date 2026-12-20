/**
 * QuantMail Mobile - account security endpoints: password recovery, active sessions and passkeys.
 * Every call goes through `apiClient.call`, which attaches the session token and the
 * `x-quantmail-client` header. There are no mock fallbacks: callers surface errors and empty
 * states themselves.
 */

import { apiClient, AuthSessionResponse, isApiError } from './api-client';
import { PREFS_CACHE_KEY } from './api-settings';
import { storage } from './storage';
import { unregisterPushNotifications } from './push';
import { clearOfflineCache } from './offline-cache';

// ============================================================================
// Password recovery
// ============================================================================

export interface ForgotPasswordResult {
  ok: boolean;
  expiresInMinutes?: number;
  /** Ties the emailed code to this request; send it back with the code. */
  resetId?: string;
}

/**
 * POST /v1/auth/password/forgot. Always answers 200 whether or not the account exists,
 * so the UI must never reveal account existence. A 429 RATE_LIMITED is possible.
 */
export async function forgotPassword(identifier: string): Promise<ForgotPasswordResult> {
  return apiClient.call<ForgotPasswordResult>('/v1/auth/password/forgot', {
    method: 'POST',
    body: { identifier: identifier.trim().toLowerCase() },
  });
}

export interface ResetPasswordInput {
  identifier: string;
  resetId: string;
  code: string;
  newPassword: string;
}

/**
 * POST /v1/auth/password/reset. The server returns a login-shaped session, which is stored
 * immediately (the user lands signed in). Every other session of the account is revoked.
 */
export async function resetPassword(input: ResetPasswordInput): Promise<AuthSessionResponse> {
  return apiClient.resetPassword(input);
}

// ============================================================================
// Active sessions
// ============================================================================

export interface AuthSession {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  deviceLabel: string;
  userAgent: string | null;
  current: boolean;
}

/** GET /v1/auth/sessions -> newest lastSeenAt first. */
export async function listSessions(): Promise<AuthSession[]> {
  const res = await apiClient.call<{ sessions?: AuthSession[] }>('/v1/auth/sessions');
  return Array.isArray(res?.sessions) ? res.sessions : [];
}

/** DELETE /v1/auth/sessions/:id -> 204. Deleting the current session is the same as logout. */
export async function revokeSession(id: string): Promise<void> {
  await apiClient.call<void>(`/v1/auth/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** POST /v1/auth/sessions/revoke-others -> { revoked }. Keeps the current session. */
export async function revokeOtherSessions(): Promise<number> {
  const res = await apiClient.call<{ revoked?: number }>('/v1/auth/sessions/revoke-others', {
    method: 'POST',
  });
  return typeof res?.revoked === 'number' ? res.revoked : 0;
}

/**
 * POST /v1/auth/sign-out-everywhere. Every token (including this one) stops working, so the
 * local session is cleared exactly like logout. The server revoke is best-effort: the local
 * session is cleared regardless, so the app never keeps a token the server may have revoked
 * and never shows a dead-end error after the user is already signed out locally.
 */
export async function signOutEverywhere(): Promise<void> {
  try {
    await unregisterPushNotifications();
  } catch {
    // Best-effort; sign-out continues below.
  }
  try {
    await apiClient.call<unknown>('/v1/auth/sign-out-everywhere', { method: 'POST' });
  } catch {
    // Best-effort: the local session is cleared below either way.
  }
  await storage.removeItem(PREFS_CACHE_KEY);
  // Clears token, owner, profile and accounts; auth listeners return to sign-in.
  await apiClient.clearSession();
  try {
    await clearOfflineCache();
  } catch {
    // Best-effort cleanup.
  }
}

// ============================================================================
// Passkeys (read/rename/remove only - creating one needs a native module)
// ============================================================================

export interface Passkey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  transports: string[];
  backedUp: boolean;
  deviceType: 'multiDevice' | 'singleDevice';
}

/** GET /v1/auth/passkeys -> passkeys the account can sign in with. */
export async function listPasskeys(): Promise<Passkey[]> {
  const res = await apiClient.call<{ passkeys?: Passkey[] }>('/v1/auth/passkeys');
  return Array.isArray(res?.passkeys) ? res.passkeys : [];
}

/** PATCH /v1/auth/passkeys/:id { name } -> { passkey }. Name is 1..64 characters. */
export async function renamePasskey(id: string, name: string): Promise<Passkey> {
  const res = await apiClient.call<{ passkey: Passkey }>(`/v1/auth/passkeys/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { name: name.trim() },
  });
  return res.passkey;
}

/** DELETE /v1/auth/passkeys/:id -> 204. */
export async function deletePasskey(id: string): Promise<void> {
  await apiClient.call<void>(`/v1/auth/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ============================================================================
// Shared error copy
// ============================================================================

/**
 * Turns a 429 (TOO_MANY_ATTEMPTS for login, RATE_LIMITED for the password endpoints) into a
 * single sentence using the server's retryAfterSeconds. Returns null for any other error.
 */
export function rateLimitText(err: unknown): string | null {
  if (!isApiError(err) || err.status !== 429) return null;
  const seconds = err.retryAfterSeconds;
  if (typeof seconds === 'number' && seconds > 0) {
    const minutes = Math.max(1, Math.ceil(seconds / 60));
    return `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
  }
  return 'Too many attempts. Try again later.';
}
