/**
 * Drive share links (ported from quant-drive share_links): a random capability token, stored only
 * as its SHA-256 hash, with a required expiry, revocation, a download toggle and an optional scrypt
 * password. Share links are read-only (viewer).
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const DRIVE_SHARE_DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;
export const DRIVE_SHARE_MIN_TTL_SECONDS = 60;
export const DRIVE_SHARE_MAX_TTL_SECONDS = 30 * 24 * 60 * 60;
export const DRIVE_SHARE_MAX_PASSWORD_LENGTH = 256;

const TOKEN_PREFIX = 'qds_';
const TOKEN_RE = /^qds_[A-Za-z0-9_-]{43}$/;
const SCRYPT_KEYLEN = 32;

export const DRIVE_SHARES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS drive_share_links (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    file_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer')),
    allow_download INTEGER NOT NULL DEFAULT 1 CHECK (allow_download IN (0, 1)),
    password_hash TEXT,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    revoked_by TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_drive_share_links_file ON drive_share_links (file_id, created_at DESC);
`;

export function newShareToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function isShareTokenShape(token: string): boolean {
  return TOKEN_RE.test(token);
}

export function hashShareToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function hashSharePassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifySharePassword(password: string, stored: string): boolean {
  const [scheme, salt, expectedHex] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !expectedHex) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN);
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export interface DriveShareLink {
  id: string;
  ownerId: string;
  fileId: string;
  role: 'viewer';
  allowDownload: boolean;
  hasPassword: boolean;
  expiresAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  createdBy: string;
  createdAt: string;
}

interface ShareRow {
  id: string;
  owner_id: string;
  file_id: string;
  token_hash: string;
  role: string;
  allow_download: number;
  password_hash: string | null;
  expires_at: string;
  revoked_at: string | null;
  revoked_by: string | null;
  created_by: string;
  created_at: string;
}

function toShare(row: ShareRow): DriveShareLink {
  return {
    id: row.id,
    ownerId: row.owner_id,
    fileId: row.file_id,
    role: 'viewer',
    allowDownload: Number(row.allow_download) === 1,
    hasPassword: Boolean(row.password_hash),
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at ?? null,
    revokedBy: row.revoked_by ?? null,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

export class DriveShareStore {
  constructor(private readonly db: DatabaseSync) {}

  /** Creates a link and returns the raw token once. Only its hash is stored. */
  create(input: {
    ownerId: string;
    fileId: string;
    createdBy: string;
    allowDownload: boolean;
    passwordHash: string | null;
    expiresAt: string;
    nowIso: string;
  }): { share: DriveShareLink; token: string } {
    const token = newShareToken();
    const id = `shr_${randomBytes(16).toString('hex')}`;
    this.db
      .prepare(
        `INSERT INTO drive_share_links (id, owner_id, file_id, token_hash, role, allow_download, password_hash, expires_at, revoked_at, revoked_by, created_by, created_at)
         VALUES (?, ?, ?, ?, 'viewer', ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(id, input.ownerId, input.fileId, hashShareToken(token), input.allowDownload ? 1 : 0, input.passwordHash, input.expiresAt, input.createdBy, input.nowIso);
    return { share: this.get(id) as DriveShareLink, token };
  }

  get(id: string): DriveShareLink | null {
    const row = this.db.prepare('SELECT * FROM drive_share_links WHERE id = ?').get(id) as unknown as ShareRow | undefined;
    return row ? toShare(row) : null;
  }

  /** The link for a raw token when it exists, is not revoked and has not expired; otherwise null. */
  findActiveByToken(token: string, nowIso: string): { share: DriveShareLink; passwordHash: string | null } | null {
    const row = this.db
      .prepare('SELECT * FROM drive_share_links WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?')
      .get(hashShareToken(token), nowIso) as unknown as ShareRow | undefined;
    return row ? { share: toShare(row), passwordHash: row.password_hash ?? null } : null;
  }

  listForFile(fileId: string): DriveShareLink[] {
    const rows = this.db
      .prepare('SELECT * FROM drive_share_links WHERE file_id = ? ORDER BY created_at DESC, id DESC')
      .all(fileId) as unknown as ShareRow[];
    return rows.map(toShare);
  }

  /** Marks a link revoked. Idempotent: an already revoked link keeps its first revocation. */
  revoke(id: string, revokedBy: string, nowIso: string): void {
    this.db
      .prepare('UPDATE drive_share_links SET revoked_at = COALESCE(revoked_at, ?), revoked_by = COALESCE(revoked_by, ?) WHERE id = ?')
      .run(nowIso, revokedBy, id);
  }

  deleteForFile(fileId: string): void {
    this.db.prepare('DELETE FROM drive_share_links WHERE file_id = ?').run(fileId);
  }
}
