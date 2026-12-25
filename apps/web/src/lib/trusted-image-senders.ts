/**
 * Per-account list of senders whose remote images load automatically in the reader.
 * The default stays "blocked": a sender is only ever added by an explicit tap, never inferred.
 * Pure and storage-agnostic so it can be tested without a DOM.
 */

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const TRUSTED_IMAGE_SENDERS_PREFIX = 'quantmail.trustedImageSenders';
/** Keeps a runaway list from filling localStorage. Oldest entries drop first. */
export const MAX_TRUSTED_SENDERS = 500;

const ADDRESS_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

/** Lowercased bare address, or null when the input is not a plain email address. */
export function normalizeSenderAddress(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim().toLowerCase();
  if (!value || value.length > 254) return null;
  return ADDRESS_RE.test(value) ? value : null;
}

/** Storage key scoped to the signed-in account so one user's trust never applies to another. */
export function trustedSendersKey(ownerId: string | null | undefined): string | null {
  const owner = (ownerId ?? '').trim();
  return owner ? `${TRUSTED_IMAGE_SENDERS_PREFIX}.${owner}` : null;
}

function parseList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const entry of parsed) {
      const address = typeof entry === 'string' ? normalizeSenderAddress(entry) : null;
      if (address && !out.includes(address)) out.push(address);
    }
    return out.slice(-MAX_TRUSTED_SENDERS);
  } catch {
    return [];
  }
}

function read(storage: KeyValueStorage, key: string): string[] {
  try {
    return parseList(storage.getItem(key));
  } catch {
    return [];
  }
}

function write(storage: KeyValueStorage, key: string, list: string[]): boolean {
  try {
    storage.setItem(key, JSON.stringify(list.slice(-MAX_TRUSTED_SENDERS)));
    return true;
  } catch {
    return false;
  }
}

/** Trusted senders for this account. An unknown account or unreadable storage gives an empty set. */
export function loadTrustedSenders(storage: KeyValueStorage, ownerId: string | null | undefined): Set<string> {
  const key = trustedSendersKey(ownerId);
  return new Set(key ? read(storage, key) : []);
}

/** Adds one sender. Returns the resulting set, unchanged when the address or account is invalid. */
export function addTrustedSender(
  storage: KeyValueStorage,
  ownerId: string | null | undefined,
  address: string | null | undefined,
): Set<string> {
  const key = trustedSendersKey(ownerId);
  const normalized = normalizeSenderAddress(address);
  const current = key ? read(storage, key) : [];
  if (!key || !normalized) return new Set(current);
  const next = [...current.filter((entry) => entry !== normalized), normalized];
  return write(storage, key, next) ? new Set(next.slice(-MAX_TRUSTED_SENDERS)) : new Set(current);
}

/** Removes one sender. Returns the resulting set. */
export function removeTrustedSender(
  storage: KeyValueStorage,
  ownerId: string | null | undefined,
  address: string | null | undefined,
): Set<string> {
  const key = trustedSendersKey(ownerId);
  const normalized = normalizeSenderAddress(address);
  const current = key ? read(storage, key) : [];
  if (!key || !normalized) return new Set(current);
  const next = current.filter((entry) => entry !== normalized);
  return write(storage, key, next) ? new Set(next) : new Set(current);
}

export function isTrustedSender(trusted: ReadonlySet<string>, address: string | null | undefined): boolean {
  const normalized = normalizeSenderAddress(address);
  return normalized !== null && trusted.has(normalized);
}

/** Same thresholds as the reader's audit badge (ThreadView auditClass): flagged means 'warn' or 'danger'. */
export const FLAGGED_RISK_SCORE = 45;

/**
 * Automatic image loading is skipped for conversations the phishing audit flags, even for a
 * trusted address, because a sender address alone can be forged.
 */
export function canAutoLoadImages(phishingVerdict: string | null | undefined, riskScore: number | null | undefined): boolean {
  if (phishingVerdict === 'PHISHING' || phishingVerdict === 'SUSPICIOUS') return false;
  return !(typeof riskScore === 'number' && riskScore >= FLAGGED_RISK_SCORE);
}
