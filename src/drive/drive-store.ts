/** QuantDrive metadata store: separate SQLite database (drive.sqlite). */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { configureSqliteConnection, isMemoryPath } from '../sqlite-pragmas.js';
import { randomBytes } from 'node:crypto';
import { DEFAULT_QUOTA_LIMIT_BYTES, driveObjectKey } from './drive-config.js';
import { RouteError } from '../route-context.js';
import { DRIVE_ACL_SCHEMA, type DriveGrantRole } from './drive-acl.js';
import { DRIVE_SHARES_SCHEMA } from './drive-shares.js';

/** drive_meta.schema_version after migrate(). 1 = original flat files table, 2 = versions/ACL/shares/multipart. */
export const DRIVE_SCHEMA_VERSION = 2;

export type DriveFileStatus = 'pending' | 'ready';

export interface DriveFileRecord {
  id: string;
  ownerId: string;
  name: string;
  size: number;
  mime: string;
  status: DriveFileStatus;
  createdAt: string;
  parentId: string | null;
  /** Current version number; 0 for a pending file or a ready row that has no version rows yet. */
  currentVersion: number;
}

export interface DriveVersionRecord {
  id: string;
  fileId: string;
  ownerId: string;
  versionNum: number;
  /** R2 key holding this version's bytes. Version 1 of a single-PUT file is the legacy `<owner>/<fileId>`. */
  objectKey: string;
  size: number;
  mime: string;
  /** Not verified server side yet (bytes go straight to R2); null for every current row. */
  blobSha256: string | null;
  restoredFromVersionId: string | null;
  createdBy: string;
  createdAt: string;
}

export type DriveSessionStatus = 'active' | 'completed' | 'aborted' | 'expired';

