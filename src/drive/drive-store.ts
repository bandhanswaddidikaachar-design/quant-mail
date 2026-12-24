/** QuantDrive metadata store: separate SQLite database (drive.sqlite). */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { configureSqliteConnection, isMemoryPath } from '../sqlite-pragmas.js';
import { DEFAULT_QUOTA_LIMIT_BYTES } from './drive-config.js';
import { RouteError } from '../route-context.js';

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
}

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
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM files WHERE id = ? AND owner_id = ?').get(id, ownerId) as unknown as FileRow | undefined;
      if (!row) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const file = toFile(row);
      this.db.prepare('DELETE FROM files WHERE id = ? AND owner_id = ?').run(id, ownerId);
      if (file.status === 'ready') {
        this.db.prepare('UPDATE quota SET used = MAX(0, used - ?) WHERE owner_id = ?').run(file.size, ownerId);
      } else {
        this.db.prepare('UPDATE quota SET reserved = MAX(0, reserved - ?) WHERE owner_id = ?').run(file.size, ownerId);
      }
      this.db.prepare('DELETE FROM upload_claims WHERE file_id = ?').run(id);
      this.db.exec('COMMIT');
      return file;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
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
