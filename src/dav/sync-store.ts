/**
 * DAV sync state store (RFC 6578 sync-collection tokens, monotonic collection revisions,
 * deletion tombstones, resource-name <-> entity-id mapping, and ETag tracking).
 */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { configureSqliteConnection } from '../sqlite-pragmas.js';

export const SYNC_TOKEN_PREFIX = 'https://quantmail.in/ns/sync/';

export interface DavItemRow {
  ownerId: string;
  collectionKey: string;
  resourceName: string;
  entityId: string;
  uid: string;
  etag: string;
  fingerprint: string;
  rev: number;
  deleted: boolean;
  updatedAt: string;
}

export interface LiveEntitySnapshot {
  entityId: string;
  /** Authoritative UID from the backing store, or omitted to preserve the DAV-mapped UID. */
  uid?: string;
  defaultResourceName: string;
  fingerprint: string;
  updatedAt: string;
}

export interface SyncDeltaResult {
  syncToken: string;
  rev: number;
  changes: DavItemRow[];
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS dav_collections (
  owner_id TEXT NOT NULL,
  collection_key TEXT NOT NULL,
  sync_rev INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_id, collection_key)
);

CREATE TABLE IF NOT EXISTS dav_items (
  owner_id TEXT NOT NULL,
  collection_key TEXT NOT NULL,
  resource_name TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  etag TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  rev INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, collection_key, resource_name)
);

CREATE INDEX IF NOT EXISTS idx_dav_items_rev
  ON dav_items (owner_id, collection_key, rev);

CREATE INDEX IF NOT EXISTS idx_dav_items_entity
  ON dav_items (owner_id, collection_key, entity_id);

CREATE INDEX IF NOT EXISTS idx_dav_items_uid
  ON dav_items (owner_id, collection_key, uid);