export interface DriveUploadSession {
  id: string;
  /** File owner: quota and object key prefix. */
  ownerId: string;
  /** Uploader; the only user who can drive the session. */
  createdBy: string;
  fileId: string;
  isNewFile: boolean;
  name: string;
  mime: string;
  parentId: string | null;
  size: number;
  partSize: number;
  partCount: number;
  objectKey: string;
  storageUploadId: string;
  status: DriveSessionStatus;
  completingAt: string | null;
  versionNum: number | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface DrivePurgeResult {
  file: DriveFileRecord;
  /** Every distinct R2 key the file's versions used (the legacy key for pending or unversioned rows). */
  objectKeys: string[];
  /** Active new-version sessions on this file that were aborted; their R2 multipart uploads need aborting. */
  abortedSessions: DriveUploadSession[];
}

export interface DriveSharedFile {
  file: DriveFileRecord;
  role: DriveGrantRole;
  expiresAt: string | null;
}

export interface DriveQuota {
  ownerId: string;
  used: number;
  reserved: number;
  limit: number;
}

export interface DriveOrphan {
  key: string;
  ownerId: string;
  reason: string;
  createdAt: string;
  attempts: number;
}

export interface ExpiredRelease {
  ownerId: string;
  id: string;
  size: number;
}

export interface DriveQuotaUsage extends DriveQuota {
  available: number;
}

interface FileRow {
  id: string;
  owner_id: string;
  name: string;
  size: number;
  mime: string;
  status: string;
  created_at: string;
  parent_id: string | null;
  current_version_num?: number | null;
}

interface VersionRow {
  id: string;
  file_id: string;
  owner_id: string;
  version_num: number;
  object_key: string;
  size: number;
  mime: string;
  blob_sha256: string | null;
  restored_from_version_id: string | null;
  created_by: string;
  created_at: string;
}

interface SessionRow {
  id: string;
  owner_id: string;
  created_by: string;
  file_id: string;
  is_new_file: number;
  name: string;
  mime: string;
  parent_id: string | null;
  size: number;
  part_size: number;
  part_count: number;
  object_key: string;
  storage_upload_id: string;
  status: string;
  completing_at: string | null;
  version_num: number | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

function toVersion(row: VersionRow): DriveVersionRecord {
  return {
    id: row.id,
    fileId: row.file_id,
    ownerId: row.owner_id,
    versionNum: Number(row.version_num),
    objectKey: row.object_key,
    size: Number(row.size),
    mime: row.mime,
    blobSha256: row.blob_sha256 ?? null,
    restoredFromVersionId: row.restored_from_version_id ?? null,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

function toSession(row: SessionRow): DriveUploadSession {
  const status = row.status;
  return {
    id: row.id,
    ownerId: row.owner_id,
    createdBy: row.created_by,
    fileId: row.file_id,
    isNewFile: Number(row.is_new_file) === 1,
    name: row.name,
    mime: row.mime,
    parentId: row.parent_id ?? null,
    size: Number(row.size),
    partSize: Number(row.part_size),
    partCount: Number(row.part_count),
    objectKey: row.object_key,
    storageUploadId: row.storage_upload_id,
    status: status === 'completed' || status === 'aborted' || status === 'expired' ? status : 'active',
    completingAt: row.completing_at ?? null,
    versionNum: row.version_num === null || row.version_num === undefined ? null : Number(row.version_num),
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Deterministic id of the backfilled / single-PUT version 1, so backfill and complete never duplicate it. */
function versionOneId(fileId: string): string {
  return `ver1_${fileId}`;
}

const VERSIONS_SCHEMA = `
  -- Immutable history of a file's bytes. Rows are never updated; they are deleted only together with
  -- their file (hard delete).
  CREATE TABLE IF NOT EXISTS file_versions (
    id TEXT PRIMARY KEY,
    file_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    version_num INTEGER NOT NULL CHECK (version_num >= 1),
    object_key TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    mime TEXT NOT NULL,
    blob_sha256 TEXT,
    restored_from_version_id TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (file_id, version_num)
  );
  CREATE INDEX IF NOT EXISTS idx_file_versions_key ON file_versions (object_key);
  CREATE TRIGGER IF NOT EXISTS trg_file_versions_no_update
    BEFORE UPDATE ON file_versions
    BEGIN
      SELECT RAISE(ABORT, 'file_versions is immutable');
    END;
  -- Resumable multipart uploads. R2 ListParts is the record of which parts arrived, so parts are not
  -- stored here. Bytes are reserved in quota while the session is active.
  CREATE TABLE IF NOT EXISTS drive_upload_sessions (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    file_id TEXT NOT NULL,
    is_new_file INTEGER NOT NULL CHECK (is_new_file IN (0, 1)),
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    parent_id TEXT,
    size INTEGER NOT NULL CHECK (size >= 0),
    part_size INTEGER NOT NULL,
    part_count INTEGER NOT NULL,
    object_key TEXT NOT NULL,
    storage_upload_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'aborted', 'expired')),
    completing_at TEXT,
    storage_cleaned INTEGER NOT NULL DEFAULT 0,
    cleanup_attempts INTEGER NOT NULL DEFAULT 0,
    version_num INTEGER,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_drive_sessions_status ON drive_upload_sessions (status, expires_at);
  CREATE INDEX IF NOT EXISTS idx_drive_sessions_key ON drive_upload_sessions (object_key);
  CREATE TABLE IF NOT EXISTS drive_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

interface QuotaRow {
  owner_id: string;
  used: number;
  reserved: number;
  limit: number;
}

function toFile(row: FileRow): DriveFileRecord {
  return {
    id: row.id,
    ownerId: row.owner_id,
    name: row.name,
    size: Number(row.size),
    mime: row.mime,
    status: row.status === 'ready' ? 'ready' : 'pending',
    createdAt: row.created_at,
    parentId: row.parent_id ?? null,
    currentVersion: Number(row.current_version_num ?? 0),
  };
}

function toQuota(row: QuotaRow): DriveQuota {
  return {
    ownerId: row.owner_id,
    used: Number(row.used),
    reserved: Number(row.reserved),
    limit: Number(row.limit),
  };
}

export function withAvailable(q: DriveQuota): DriveQuotaUsage {
  return { ...q, available: Math.max(0, q.limit - q.used - q.reserved) };
}

export class DriveStore {
  readonly db: DatabaseSync;
  private closed = false;
  private readonly defaultLimit: number;

  constructor(dbPath: string | undefined = ':memory:', opts: { defaultLimitBytes?: number } = {}) {
    this.defaultLimit = opts.defaultLimitBytes ?? DEFAULT_QUOTA_LIMIT_BYTES;
    if (!isMemoryPath(dbPath)) {
      try {
        mkdirSync(dirname(dbPath), { recursive: true });
      } catch {
        // dirname may be "." or already present
      }
    }
    this.db = new DatabaseSync(dbPath ?? ':memory:');
    configureSqliteConnection(this.db, dbPath, { synchronous: 'FULL' });
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        name TEXT NOT NULL,
        size INTEGER NOT NULL,
        mime TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'ready')),
        created_at TEXT NOT NULL,
        parent_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_drive_files_owner_created
        ON files (owner_id, created_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS quota (
        owner_id TEXT PRIMARY KEY,
        used INTEGER NOT NULL DEFAULT 0,
        reserved INTEGER NOT NULL DEFAULT 0,
        "limit" INTEGER NOT NULL DEFAULT ${DEFAULT_QUOTA_LIMIT_BYTES}
      );
      -- Objects left in R2 without a ready file row (size mismatch, failed delete). No reaper in
      -- this slice; a later reaper retries deletion by key and bumps attempts.
      CREATE TABLE IF NOT EXISTS orphans (
        key TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
      );
      -- Short-lived lease taken by /complete so the reaper never releases a row mid-verification.
      CREATE TABLE IF NOT EXISTS upload_claims (
        file_id TEXT PRIMARY KEY,
        claimed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_drive_files_pending
        ON files (created_at) WHERE status = 'pending';
    `);
    this.migrateV2();
  }

  private hasColumn(table: string, column: string): boolean {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
    return cols.some((c) => c.name === column);
  }

  /**
   * Additive, idempotent schema v2: new columns are added only when missing, new tables use IF NOT
   * EXISTS, and existing rows are never rewritten except to set current_version_num after the backfill.
   * Every ready file without versions gets version 1 pointing at its legacy `<owner>/<fileId>` key.
   * No R2 object is copied, moved or deleted.
   */
  private migrateV2(): void {
    this.tx(() => {
      if (!this.hasColumn('files', 'current_version_num')) {
        this.db.exec('ALTER TABLE files ADD COLUMN current_version_num INTEGER NOT NULL DEFAULT 0');
      }
      if (!this.hasColumn('files', 'updated_at')) {
        this.db.exec('ALTER TABLE files ADD COLUMN updated_at TEXT');
      }
      this.db.exec(VERSIONS_SCHEMA);
      this.db.exec(DRIVE_ACL_SCHEMA);
      this.db.exec(DRIVE_SHARES_SCHEMA);
      this.backfillVersionOne(null);
      this.db
        .prepare("INSERT INTO drive_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(String(DRIVE_SCHEMA_VERSION));
    });
  }

  /** Gives ready files with no version rows a version 1 at the legacy key. `fileId` null = every file. */
  private backfillVersionOne(fileId: string | null): void {
    const scope = fileId === null ? '' : ' AND f.id = ?';
    const params = fileId === null ? [] : [fileId];
    this.db
      .prepare(
        `INSERT OR IGNORE INTO file_versions (id, file_id, owner_id, version_num, object_key, size, mime, blob_sha256, restored_from_version_id, created_by, created_at)
         SELECT 'ver1_' || f.id, f.id, f.owner_id, 1, f.owner_id || '/' || f.id, f.size, f.mime, NULL, NULL, f.owner_id, f.created_at
         FROM files f
         WHERE f.status = 'ready' AND NOT EXISTS (SELECT 1 FROM file_versions v WHERE v.file_id = f.id)${scope}`,
      )
      .run(...params);
    this.db
      .prepare(
        `UPDATE files SET current_version_num = (SELECT MAX(version_num) FROM file_versions v WHERE v.file_id = files.id)
         WHERE status = 'ready' AND current_version_num = 0
           AND EXISTS (SELECT 1 FROM file_versions v WHERE v.file_id = files.id)${fileId === null ? '' : ' AND id = ?'}`,
      )
      .run(...params);
  }

  schemaVersion(): number {
    const row = this.db.prepare("SELECT value FROM drive_meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
    return row ? Number(row.value) : 1;
  }

  /** Runs fn in BEGIN IMMEDIATE ... COMMIT, rolling back on any throw. */
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback errors
      }
      throw err;
    }
  }

  private ensureQuotaRow(ownerId: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO quota (owner_id, used, reserved, "limit") VALUES (?, 0, 0, ?)')
      .run(ownerId, this.defaultLimit);
  }

  getQuota(ownerId: string): DriveQuotaUsage {
    this.ensureQuotaRow(ownerId);
    const row = this.db.prepare('SELECT owner_id, used, reserved, "limit" AS "limit" FROM quota WHERE owner_id = ?').get(ownerId) as
      | QuotaRow
      | undefined;
    return withAvailable(toQuota(row ?? { owner_id: ownerId, used: 0, reserved: 0, limit: this.defaultLimit }));
  }

  /** Atomically checks quota, reserves bytes and inserts a pending file row. Throws 413 QUOTA_EXCEEDED. */
  reserveUpload(input: { id: string; ownerId: string; name: string; size: number; mime: string; parentId: string | null; createdAt: string }): {
    file: DriveFileRecord;
    quota: DriveQuotaUsage;
  } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureQuotaRow(input.ownerId);
      const q = this.db
        .prepare('SELECT owner_id, used, reserved, "limit" AS "limit" FROM quota WHERE owner_id = ?')
        .get(input.ownerId) as unknown as QuotaRow;
      const used = Number(q.used);
      const reserved = Number(q.reserved);
      const limit = Number(q.limit);
      if (input.size > limit - used - reserved) {
        throw new RouteError('QUOTA_EXCEEDED', 413, 'Drive storage quota exceeded');
      }
      this.db.prepare('UPDATE quota SET reserved = reserved + ? WHERE owner_id = ?').run(input.size, input.ownerId);
      this.db
        .prepare(
          'INSERT INTO files (id, owner_id, name, size, mime, status, created_at, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(input.id, input.ownerId, input.name, input.size, input.mime, 'pending', input.createdAt, input.parentId);
      this.db.exec('COMMIT');
      const row = this.db.prepare('SELECT * FROM files WHERE id = ? AND owner_id = ?').get(input.id, input.ownerId) as unknown as FileRow;
      const quota = { ...q, owner_id: input.ownerId, used, reserved: reserved + input.size, limit };
      return { file: toFile(row), quota: withAvailable(toQuota(quota)) };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback errors
      }
      throw err;
    }
  }

