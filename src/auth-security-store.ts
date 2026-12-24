/**
 * SQLite state for account security: session registry, sign-in throttling counters,
 * password reset codes, WebAuthn user handles, passkeys and single-use ceremony challenges.
 *
 * All times are unix seconds. Every query uses bound parameters.
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { configureSqliteConnection } from './sqlite-pragmas.js';

export interface SessionRecord {
  id: string;
  ownerId: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  userAgent: string | null;
  clientLabel: string | null;
  revokedAt: number | null;
}

export interface PasskeyRecord {
  /** base64url credential id */
  id: string;
  ownerId: string;
  name: string;
  /** COSE public key, base64url */
  publicKey: string;
  alg: number;
  signCount: number;
  transports: string[];
  backedUp: boolean;
  deviceType: 'multiDevice' | 'singleDevice';
  createdAt: number;
  lastUsedAt: number | null;
}

export interface ChallengeRecord {
  id: string;
  kind: 'register' | 'login';
  challenge: string;
  ownerId: string | null;
  origin: string;
  rpId: string;
  expiresAt: number;
}

export interface ResetRequestRecord {
  /** random request id returned to whoever asked for the code */
  id: string;
  ownerId: string;
  codeHash: string;
  expiresAt: number;
}

export class AuthSecurityStoreError extends Error {
  constructor(
    readonly code: 'PASSKEY_EXISTS',
    message: string,
  ) {
    super(message);
    this.name = 'AuthSecurityStoreError';
  }
}

type Row = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === 'string' ? v : String(v ?? ''));
const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : Number(v ?? 0));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : str(v));

