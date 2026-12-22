/**
 * Pure helpers for the native sign-in and sign-up screens: error wording and touch-target size.
 * No React Native imports so vitest can load it. ApiError is matched by shape (status + code),
 * so this file does not load api-client.
 */

export type AuthErrorKind = 'offline' | 'timeout' | 'rate_limited' | 'locked' | 'server' | 'known' | 'other';

export interface AuthErrorInfo {
  kind: AuthErrorKind;
  message: string;
}

interface ApiErrorShape {
  status: number;
  code: string;
  retryAfterSeconds?: number;
}

const KNOWN_CODES: Record<string, string> = {
  INVALID_VERIFICATION_CODE: 'That code is incorrect or has expired.',
  INVALID_EMAIL: 'Enter a valid email address.',
  QUANT_ID_UNAVAILABLE: 'QuantID sign-in is not available on this server. Sign in with password instead.',
  INVALID_GRANT: 'QuantID sign-in expired or could not be verified. Please try again.',
};

export const OFFLINE_MESSAGE = 'You appear to be offline. Check your connection and try again.';
export const TIMEOUT_MESSAGE = 'QuantMail is taking too long to respond. Check your connection and try again.';

function apiShape(err: unknown): ApiErrorShape | null {
  if (typeof err !== 'object' || err === null) return null;
  const { status, code } = err as { status?: unknown; code?: unknown };
  return typeof status === 'number' && typeof code === 'string' ? (err as ApiErrorShape) : null;
}

function waitText(seconds: number | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return 'later';
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return `in ${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/**
 * Maps a failed auth request to one user-facing message. Offline, timeout, rate limit, code lockout
 * and server faults each get their own wording, so the person knows whether to wait, retry or fix input.
 */
export function describeAuthError(err: unknown, fallback = 'Something went wrong. Try again.'): AuthErrorInfo {
  const api = apiShape(err);
  if (api) {
    if (api.code === 'VERIFICATION_LOCKED') {
      return { kind: 'locked', message: 'Too many wrong codes. Request a new code to continue.' };
    }
    if (api.status === 429) {
      return { kind: 'rate_limited', message: `Too many attempts. Try again ${waitText(api.retryAfterSeconds)}.` };
    }
    const known = KNOWN_CODES[api.code];
    if (known) return { kind: 'known', message: known };
    if (api.status >= 500) return { kind: 'server', message: 'QuantMail had a problem. Try again in a moment.' };
  }
  if (typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError') {
    // These screens pass no caller signal, so an abort here is always the API client's request timeout.
    return { kind: 'timeout', message: TIMEOUT_MESSAGE };
  }
  const message = err instanceof Error ? err.message : '';
  if (/Network request failed|Failed to fetch|Load failed|offline/i.test(message)) {
    return { kind: 'offline', message: OFFLINE_MESSAGE };
  }
  if (/\bAborted\b|timed? ?out/i.test(message)) return { kind: 'timeout', message: TIMEOUT_MESSAGE };
  return { kind: 'other', message: message || fallback };
}

/** Minimum touch target: 44pt (Apple HIG) on iOS, 48dp (Material) on Android. */
export function minTouchTarget(os: string): number {
  return os === 'android' ? 48 : 44;
}