`;

type RawRow = Record<string, unknown>;

function toItem(row: RawRow): DavItemRow {
  return {
    ownerId: String(row.owner_id),
    collectionKey: String(row.collection_key),
    resourceName: String(row.resource_name),
    entityId: String(row.entity_id),
    uid: String(row.uid),
    etag: String(row.etag),
    fingerprint: String(row.fingerprint),
    rev: Number(row.rev),
    deleted: Number(row.deleted) === 1,
    updatedAt: String(row.updated_at),
  };
}

/** Deterministic SHA-256 hex digest for canonical entity fingerprinting. */
export function computeFingerprint(data: unknown): string {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

/** Strong ETag (without surrounding quotes; quotes are added on HTTP/XML wire output). */
export function computeEtag(fingerprint: string, rev: number): string {
  return createHash('sha256').update(`${fingerprint}:${rev}`).digest('hex').slice(0, 32);
}

/** Formats an opaque strong ETag token for HTTP headers and DAV:getetag. */
export function formatEtag(etag: string): string {
  const clean = etag.replace(/"/g, '');
  return `"${clean}"`;
}

/** Formats a collection RFC 6578 sync-token URI. */
export function formatSyncToken(collectionKey: string, rev: number): string {
  return `${SYNC_TOKEN_PREFIX}${encodeURIComponent(collectionKey)}/${rev}`;
}

/** Formats a collection CS:getctag value. */
export function formatCtag(collectionKey: string, rev: number): string {
  return `ctag-${collectionKey}-${rev}`;
}

/**
 * Parses a client-provided sync-token URI. Returns the non-negative integer revision when valid
 * for `expectedCollectionKey`, or null when malformed or for a different collection.
 */
export function parseSyncToken(token: string, expectedCollectionKey: string): number | null {
  const trimmed = token.trim();
  if (!trimmed.startsWith(SYNC_TOKEN_PREFIX)) return null;
  const rest = trimmed.slice(SYNC_TOKEN_PREFIX.length);
  const slash = rest.lastIndexOf('/');
  if (slash <= 0) return null;
  let key: string;
  try {
    key = decodeURIComponent(rest.slice(0, slash));
  } catch {
    return null;
  }
  if (key !== expectedCollectionKey) return null;
  const revText = rest.slice(slash + 1);
  if (!/^\d+$/.test(revText)) return null;
  const rev = Number(revText);
  return Number.isSafeInteger(rev) && rev >= 0 ? rev : null;
}

/** Sanitizes a UID or client-supplied name into a safe single URL path segment. */
export function sanitizeResourceName(raw: string, extension: '.ics' | '.vcf'): string {
  const base = raw
    .replace(/[/\\?#%\s\u0000-\u001f\u007f]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120);
  const name = base || 'item';
  return name.toLowerCase().endsWith(extension) ? name : `${name}${extension}`;
}

export class DavSyncStore {
  private readonly db: DatabaseSync;

  constructor(dbPath = ':memory:') {
    this.db = new DatabaseSync(dbPath);
    configureSqliteConnection(this.db, dbPath);
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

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
        // Ignore rollback error if SQLite already aborted the transaction.
      }
      throw err;
    }
  }

  getCollectionRev(ownerId: string, collectionKey: string): number {
    const row = this.db
      .prepare('SELECT sync_rev FROM dav_collections WHERE owner_id = ? AND collection_key = ?')
      .get(ownerId, collectionKey) as RawRow | undefined;
    return row ? Number(row.sync_rev) : 0;
  }

  private bumpRev(ownerId: string, collectionKey: string): number {
    const cur = this.getCollectionRev(ownerId, collectionKey);
    const next = cur + 1;
    this.db
      .prepare(
        `INSERT INTO dav_collections (owner_id, collection_key, sync_rev) VALUES (?, ?, ?)
         ON CONFLICT (owner_id, collection_key) DO UPDATE SET sync_rev = excluded.sync_rev`,
      )
      .run(ownerId, collectionKey, next);
    return next;
  }

  private ensureCollection(ownerId: string, collectionKey: string): number {
    const cur = this.getCollectionRev(ownerId, collectionKey);
    if (cur > 0) return cur;
    this.db
      .prepare('INSERT OR IGNORE INTO dav_collections (owner_id, collection_key, sync_rev) VALUES (?, ?, 0)')
      .run(ownerId, collectionKey);
    return 0;
  }

  /**
   * Reconciles live domain entities (from CalendarStore or PeopleStore) with DAV sync rows.
   * Detects out-of-band REST creates, edits and deletes and records monotonic revisions and
   * tombstones so PROPFIND, getctag, ETag and sync-collection stay consistent.
   */
  reconcile(ownerId: string, collectionKey: string, live: LiveEntitySnapshot[]): { rev: number; items: DavItemRow[] } {
    return this.tx(() => {
      this.ensureCollection(ownerId, collectionKey);
      const existingRows = (
        this.db
          .prepare('SELECT * FROM dav_items WHERE owner_id = ? AND collection_key = ?')
          .all(ownerId, collectionKey) as RawRow[]
      ).map(toItem);

      const byEntityId = new Map<string, DavItemRow>();
      const usedNames = new Set<string>();
      for (const row of existingRows) {
        usedNames.add(row.resourceName);
        if (!row.deleted || !byEntityId.has(row.entityId)) {
          byEntityId.set(row.entityId, row);
        }
      }

      const liveEntityIds = new Set<string>();
      for (const snap of live) {
        liveEntityIds.add(snap.entityId);
        const existing = byEntityId.get(snap.entityId);
        if (existing) {
          const nextUid = snap.uid ?? existing.uid;
          if (existing.deleted || existing.fingerprint !== snap.fingerprint || existing.uid !== nextUid) {
            const rev = this.bumpRev(ownerId, collectionKey);
            const etag = computeEtag(snap.fingerprint, rev);
            this.db
              .prepare(
                `UPDATE dav_items
                 SET uid = ?, etag = ?, fingerprint = ?, rev = ?, deleted = 0, updated_at = ?
                 WHERE owner_id = ? AND collection_key = ? AND resource_name = ?`,
              )
              .run(nextUid, etag, snap.fingerprint, rev, snap.updatedAt, ownerId, collectionKey, existing.resourceName);
          }
          continue;
        }
        // Choose a unique resourceName not already taken by another live or tombstoned row.
        let name = snap.defaultResourceName;
        if (usedNames.has(name)) {
          const dot = name.lastIndexOf('.');
          const stem = dot > 0 ? name.slice(0, dot) : name;
          const ext = dot > 0 ? name.slice(dot) : '';
          name = `${stem}-${snap.entityId.slice(0, 8)}${ext}`;
          let counter = 1;
          while (usedNames.has(name)) {
            name = `${stem}-${snap.entityId.slice(0, 8)}-${counter++}${ext}`;
          }
        }
        usedNames.add(name);
        const rev = this.bumpRev(ownerId, collectionKey);
        const etag = computeEtag(snap.fingerprint, rev);
        const initialUid = snap.uid ?? snap.entityId;
        this.db
          .prepare(
            `INSERT INTO dav_items
             (owner_id, collection_key, resource_name, entity_id, uid, etag, fingerprint, rev, deleted, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
          )
          .run(ownerId, collectionKey, name, snap.entityId, initialUid, etag, snap.fingerprint, rev, snap.updatedAt);
      }

      // Mark items whose underlying entity disappeared as tombstones.
      for (const row of existingRows) {
        if (!row.deleted && !liveEntityIds.has(row.entityId)) {
          const rev = this.bumpRev(ownerId, collectionKey);
          this.db
            .prepare(
              `UPDATE dav_items SET deleted = 1, rev = ?, updated_at = ?
               WHERE owner_id = ? AND collection_key = ? AND resource_name = ?`,
            )
            .run(rev, new Date().toISOString(), ownerId, collectionKey, row.resourceName);
        }
      }

      const finalRev = this.getCollectionRev(ownerId, collectionKey);
      const liveRows = (
        this.db
          .prepare(
            'SELECT * FROM dav_items WHERE owner_id = ? AND collection_key = ? AND deleted = 0 ORDER BY resource_name',
          )
          .all(ownerId, collectionKey) as RawRow[]
      ).map(toItem);
      return { rev: finalRev, items: liveRows };
    });
  }

  getItem(ownerId: string, collectionKey: string, resourceName: string): DavItemRow | null {
    const row = this.db
      .prepare('SELECT * FROM dav_items WHERE owner_id = ? AND collection_key = ? AND resource_name = ?')
      .get(ownerId, collectionKey, resourceName) as RawRow | undefined;
    return row ? toItem(row) : null;
  }

  findLiveByUid(ownerId: string, collectionKey: string, uid: string): DavItemRow | null {
    const row = this.db
      .prepare('SELECT * FROM dav_items WHERE owner_id = ? AND collection_key = ? AND uid = ? AND deleted = 0')
      .get(ownerId, collectionKey, uid) as RawRow | undefined;
    return row ? toItem(row) : null;
  }

  /** Records a DAV PUT create/update at a client-chosen resourceName and returns the new row. */
  recordPut(
    ownerId: string,
    collectionKey: string,
    resourceName: string,
    entityId: string,
    uid: string,
    fingerprint: string,
    updatedAt: string,
  ): DavItemRow {
    return this.tx(() => {
      const rev = this.bumpRev(ownerId, collectionKey);
      const etag = computeEtag(fingerprint, rev);
      this.db
        .prepare(
          `INSERT INTO dav_items
           (owner_id, collection_key, resource_name, entity_id, uid, etag, fingerprint, rev, deleted, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
           ON CONFLICT (owner_id, collection_key, resource_name) DO UPDATE SET
             entity_id = excluded.entity_id,
             uid = excluded.uid,
             etag = excluded.etag,
             fingerprint = excluded.fingerprint,
             rev = excluded.rev,
             deleted = 0,
             updated_at = excluded.updated_at`,
        )
        .run(ownerId, collectionKey, resourceName, entityId, uid, etag, fingerprint, rev, updatedAt);
      return this.getItem(ownerId, collectionKey, resourceName)!;
    });
  }

  /** Marks an item deleted (tombstone) at a new revision so sync-collection reports 404. */
  recordDelete(ownerId: string, collectionKey: string, resourceName: string, updatedAt: string): number {
    return this.tx(() => {
      const rev = this.bumpRev(ownerId, collectionKey);
      this.db
        .prepare(
          `UPDATE dav_items SET deleted = 1, rev = ?, updated_at = ?
           WHERE owner_id = ? AND collection_key = ? AND resource_name = ?`,
        )
        .run(rev, updatedAt, ownerId, collectionKey, resourceName);
      return rev;
    });
  }

  /**
   * Computes an RFC 6578 sync-collection delta.
   * Pass `sinceRev === null` for an initial full sync (returns only live items).
   * Pass a non-negative `sinceRev` for an incremental sync (returns items changed or deleted with `rev > sinceRev`).
   */
  getSyncDelta(ownerId: string, collectionKey: string, sinceRev: number | null): SyncDeltaResult {
    const rev = this.getCollectionRev(ownerId, collectionKey);
    const rows =
      sinceRev === null
        ? (this.db
            .prepare(
              'SELECT * FROM dav_items WHERE owner_id = ? AND collection_key = ? AND deleted = 0 ORDER BY rev, resource_name',
            )
            .all(ownerId, collectionKey) as RawRow[])
        : (this.db
            .prepare(
              'SELECT * FROM dav_items WHERE owner_id = ? AND collection_key = ? AND rev > ? ORDER BY rev, resource_name',
            )
            .all(ownerId, collectionKey, sinceRev) as RawRow[]);
    return {
      syncToken: formatSyncToken(collectionKey, rev),
      rev,
      changes: rows.map(toItem),
    };
  }
}