  getFile(ownerId: string, id: string): DriveFileRecord | null {
    const row = this.db.prepare('SELECT * FROM files WHERE id = ? AND owner_id = ?').get(id, ownerId) as unknown as FileRow | undefined;
    return row ? toFile(row) : null;
  }

  /** Marks a pending upload ready: moves reserved bytes to used. Idempotent for an already-ready row. */
  completeUpload(ownerId: string, id: string): { file: DriveFileRecord; quota: DriveQuotaUsage } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM files WHERE id = ? AND owner_id = ?').get(id, ownerId) as unknown as FileRow | undefined;
      if (!row) throw new RouteError('UPLOAD_NOT_FOUND', 404, 'Upload not found');
      const file = toFile(row);
      if (file.status !== 'ready') {
        this.ensureQuotaRow(ownerId);
        this.db
          .prepare(
            'UPDATE quota SET reserved = MAX(0, reserved - ?), used = used + ? WHERE owner_id = ?',
          )
          .run(file.size, file.size, ownerId);
        this.db.prepare("UPDATE files SET status = 'ready' WHERE id = ? AND owner_id = ?").run(id, ownerId);
        // Single-PUT files keep their legacy key as version 1.
        this.backfillVersionOne(id);
      }
      this.db.prepare('DELETE FROM upload_claims WHERE file_id = ?').run(id);
      this.db.exec('COMMIT');
      const updated = this.getFile(ownerId, id);
      return { file: updated ?? { ...file, status: 'ready' }, quota: this.getQuota(ownerId) };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /** Lists ready files newest-first with keyset paging on (created_at DESC, id DESC). */
  listFiles(ownerId: string, opts: { cursor?: { createdAt: string; id: string } | null; limit?: number } = {}): {
    files: DriveFileRecord[];
    nextCursor: { createdAt: string; id: string } | null;
  } {
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
    const cursor = opts.cursor ?? null;
    let rows: FileRow[];
    if (cursor) {
      rows = this.db
        .prepare(
          `SELECT * FROM files
           WHERE owner_id = ? AND status = 'ready'
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(ownerId, cursor.createdAt, cursor.createdAt, cursor.id, limit + 1) as unknown as FileRow[];
    } else {
      rows = this.db
        .prepare(
          `SELECT * FROM files
           WHERE owner_id = ? AND status = 'ready'
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(ownerId, limit + 1) as unknown as FileRow[];
    }
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    const nextCursor = hasMore && last ? { createdAt: last.created_at, id: last.id } : null;
    return { files: page.map(toFile), nextCursor };
  }

  /**
   * Releases a pending upload: drops the row and returns its reserved bytes, in one transaction.
   * Returns 'released', 'missing' (no such owner-scoped row; idempotent) or 'ready' (already complete,
   * left untouched).
   */
  releaseUpload(ownerId: string, id: string): 'released' | 'missing' | 'ready' {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM files WHERE id = ? AND owner_id = ?').get(id, ownerId) as unknown as FileRow | undefined;
      if (!row) {
        this.db.exec('ROLLBACK');
        return 'missing';
      }
      if (row.status === 'ready') {
        this.db.exec('ROLLBACK');
        return 'ready';
      }
      this.db.prepare("DELETE FROM files WHERE id = ? AND owner_id = ? AND status = 'pending'").run(id, ownerId);
      this.db.prepare('UPDATE quota SET reserved = MAX(0, reserved - ?) WHERE owner_id = ?').run(Number(row.size), ownerId);
      this.db.prepare('DELETE FROM upload_claims WHERE file_id = ?').run(id);
      this.db.exec('COMMIT');
      return 'released';
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /** Deletes a file owned by ownerId and releases its quota bytes. Returns deleted record or null. */
  deleteFile(ownerId: string, id: string): DriveFileRecord | null {
    return this.purgeFile(ownerId, id)?.file ?? null;
  }

  /**
   * Hard delete of one owner's file with all of its versions, ACL grants and share links, in one
   * transaction. Releases the bytes of every distinct version object (restores reuse a key, so it is
   * counted once) and aborts active new-version sessions on the file. Returns the keys to remove.
   */
  purgeFile(ownerId: string, id: string): DrivePurgeResult | null {
    return this.tx(() => {
      const row = this.db.prepare('SELECT * FROM files WHERE id = ? AND owner_id = ?').get(id, ownerId) as unknown as FileRow | undefined;
      if (!row) return null;
      const file = toFile(row);
      const legacyKey = driveObjectKey(ownerId, id);
      let objectKeys: string[] = [legacyKey];
      if (file.status === 'ready') {
        const objects = this.db
          .prepare('SELECT object_key, MAX(size) AS size FROM file_versions WHERE file_id = ? AND owner_id = ? GROUP BY object_key ORDER BY object_key')
          .all(id, ownerId) as unknown as Array<{ object_key: string; size: number }>;
        const bytes = objects.length > 0 ? objects.reduce((sum, o) => sum + Number(o.size), 0) : file.size;
        if (objects.length > 0) objectKeys = objects.map((o) => o.object_key);
        this.db.prepare('UPDATE quota SET used = MAX(0, used - ?) WHERE owner_id = ?').run(bytes, ownerId);
      } else {
        this.db.prepare('UPDATE quota SET reserved = MAX(0, reserved - ?) WHERE owner_id = ?').run(file.size, ownerId);
      }
      const sessions = (
        this.db
          .prepare("SELECT * FROM drive_upload_sessions WHERE file_id = ? AND owner_id = ? AND status = 'active'")
          .all(id, ownerId) as unknown as SessionRow[]
      ).map(toSession);
      const nowIso = new Date().toISOString();
      for (const s of sessions) this.endSessionInTx(s, 'aborted', nowIso);
      this.db.prepare('DELETE FROM file_versions WHERE file_id = ? AND owner_id = ?').run(id, ownerId);
      this.db.prepare('DELETE FROM drive_acl WHERE file_id = ?').run(id);
      this.db.prepare('DELETE FROM drive_share_links WHERE file_id = ?').run(id);
      this.db.prepare('DELETE FROM files WHERE id = ? AND owner_id = ?').run(id, ownerId);
      this.db.prepare('DELETE FROM upload_claims WHERE file_id = ?').run(id);
      return { file, objectKeys, abortedSessions: sessions.map((s) => ({ ...s, status: 'aborted' as const })) };
    });
  }

  /** A file by id regardless of owner. Callers must apply ACL checks before exposing it. */
  getFileById(id: string): DriveFileRecord | null {
    const row = this.db.prepare('SELECT * FROM files WHERE id = ?').get(id) as unknown as FileRow | undefined;
    return row ? toFile(row) : null;
  }

  /** Ready files of other owners that `userId` holds an unexpired grant on, newest first. */
  listSharedWith(userId: string, nowIso: string, limit = 200): DriveSharedFile[] {
    const rows = this.db
      .prepare(
        `SELECT f.*, a.role AS acl_role, a.expires_at AS acl_expires_at FROM files f
         JOIN drive_acl a ON a.file_id = f.id
         WHERE a.principal_type = 'user' AND a.principal_id = ? AND (a.expires_at IS NULL OR a.expires_at > ?)
           AND f.status = 'ready' AND f.owner_id <> ?
         ORDER BY f.created_at DESC, f.id DESC LIMIT ?`,
      )
      .all(userId, nowIso, userId, Math.max(1, Math.min(200, Math.floor(limit)))) as unknown as Array<
      FileRow & { acl_role: string; acl_expires_at: string | null }
    >;
    return rows.map((r) => ({ file: toFile(r), role: r.acl_role === 'editor' ? 'editor' : 'viewer', expiresAt: r.acl_expires_at ?? null }));
  }

  // ---------------------------------------------------------------------------------------------
  // Versions
  // ---------------------------------------------------------------------------------------------

  /** Versions of a ready file, newest first. Backfills version 1 for a ready row that has none. */
  listVersions(ownerId: string, fileId: string): DriveVersionRecord[] {
    this.backfillVersionOne(fileId);
    const rows = this.db
      .prepare('SELECT * FROM file_versions WHERE file_id = ? AND owner_id = ? ORDER BY version_num DESC')
      .all(fileId, ownerId) as unknown as VersionRow[];
    return rows.map(toVersion);
  }

  getVersion(ownerId: string, fileId: string, versionNum: number): DriveVersionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM file_versions WHERE file_id = ? AND owner_id = ? AND version_num = ?')
      .get(fileId, ownerId, versionNum) as unknown as VersionRow | undefined;
    return row ? toVersion(row) : null;
  }

  private insertVersion(input: {
    fileId: string;
    ownerId: string;
    versionNum: number;
    objectKey: string;
    size: number;
    mime: string;
    restoredFromVersionId: string | null;
    createdBy: string;
    createdAt: string;
  }): DriveVersionRecord {
    const id = input.versionNum === 1 ? versionOneId(input.fileId) : `ver_${randomBytes(12).toString('hex')}`;
    this.db
      .prepare(
        `INSERT INTO file_versions (id, file_id, owner_id, version_num, object_key, size, mime, blob_sha256, restored_from_version_id, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(id, input.fileId, input.ownerId, input.versionNum, input.objectKey, input.size, input.mime, input.restoredFromVersionId, input.createdBy, input.createdAt);
    return toVersion(this.db.prepare('SELECT * FROM file_versions WHERE id = ?').get(id) as unknown as VersionRow);
  }

  private nextVersionNum(fileId: string): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(version_num), 0) AS n FROM file_versions WHERE file_id = ?').get(fileId) as { n: number };
    return Number(row.n) + 1;
  }

  /**
   * Appends a new version that points at an older version's object, and makes it current. No bytes
   * are copied and quota is unchanged, because the object is already counted.
   */
  restoreVersion(ownerId: string, fileId: string, versionNum: number, actor: string, nowIso: string): { file: DriveFileRecord; version: DriveVersionRecord } {
    return this.tx(() => {
      const row = this.db.prepare('SELECT * FROM files WHERE id = ? AND owner_id = ?').get(fileId, ownerId) as unknown as FileRow | undefined;
      if (!row || row.status !== 'ready') throw new RouteError('FILE_NOT_FOUND', 404, 'File not found');
      this.backfillVersionOne(fileId);
      const target = this.getVersion(ownerId, fileId, versionNum);
      if (!target) throw new RouteError('VERSION_NOT_FOUND', 404, 'Version not found');
      const version = this.insertVersion({
        fileId,
        ownerId,
        versionNum: this.nextVersionNum(fileId),
        objectKey: target.objectKey,
        size: target.size,
        mime: target.mime,
        restoredFromVersionId: target.id,
        createdBy: actor,
        createdAt: nowIso,
      });
      this.db
        .prepare('UPDATE files SET size = ?, mime = ?, current_version_num = ?, updated_at = ? WHERE id = ? AND owner_id = ?')
        .run(target.size, target.mime, version.versionNum, nowIso, fileId, ownerId);
      return { file: this.getFile(ownerId, fileId) as DriveFileRecord, version };
    });
  }

  /** True when a version row or a live (active) session still uses this R2 key. */
  isKeyReferenced(key: string): boolean {
    if (this.db.prepare('SELECT 1 AS x FROM file_versions WHERE object_key = ? LIMIT 1').get(key) !== undefined) return true;
    return this.db.prepare("SELECT 1 AS x FROM drive_upload_sessions WHERE object_key = ? AND status = 'active' LIMIT 1").get(key) !== undefined;
  }

  // ---------------------------------------------------------------------------------------------
  // Multipart upload sessions
  // ---------------------------------------------------------------------------------------------

  /** Atomically reserves `size` bytes in the file owner's quota and inserts an active session. 413 QUOTA_EXCEEDED. */
  createSession(input: {
    id: string;
    ownerId: string;
    createdBy: string;
    fileId: string;
    isNewFile: boolean;
    name: string;
    mime: string;
    parentId: string | null;
    size: number;
    partSize: number;
    partCount: number;
    objectKey: string;
    expiresAt: string;
    nowIso: string;
  }): { session: DriveUploadSession; quota: DriveQuotaUsage } {
    const session = this.tx(() => {
      if (!input.isNewFile) {
        const target = this.db.prepare('SELECT status FROM files WHERE id = ? AND owner_id = ?').get(input.fileId, input.ownerId) as { status: string } | undefined;
        if (!target || target.status !== 'ready') throw new RouteError('FILE_NOT_FOUND', 404, 'File not found');
      }
      this.ensureQuotaRow(input.ownerId);
      const q = this.db.prepare('SELECT owner_id, used, reserved, "limit" AS "limit" FROM quota WHERE owner_id = ?').get(input.ownerId) as unknown as QuotaRow;
      if (input.size > Number(q.limit) - Number(q.used) - Number(q.reserved)) {
        throw new RouteError('QUOTA_EXCEEDED', 413, 'Drive storage quota exceeded');
      }
      this.db.prepare('UPDATE quota SET reserved = reserved + ? WHERE owner_id = ?').run(input.size, input.ownerId);
      this.db
        .prepare(
          `INSERT INTO drive_upload_sessions (id, owner_id, created_by, file_id, is_new_file, name, mime, parent_id, size, part_size, part_count,
             object_key, storage_upload_id, status, completing_at, storage_cleaned, cleanup_attempts, version_num, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'active', NULL, 0, 0, NULL, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.ownerId,
          input.createdBy,
          input.fileId,
          input.isNewFile ? 1 : 0,
          input.name,
          input.mime,
          input.parentId,
          input.size,
          input.partSize,
          input.partCount,
          input.objectKey,
          input.expiresAt,
          input.nowIso,
          input.nowIso,
        );
      return this.getSession(input.id) as DriveUploadSession;
    });
    return { session, quota: this.getQuota(input.ownerId) };
  }

