/**
 * HTTP Basic app-password authentication, TLS check and failed-login rate limiting for CalDAV/CardDAV.
 *
 * DAV clients (Apple Calendar/Contacts, Thunderbird, DAVx5) authenticate with HTTP Basic using
 * the owner's email/handle and a quant-mail app password (full_access API key). Web session
 * cookies are intentionally ignored.
 */
import type { IncomingMessage } from 'node:http';
import type { TLSSocket } from 'node:tls';

import type { ApiKeyRecord } from '../developer-api.js';

export interface DavAuthenticatedUser {
  ownerId: string;
  email: string;
  displayName?: string;
  aliases?: string[];
}

export type DavAuthenticator = (
  username: string,
  password: string,
) => DavAuthenticatedUser | null | Promise<DavAuthenticatedUser | null>;

export interface AppPasswordOwnerInfo {
  ownerId: string;
  email: string;
  handle?: string;
  displayName?: string;
  aliases?: string[];
}

export interface AppPasswordAuthOptions {
  /** Verifies an app password (`qm_live_...` / `qm_test_...`) via DeveloperApiEngine.verifyApiKey. */
  verifyApiKey: (token: string) => { valid: boolean; key?: ApiKeyRecord; reason?: string };
  /** Resolves owner identity (email, handle, aliases) for the key's ownerId. */
  resolveOwner: (ownerId: string) => AppPasswordOwnerInfo | null | undefined;
}

const MAX_CREDENTIAL_LENGTH = 1024;

/**
 * Builds a DAV authenticator backed by quant-mail's app passwords (DeveloperApiEngine API keys).
 * Requires a valid, non-revoked `full_access` key whose owner matches the Basic Auth username.
 */
export function createAppPasswordAuthenticator(options: AppPasswordAuthOptions): DavAuthenticator {
  return (username: string, password: string): DavAuthenticatedUser | null => {
    const cleanUser = username.trim().toLowerCase();
    const cleanPass = password.trim();
    if (!cleanUser || !cleanPass) return null;
    if (cleanUser.length > MAX_CREDENTIAL_LENGTH || cleanPass.length > MAX_CREDENTIAL_LENGTH) return null;

    const check = options.verifyApiKey(cleanPass);
    if (!check.valid || !check.key) return null;
    if (check.key.permission !== 'full_access') return null;

    const ownerId = check.key.ownerId;
    const owner = options.resolveOwner(ownerId);
    const allowedIdentifiers = new Set<string>([ownerId.trim().toLowerCase()]);
    const aliases = new Set<string>();

    if (owner) {
      if (owner.email) {
        const lower = owner.email.trim().toLowerCase();
        allowedIdentifiers.add(lower);
        aliases.add(lower);
      }
      if (owner.handle) {
        const handle = owner.handle.trim().toLowerCase();
        allowedIdentifiers.add(handle);
        const handleEmail = `${handle}@quantmail.in`;
        allowedIdentifiers.add(handleEmail);
        aliases.add(handleEmail);
      }
      for (const alias of owner.aliases ?? []) {
        const lower = alias.trim().toLowerCase();
        if (lower) {
          allowedIdentifiers.add(lower);
          aliases.add(lower);
        }
      }
    }

    if (!allowedIdentifiers.has(cleanUser)) return null;

    const primaryEmail =
      owner?.email?.trim().toLowerCase() ??
      (owner?.handle ? `${owner.handle.trim().toLowerCase()}@quantmail.in` : undefined) ??
      (ownerId.includes('@') ? ownerId.trim().toLowerCase() : `${ownerId}@quantmail.in`);

    const user: DavAuthenticatedUser = {
      ownerId,
      email: primaryEmail,
      aliases: [...aliases],
    };
    if (owner?.displayName) user.displayName = owner.displayName;
    return user;
  };
}

/** Parses an HTTP `Authorization: Basic ...` header. Returns null if absent or not Basic. */
export function parseBasicAuthHeader(header: string | undefined): { username: string; password: string } | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!/^basic\s+/i.test(trimmed)) return null;
  const b64 = trimmed.slice(trimmed.indexOf(' ') + 1).trim();
  if (!b64 || b64.length > MAX_CREDENTIAL_LENGTH * 2) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(b64, 'base64').toString('utf8');
  } catch {
    return null;
  }
  const colon = decoded.indexOf(':');
  if (colon <= 0) return null;
  const username = decoded.slice(0, colon);
  const password = decoded.slice(colon + 1);
  if (!username || !password) return null;
  return { username, password };
}

/** Checks whether the incoming request arrived over TLS (or HTTPS via trusted proxy). */
export function isRequestTls(req: IncomingMessage, trustProxy: boolean): boolean {
  const sock = req.socket as Partial<TLSSocket> | undefined;
  if (sock && sock.encrypted === true) return true;
  if (trustProxy) {
    const raw = req.headers['x-forwarded-proto'];
    const proto = (Array.isArray(raw) ? raw[0] : raw)?.split(',')[0]?.trim().toLowerCase();
    if (proto === 'https') return true;
  }
  return false;
}

export interface DavRateLimitOptions {
  /** Max failed auth attempts per IP inside `windowMs` before lockout (default 10). */
  maxFailures?: number;
  /** Rolling failure window in ms (default 15 min). */
  windowMs?: number;
  /** Lockout duration in ms (default 15 min). */
  lockoutMs?: number;
  now?: () => number;
}

interface FailureBucket {
  times: number[];
  lockedUntil: number;
}

/** Per-IP sliding-window lockout for failed DAV authentication attempts. */
export class DavAuthRateLimiter {
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly lockoutMs: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, FailureBucket>();

  constructor(options: DavRateLimitOptions = {}) {
    this.maxFailures = options.maxFailures ?? 10;
    this.windowMs = options.windowMs ?? 15 * 60_000;
    this.lockoutMs = options.lockoutMs ?? 15 * 60_000;
    this.now = options.now ?? Date.now;
  }

  /** Returns retry-after seconds if locked out, or 0 when allowed. */
  checkLocked(key: string): number {
    const now = this.now();
    this.prune(now);
    const b = this.buckets.get(key);
    if (!b) return 0;
    if (b.lockedUntil > now) return Math.max(1, Math.ceil((b.lockedUntil - now) / 1000));
    b.times = b.times.filter((t) => now - t < this.windowMs);
    if (b.times.length === 0) this.buckets.delete(key);
    return 0;
  }

  recordFailure(key: string): void {
    const now = this.now();
    const b = this.buckets.get(key) ?? { times: [], lockedUntil: 0 };
    b.times = b.times.filter((t) => now - t < this.windowMs);
    b.times.push(now);
    if (b.times.length >= this.maxFailures) {
      b.lockedUntil = now + this.lockoutMs;
    }
    this.buckets.set(key, b);
  }

  recordSuccess(key: string): void {
    this.buckets.delete(key);
  }

  private prune(now: number): void {
    if (this.buckets.size < 256) return;
    for (const [k, b] of this.buckets) {
      if (b.lockedUntil <= now && b.times.every((t) => now - t >= this.windowMs)) {
        this.buckets.delete(k);
      }
    }
  }
}
