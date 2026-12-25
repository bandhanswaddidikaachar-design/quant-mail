/** Share link helpers (B2c). Pure, so the tests run without JSX. */

export const SHARE_MIN_TTL_SECONDS = 60;
export const SHARE_MAX_TTL_SECONDS = 30 * 24 * 60 * 60;
export const SHARE_DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;
export const SHARE_MAX_PASSWORD_LENGTH = 256;

/** Which expiry the user picked. `days` is converted to seconds by the server contract. */
export type ShareExpiryChoice = '1d' | '7d' | '30d';

export function expiresInSecondsFor(choice: ShareExpiryChoice): number {
  return { '1d': 24 * 60 * 60, '7d': 7 * 24 * 60 * 60, '30d': 30 * 24 * 60 * 60 }[choice];
}

/** Builds the public link from the page origin and the server's resolvePath. Returns null for a non-http origin. */
export function publicShareUrl(origin: string, resolvePath: string): string | null {
  if (!/^https?:\/\//i.test(origin)) return null;
  if (!resolvePath.startsWith('/v1/drive/shares/resolve/')) return null;
  return `${origin.replace(/\/+$/, '')}${resolvePath}`;
}

/** Copy for a failed share create, revoke or list. A non-owner gets 404 (share ids are not probeable). */
export function shareErrorText(cause: unknown): string {
  const status = typeof cause === 'object' && cause !== null && 'status' in cause ? Number((cause as { status: unknown }).status) : 0;
  const code = typeof cause === 'object' && cause !== null && 'code' in cause ? String((cause as { code: unknown }).code) : '';
  if (code === 'INVALID_PASSWORD') return `Password must be ${SHARE_MAX_PASSWORD_LENGTH} characters or fewer.`;
  if (code === 'INVALID_EXPIRY') return 'That expiry is outside the allowed range (1 minute to 30 days).';
  if (code === 'SHARE_NOT_FOUND') return 'This link no longer exists.';
  if (status === 403) return 'Only the owner can share this file.';
  if (status === 404) return 'This file is no longer available.';
  if (status === 409) return 'This file is still uploading. Try again when it is ready.';
  return 'Could not update the share link. Try again.';
}