  getSession(id: string): DriveUploadSession | null {
    const row = this.db.prepare('SELECT * FROM drive_upload_sessions WHERE id = ?').get(id) as unknown as SessionRow | undefined;
    return row ? toSession(row) : null;
  }

  setSessionStorageId(id: string, storageUploadId: string, nowIso: string): void {
    this.db.prepare('UPDATE drive_upload_sessions SET storage_upload_id = ?, updated_at = ? WHERE id = ?').run(storageUploadId, nowIso, id);
  }

  /** Lease held by /complete; expiry skips a session with a fresh lease. */
  claimSession(id: string, nowIso: string): void {
    this.db.prepare("UPDATE drive_upload_sessions SET completing_at = ? WHERE id = ? AND status = 'active'").run(nowIso, id);
  }

  releaseSessionClaim(id: string): void {
    this.db.prepare('UPDATE drive_upload_sessions SET completing_at = NULL WHERE id = ?').run(id);
  }

  private endSessionInTx(s: DriveUploadSession, status: 'aborted' | 'expired', nowIso: string): boolean {
    const res = this.db
      .prepare("UPDATE drive_upload_sessions SET status = ?, completing_at = NULL, storage_cleaned = CASE WHEN storage_upload_id = '' THEN 1 ELSE 0 END, updated_at = ? WHERE id = ? AND status = 'active'")
      .run(status, nowIso, s.id);
    if (Number(res.changes) !== 1) return false;
    this.db.prepare('UPDATE quota SET reserved = MAX(0, reserved - ?) WHERE owner_id = ?').run(s.size, s.ownerId);
    return true;
  }