function parseTransports(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

function toSession(row: Row): SessionRecord {
  return {
    id: str(row['id']),
    ownerId: str(row['owner_id']),
    createdAt: num(row['created_at']),
    lastSeenAt: num(row['last_seen_at']),
    expiresAt: num(row['expires_at']),
    userAgent: strOrNull(row['user_agent']),
    clientLabel: strOrNull(row['client_label']),
    revokedAt: numOrNull(row['revoked_at']),
  };
}

function toPasskey(row: Row): PasskeyRecord {
  return {
    id: str(row['id']),
    ownerId: str(row['owner_id']),
    name: str(row['name']),
    publicKey: str(row['public_key']),
    alg: num(row['alg']),
    signCount: num(row['sign_count']),
    transports: parseTransports(row['transports']),
    backedUp: num(row['backed_up']) === 1,
    deviceType: row['device_type'] === 'multiDevice' ? 'multiDevice' : 'singleDevice',
    createdAt: num(row['created_at']),
    lastUsedAt: numOrNull(row['last_used_at']),
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS as_sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT,
  client_label TEXT,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS as_sessions_owner ON as_sessions(owner_id);
CREATE TABLE IF NOT EXISTS as_owner_state (
  owner_id TEXT PRIMARY KEY,
  sessions_valid_after INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS as_counters (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS as_reset_requests (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS as_reset_requests_owner ON as_reset_requests(owner_id);
CREATE TABLE IF NOT EXISTS as_webauthn_users (
  owner_id TEXT PRIMARY KEY,
  user_handle TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS as_passkeys (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  public_key TEXT NOT NULL,
  alg INTEGER NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  transports TEXT NOT NULL DEFAULT '[]',
  backed_up INTEGER NOT NULL DEFAULT 0,
  device_type TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS as_passkeys_owner ON as_passkeys(owner_id);
CREATE TABLE IF NOT EXISTS as_challenges (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  challenge TEXT NOT NULL,
  owner_id TEXT,
  origin TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
`;

export class AuthSecurityStore {
  private readonly db: DatabaseSync;

  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    // FULL, not NORMAL: a session revocation or reset-token use must not come back after a power
    // loss or OS crash.
    configureSqliteConnection(this.db, path, { synchronous: 'FULL' });
    this.db.exec(SCHEMA);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // already closed
    }
  }

  private run(sql: string, ...params: SQLInputValue[]): number {
    return num(this.db.prepare(sql).run(...params).changes);
  }

  private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  recordSession(r: Omit<SessionRecord, 'revokedAt' | 'lastSeenAt'>): void {
    this.run(
      `INSERT OR IGNORE INTO as_sessions (id, owner_id, created_at, last_seen_at, expires_at, user_agent, client_label, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      r.id,
      r.ownerId,
      r.createdAt,
      r.createdAt,
      r.expiresAt,
      r.userAgent,
      r.clientLabel,
    );
  }

  touchSession(id: string, now: number): void {
    this.run('UPDATE as_sessions SET last_seen_at = ? WHERE id = ? AND ? - last_seen_at >= 60', now, id, now);
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.get('SELECT * FROM as_sessions WHERE id = ?', id);
    return row ? toSession(row) : undefined;
  }

  listActiveSessions(ownerId: string, now: number): SessionRecord[] {
    const validAfter = this.getSessionsValidAfter(ownerId);
    return this.all(
      `SELECT * FROM as_sessions
       WHERE owner_id = ? AND revoked_at IS NULL AND expires_at > ? AND created_at >= ?
       ORDER BY last_seen_at DESC LIMIT 100`,
      ownerId,
      now,
      validAfter,
    ).map(toSession);
  }

  revokeSession(ownerId: string, id: string, now: number): boolean {
    return this.run('UPDATE as_sessions SET revoked_at = ? WHERE owner_id = ? AND id = ? AND revoked_at IS NULL', now, ownerId, id) > 0;
  }

  revokeOtherSessions(ownerId: string, keepId: string, now: number): number {
    return this.run(
      'UPDATE as_sessions SET revoked_at = ? WHERE owner_id = ? AND id != ? AND revoked_at IS NULL AND expires_at > ?',
      now,
      ownerId,
      keepId,
      now,
    );
  }

  revokeAllSessions(ownerId: string, now: number): number {
    return this.run(
      'UPDATE as_sessions SET revoked_at = ? WHERE owner_id = ? AND revoked_at IS NULL AND expires_at > ?',
      now,
      ownerId,
      now,
    );
  }

  getSessionsValidAfter(ownerId: string): number {
    const row = this.get('SELECT sessions_valid_after FROM as_owner_state WHERE owner_id = ?', ownerId);
    return row ? num(row['sessions_valid_after']) : 0;
  }

  setSessionsValidAfter(ownerId: string, epochSeconds: number): void {
    this.run(
      `INSERT INTO as_owner_state (owner_id, sessions_valid_after) VALUES (?, ?)
       ON CONFLICT(owner_id) DO UPDATE SET sessions_valid_after = MAX(sessions_valid_after, excluded.sessions_valid_after)`,
      ownerId,
      epochSeconds,
    );
  }

  // -------------------------------------------------------------------------
  // Fixed-window counters
  // -------------------------------------------------------------------------

  hitCounter(key: string, windowSeconds: number, now: number): number {
    this.run(
      `INSERT INTO as_counters (key, count, reset_at) VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN reset_at <= ? THEN 1 ELSE count + 1 END,
         reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END`,
      key,
      now + windowSeconds,
      now,
      now,
    );
    return this.peekCounter(key, now).count;
  }

  peekCounter(key: string, now: number): { count: number; resetAt: number } {
    const row = this.get('SELECT count, reset_at FROM as_counters WHERE key = ?', key);
    if (!row || num(row['reset_at']) <= now) return { count: 0, resetAt: now };
    return { count: num(row['count']), resetAt: num(row['reset_at']) };
  }

  clearCounter(key: string): void {
    this.run('DELETE FROM as_counters WHERE key = ?', key);
  }

  // -------------------------------------------------------------------------
  // Password reset codes
  // -------------------------------------------------------------------------

  /**
   * Each forgot-password request gets its own row, keyed by a random request id that only the
   * requester holds. Wrong guesses count against that row alone, so a stranger who knows the
   * victim's email cannot burn the code the victim is about to type.
   */
  putResetRequest(r: ResetRequestRecord): void {
    this.run(
      'INSERT INTO as_reset_requests (id, owner_id, code_hash, expires_at, attempts) VALUES (?, ?, ?, ?, 0)',
      r.id,
      r.ownerId,
      r.codeHash,
      r.expiresAt,
    );
  }

  getResetRequest(id: string): (ResetRequestRecord & { attempts: number }) | undefined {
    const row = this.get('SELECT id, owner_id, code_hash, expires_at, attempts FROM as_reset_requests WHERE id = ?', id);
    return row
      ? {
          id: str(row['id']),
          ownerId: str(row['owner_id']),
          codeHash: str(row['code_hash']),
          expiresAt: num(row['expires_at']),
          attempts: num(row['attempts']),
        }
      : undefined;
  }

  incrementResetAttempts(id: string): number {
    this.run('UPDATE as_reset_requests SET attempts = attempts + 1 WHERE id = ?', id);
    return this.getResetRequest(id)?.attempts ?? 0;
  }

  deleteResetRequest(id: string): void {
    this.run('DELETE FROM as_reset_requests WHERE id = ?', id);
  }

  /** Drops every outstanding reset request for the owner (after a successful reset). */
  deleteResetRequestsForOwner(ownerId: string): void {
    this.run('DELETE FROM as_reset_requests WHERE owner_id = ?', ownerId);
  }

  // -------------------------------------------------------------------------
  // WebAuthn user handles
  // -------------------------------------------------------------------------

  getOrCreateUserHandle(ownerId: string, create: () => string): string {
    const existing = this.get('SELECT user_handle FROM as_webauthn_users WHERE owner_id = ?', ownerId);
    if (existing) return str(existing['user_handle']);
    this.run('INSERT OR IGNORE INTO as_webauthn_users (owner_id, user_handle) VALUES (?, ?)', ownerId, create());
    return str(this.get('SELECT user_handle FROM as_webauthn_users WHERE owner_id = ?', ownerId)?.['user_handle']);
  }

  findOwnerByUserHandle(handle: string): string | undefined {
    const row = this.get('SELECT owner_id FROM as_webauthn_users WHERE user_handle = ?', handle);
    return row ? str(row['owner_id']) : undefined;
  }

  // -------------------------------------------------------------------------
  // Passkeys
  // -------------------------------------------------------------------------

  addPasskey(r: PasskeyRecord): void {
    const changes = this.run(
      `INSERT OR IGNORE INTO as_passkeys
         (id, owner_id, name, public_key, alg, sign_count, transports, backed_up, device_type, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      r.id,
      r.ownerId,
      r.name,
      r.publicKey,
      r.alg,
      r.signCount,
      JSON.stringify(r.transports),
      r.backedUp ? 1 : 0,
      r.deviceType,
      r.createdAt,
      r.lastUsedAt,
    );
    if (changes === 0) throw new AuthSecurityStoreError('PASSKEY_EXISTS', 'This passkey is already registered');
  }

  getPasskey(id: string): PasskeyRecord | undefined {
    const row = this.get('SELECT * FROM as_passkeys WHERE id = ?', id);
    return row ? toPasskey(row) : undefined;
  }

  listPasskeys(ownerId: string): PasskeyRecord[] {
    return this.all('SELECT * FROM as_passkeys WHERE owner_id = ? ORDER BY created_at ASC, id ASC', ownerId).map(toPasskey);
  }

  countPasskeys(ownerId: string): number {
    return num(this.get('SELECT COUNT(*) AS n FROM as_passkeys WHERE owner_id = ?', ownerId)?.['n']);
  }

  renamePasskey(ownerId: string, id: string, name: string): PasskeyRecord | undefined {
    if (this.run('UPDATE as_passkeys SET name = ? WHERE owner_id = ? AND id = ?', name, ownerId, id) === 0) return undefined;
    return this.getPasskey(id);
  }

  deletePasskey(ownerId: string, id: string): boolean {
    return this.run('DELETE FROM as_passkeys WHERE owner_id = ? AND id = ?', ownerId, id) > 0;
  }

  recordPasskeyUse(id: string, signCount: number, backedUp: boolean, now: number): void {
    this.run('UPDATE as_passkeys SET sign_count = ?, backed_up = ?, last_used_at = ? WHERE id = ?', signCount, backedUp ? 1 : 0, now, id);
  }

  // -------------------------------------------------------------------------
  // Challenges (single use)
  // -------------------------------------------------------------------------

  putChallenge(r: ChallengeRecord): void {
    this.run(
      'INSERT INTO as_challenges (id, kind, challenge, owner_id, origin, rp_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      r.id,
      r.kind,
      r.challenge,
      r.ownerId,
      r.origin,
      r.rpId,
      r.expiresAt,
    );
  }

  /** Removes and returns the challenge. A second call, or an expired challenge, returns undefined. */
  takeChallenge(id: string, now: number): ChallengeRecord | undefined {
    const row = this.get('SELECT * FROM as_challenges WHERE id = ?', id);
    if (!row) return undefined;
    // Only the caller whose DELETE removed the row may use it.
    if (this.run('DELETE FROM as_challenges WHERE id = ?', id) === 0) return undefined;
    const record: ChallengeRecord = {
      id: str(row['id']),
      kind: row['kind'] === 'register' ? 'register' : 'login',
      challenge: str(row['challenge']),
      ownerId: strOrNull(row['owner_id']),
      origin: str(row['origin']),
      rpId: str(row['rp_id']),
      expiresAt: num(row['expires_at']),
    };
    return record.expiresAt > now ? record : undefined;
  }

  pruneExpired(now: number): void {
    this.run('DELETE FROM as_challenges WHERE expires_at <= ?', now);
    this.run('DELETE FROM as_reset_requests WHERE expires_at <= ?', now);
    this.run('DELETE FROM as_counters WHERE reset_at <= ?', now);
    this.run('DELETE FROM as_sessions WHERE expires_at <= ?', now - 86400);
  }
}
