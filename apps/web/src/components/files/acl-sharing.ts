/** ACL sharing helpers (B2b). Pure, no React, so the tests run without JSX. */

export type AclRole = 'viewer' | 'editor';

export interface AclGrantView {
  id: string;
  principalId: string;
  role: AclRole;
  expiresAt: string | null;
}

/** Trims and lowercases a sharing address. Returns null when it is not a plausible email. */
export function normalizeGrantEmail(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  if (value.length < 3 || value.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)) return null;
  return value;
}

/** Copy for a failed grant or revoke. A 403 means the caller is not the owner (only owners manage ACLs). */
export function aclErrorText(cause: unknown): string {
  const status = typeof cause === 'object' && cause !== null && 'status' in cause ? Number((cause as { status: unknown }).status) : 0;
  const code = typeof cause === 'object' && cause !== null && 'code' in cause ? String((cause as { code: unknown }).code) : '';
  if (code === 'INVALID_PRINCIPAL') return 'Enter the email of a QuantMail user who is not the owner.';
  if (code === 'GRANTEE_NOT_FOUND') return 'No QuantMail user with that address.';
  if (code === 'INVALID_ROLE') return 'Choose viewer or editor.';
  if (status === 403) return 'Only the owner can change sharing for this file.';
  if (status === 404) return 'This file is no longer available.';
  if (status === 409) return 'This file is still uploading. Try again when it is ready.';
  return 'Could not update sharing. Try again.';
}

/** Expiry values from the date input, as an ISO string or null for no expiry. Past dates are rejected. */
export function expiryFromInput(value: string, nowMs: number): { iso: string | null } | { error: string } {
  if (!value) return { iso: null };
  const ms = Date.parse(`${value}T23:59:59.999Z`);
  if (!Number.isFinite(ms)) return { error: 'Enter a valid expiry date.' };
  if (ms <= nowMs) return { error: 'The expiry date must be in the future.' };
  return { iso: new Date(ms).toISOString() };
}