  /** Ends an active session and returns its reserved bytes. False when it was not active. */
  abortSession(id: string, nowIso: string): boolean {
    return this.tx(() => {
      const s = this.getSession(id);
      return s ? this.endSessionInTx(s, 'aborted', nowIso) : false;
    });
  }

  /** Expires active sessions past expires_at with no fresh /complete lease, releasing their bytes. */
  expireSessions(nowIso: string, claimCutoffIso: string, limit = 200): DriveUploadSession[] {
    return this.tx(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM drive_upload_sessions
           WHERE status = 'active' AND expires_at <= ? AND (completing_at IS NULL OR completing_at < ?)
           ORDER BY expires_at ASC, id ASC LIMIT ?`,
        )
        .all(nowIso, claimCutoffIso, Math.max(1, Math.min(1000, Math.floor(limit)))) as unknown as SessionRow[];
      const expired: DriveUploadSession[] = [];
      for (const row of rows) {
        const s = toSession(row);
        if (this.endSessionInTx(s, 'expired', nowIso)) expired.push({ ...s, status: 'expired' });
      }
      return expired;
    });
  }

  /** Ended sessions whose R2 multipart upload has not been confirmed aborted yet. */
  listSessionsToClean(limit: number, maxAttempts: number): DriveUploadSession[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM drive_upload_sessions
         WHERE status IN ('aborted', 'expired') AND storage_cleaned = 0 AND cleanup_attempts < ?
         ORDER BY updated_at ASC, id ASC LIMIT ?`,
      )
      .all(maxAttempts, Math.max(1, Math.min(1000, Math.floor(limit)))) as unknown as SessionRow[];
    return rows.map(toSession);
  }

  markSessionCleaned(id: string): void {
    this.db.prepare('UPDATE drive_upload_sessions SET storage_cleaned = 1 WHERE id = ?').run(id);
  }

  bumpSessionCleanup(id: string): void {
    this.db.prepare('UPDATE drive_upload_sessions SET cleanup_attempts = cleanup_attempts + 1 WHERE id = ?').run(id);
  }

  /**
   * Turns a completed R2 multipart object into a version: a new ready file (version 1) or version n+1
   * of the target file. Reserved bytes move to used. Idempotent for an already completed session.
   * When the target file was deleted meanwhile, the session is aborted, the object tombstoned, and
   * 'file_gone' is returned.
   */
  commitSession(id: string, nowIso: string): { file: DriveFileRecord; version: DriveVersionRecord } | 'file_gone' {
    const result = this.tx((): { file: DriveFileRecord; version: DriveVersionRecord } | 'file_gone' => {
      const s = this.getSession(id);
      if (!s) throw new RouteError('UPLOAD_NOT_FOUND', 404, 'Upload not found');
      if (s.status === 'completed' && s.versionNum !== null) {
        const file = this.getFile(s.ownerId, s.fileId);
        const version = this.getVersion(s.ownerId, s.fileId, s.versionNum);
        if (file && version) return { file, version };
        throw new RouteError('FILE_NOT_FOUND', 404, 'File not found');
      }
      if (s.status !== 'active') throw new RouteError('UPLOAD_NOT_ACTIVE', 409, `Upload is ${s.status}`);
      let versionNum = 1;
      if (s.isNewFile) {
        this.db
          .prepare(
            `INSERT INTO files (id, owner_id, name, size, mime, status, created_at, parent_id, current_version_num, updated_at)
             VALUES (?, ?, ?, ?, ?, 'ready', ?, ?, 1, ?)`,
          )
          .run(s.fileId, s.ownerId, s.name, s.size, s.mime, nowIso, s.parentId, nowIso);
      } else {
        const target = this.db.prepare('SELECT status FROM files WHERE id = ? AND owner_id = ?').get(s.fileId, s.ownerId) as { status: string } | undefined;
        if (!target || target.status !== 'ready') {
          this.endSessionInTx(s, 'aborted', nowIso);
          this.markSessionCleaned(s.id);
          this.recordOrphan({ key: s.objectKey, ownerId: s.ownerId, reason: 'version_target_deleted', createdAt: nowIso });
          return 'file_gone';
        }
        // Keep the legacy blob in history before the first new version lands.
        this.backfillVersionOne(s.fileId);
        versionNum = this.nextVersionNum(s.fileId);
        this.db
          .prepare('UPDATE files SET size = ?, mime = ?, current_version_num = ?, updated_at = ? WHERE id = ? AND owner_id = ?')
          .run(s.size, s.mime, versionNum, nowIso, s.fileId, s.ownerId);
      }
      const version = this.insertVersion({
        fileId: s.fileId,
        ownerId: s.ownerId,
        versionNum,
        objectKey: s.objectKey,
        size: s.size,
        mime: s.mime,
        restoredFromVersionId: null,
        createdBy: s.createdBy,
        createdAt: nowIso,
      });
      this.ensureQuotaRow(s.ownerId);
      this.db.prepare('UPDATE quota SET reserved = MAX(0, reserved - ?), used = used + ? WHERE owner_id = ?').run(s.size, s.size, s.ownerId);
      this.db
        .prepare("UPDATE drive_upload_sessions SET status = 'completed', completing_at = NULL, storage_cleaned = 1, version_num = ?, updated_at = ? WHERE id = ?")
        .run(versionNum, nowIso, s.id);
      return { file: this.getFile(s.ownerId, s.fileId) as DriveFileRecord, version };
    });
    return result;
  }

  /** Ends an active session whose object turned out to be wrong, releasing its bytes; storage needs no abort. */
  failSession(id: string, nowIso: string): void {
    this.tx(() => {
      const s = this.getSession(id);
      if (s && this.endSessionInTx(s, 'aborted', nowIso)) this.markSessionCleaned(s.id);
    });
  }

  /**
   * Takes the /complete lease on a pending upload. Returns the owner-scoped file (pending or ready),
   * or null when it does not exist. Only pending rows get a claim.
   */
  claimUpload(ownerId: string, id: string, nowIso: string): DriveFileRecord | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM files WHERE id = ? AND owner_id = ?').get(id, ownerId) as unknown as FileRow | undefined;
      if (!row) {
        this.db.exec('ROLLBACK');
        return null;
      }
      if (row.status === 'pending') {
        this.db
          .prepare('INSERT INTO upload_claims (file_id, claimed_at) VALUES (?, ?) ON CONFLICT(file_id) DO UPDATE SET claimed_at = excluded.claimed_at')
          .run(id, nowIso);
      }
      this.db.exec('COMMIT');
      return toFile(row);
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  releaseClaim(id: string): void {
    this.db.prepare('DELETE FROM upload_claims WHERE file_id = ?').run(id);
  }

  /**
   * Releases abandoned reservations in one transaction: pending rows older than `pendingTtlMs` with no
   * fresh /complete claim. Each deleted row returns its bytes to `reserved` and leaves an R2 tombstone
   * (`upload_expired`). Ready rows are never touched: the DELETE is guarded by status = 'pending' and the
   * quota is only adjusted when that DELETE removed a row. Pass `ownerId` to scope it to one owner.
   */
  releaseExpired(opts: { ownerId?: string; nowMs: number; pendingTtlMs: number; claimTtlMs: number; limit?: number }): ExpiredRelease[] {
    const cutoff = new Date(opts.nowMs - opts.pendingTtlMs).toISOString();
    const claimCutoff = new Date(opts.nowMs - opts.claimTtlMs).toISOString();
    const nowIso = new Date(opts.nowMs).toISOString();
    const limit = Math.max(1, Math.min(1000, Math.floor(opts.limit ?? 500)));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const sql =
        `SELECT f.* FROM files f LEFT JOIN upload_claims c ON c.file_id = f.id
         WHERE f.status = 'pending' AND f.created_at < ? AND (c.claimed_at IS NULL OR c.claimed_at < ?)` +
        (opts.ownerId === undefined ? '' : ' AND f.owner_id = ?') +
        ' ORDER BY f.created_at ASC, f.id ASC LIMIT ?';
      const params: Array<string | number> = [cutoff, claimCutoff];
      if (opts.ownerId !== undefined) params.push(opts.ownerId);
      params.push(limit);
      const rows = this.db.prepare(sql).all(...params) as unknown as FileRow[];
      const released: ExpiredRelease[] = [];
      for (const row of rows) {
        const res = this.db
          .prepare("DELETE FROM files WHERE id = ? AND owner_id = ? AND status = 'pending'")
          .run(row.id, row.owner_id);
        if (Number(res.changes) !== 1) continue;
        this.db.prepare('UPDATE quota SET reserved = MAX(0, reserved - ?) WHERE owner_id = ?').run(Number(row.size), row.owner_id);
        this.db.prepare('DELETE FROM upload_claims WHERE file_id = ?').run(row.id);
        this.recordOrphan({ key: `${row.owner_id}/${row.id}`, ownerId: row.owner_id, reason: 'upload_expired', createdAt: nowIso });
        released.push({ ownerId: row.owner_id, id: row.id, size: Number(row.size) });
      }
      this.db.exec('COMMIT');
      return released;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  /** Tombstones still worth retrying (fewer than `maxAttempts` failed deletes), oldest first. */
  listRetryableOrphans(limit: number, maxAttempts: number): DriveOrphan[] {
    const rows = this.db
      .prepare('SELECT key, owner_id, reason, created_at, attempts FROM orphans WHERE attempts < ? ORDER BY created_at ASC, key ASC LIMIT ?')
      .all(maxAttempts, Math.max(1, Math.min(1000, Math.floor(limit)))) as unknown as Array<{
      key: string;
      owner_id: string;
      reason: string;
      created_at: string;
      attempts: number;
    }>;
    return rows.map((r) => ({ key: r.key, ownerId: r.owner_id, reason: r.reason, createdAt: r.created_at, attempts: Number(r.attempts) }));
  }

  /** Counts one failed cleanup attempt against a tombstone. */
  bumpOrphan(key: string): void {
    this.db.prepare('UPDATE orphans SET attempts = attempts + 1 WHERE key = ?').run(key);
  }

  /** True when any file row (pending or ready) exists for this owner and id. */
  hasFile(ownerId: string, id: string): boolean {
    return this.db.prepare('SELECT 1 AS x FROM files WHERE id = ? AND owner_id = ?').get(id, ownerId) !== undefined;
  }

  /** Records an object that exists or may exist in R2 with no owning file row, for a later reaper. */
  recordOrphan(input: { key: string; ownerId: string; reason: string; createdAt: string }): void {
    this.db
      .prepare(
        `INSERT INTO orphans (key, owner_id, reason, created_at, attempts)
         VALUES (?, ?, ?, ?, 0)
         ON CONFLICT(key) DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at, attempts = attempts + 1`,
      )
      .run(input.key, input.ownerId, input.reason, input.createdAt);
  }

  /** Clears a tombstone once the object has actually been removed from R2. */
  clearOrphan(key: string): void {
    this.db.prepare('DELETE FROM orphans WHERE key = ?').run(key);
  }

  listOrphans(limit = 100): DriveOrphan[] {
    const rows = this.db
      .prepare('SELECT key, owner_id, reason, created_at, attempts FROM orphans ORDER BY created_at ASC, key ASC LIMIT ?')
      .all(Math.max(1, Math.min(1000, Math.floor(limit)))) as unknown as Array<{
      key: string;
      owner_id: string;
      reason: string;
      created_at: string;
      attempts: number;
    }>;
    return rows.map((r) => ({ key: r.key, ownerId: r.owner_id, reason: r.reason, createdAt: r.created_at, attempts: Number(r.attempts) }));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // already closed
    }
  }
}
