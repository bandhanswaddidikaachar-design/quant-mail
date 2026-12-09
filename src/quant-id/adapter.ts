/**
 * SQLite adapter for oidc-provider, on node:sqlite. One table holds every model
 * (Session, Interaction, Grant, AuthorizationCode, AccessToken, RefreshToken, ...).
 *
 * Replay protection: oidc-provider checks `payload.consumed` before calling `consume()`.
 * That check is not atomic, so two concurrent token requests could both pass it. `consume()`
 * here is a conditional UPDATE; when it changes no row the code was already used and the
 * `onConsumed` hook (supplied by provider.ts) revokes the grant and throws invalid_grant.
 */
import { DatabaseSync } from 'node:sqlite';
import type { AdapterPayload } from 'oidc-provider';

type Row = Record<string, unknown>;

export interface QuantIdAdapterOptions {
  /** Milliseconds since the epoch. Injectable for tests. */
  now?: () => number;
  /** Called when `consume()` finds the row already consumed. Should throw. */
  onConsumed?: (model: string, id: string, grantId: string | null) => void;
}

export interface QuantIdAdapter {
  upsert(id: string, payload: AdapterPayload, expiresIn: number): Promise<void>;
  find(id: string): Promise<AdapterPayload | undefined>;
  findByUserCode(userCode: string): Promise<AdapterPayload | undefined>;
  findByUid(uid: string): Promise<AdapterPayload | undefined>;
  consume(id: string): Promise<void>;
  destroy(id: string): Promise<void>;
  revokeByGrantId(grantId: string): Promise<void>;
}

export type QuantIdAdapterClass = new (model: string) => QuantIdAdapter;

const PRUNE_INTERVAL_MS = 60_000;

export function openQuantIdDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  if (path !== ':memory:') {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }
  return db;
}

export function migrateQuantIdAdapter(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS oidc_models (
      model TEXT NOT NULL,
      id TEXT NOT NULL,
      payload TEXT NOT NULL,
      grant_id TEXT,
      user_code TEXT,
      uid TEXT,
      expires_at INTEGER,
      consumed_at INTEGER,
      PRIMARY KEY (model, id)
    );
    CREATE INDEX IF NOT EXISTS idx_oidc_models_grant ON oidc_models (grant_id);
    CREATE INDEX IF NOT EXISTS idx_oidc_models_user_code ON oidc_models (model, user_code);
    CREATE INDEX IF NOT EXISTS idx_oidc_models_uid ON oidc_models (model, uid);
    CREATE INDEX IF NOT EXISTS idx_oidc_models_expires ON oidc_models (expires_at);
  `);
}

/** Delete every row (codes, tokens, the grant itself) that belongs to a grant. */
export function revokeGrantEverywhere(db: DatabaseSync, grantId: string): void {
  db.prepare('DELETE FROM oidc_models WHERE grant_id = ?').run(grantId);
  db.prepare("DELETE FROM oidc_models WHERE model = 'Grant' AND id = ?").run(grantId);
}

/**
 * Delete everything that lets an account keep signing in: its grants and every row tied to
 * them, its sessions, codes and tokens, and pending interactions that already carry its login.
 * Runs in one transaction. Returns the number of rows removed.
 */
export function revokeAccountEverywhere(db: DatabaseSync, accountId: string): number {
  let removed = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const grants = db
      .prepare("SELECT id FROM oidc_models WHERE model = 'Grant' AND json_extract(payload, '$.accountId') = ?")
      .all(accountId) as Row[];
    for (const row of grants) {
      const grantId = String(row['id']);
      removed += Number(db.prepare('DELETE FROM oidc_models WHERE grant_id = ?').run(grantId).changes);
      removed += Number(db.prepare("DELETE FROM oidc_models WHERE model = 'Grant' AND id = ?").run(grantId).changes);
    }
    removed += Number(
      db
        .prepare(
          `DELETE FROM oidc_models WHERE json_extract(payload, '$.accountId') = ?
             OR (model = 'Interaction' AND (
               json_extract(payload, '$.session.accountId') = ?
               OR json_extract(payload, '$.result.login.accountId') = ?))`,
        )
        .run(accountId, accountId, accountId).changes,
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return removed;
}

export function createQuantIdAdapterClass(db: DatabaseSync, options: QuantIdAdapterOptions = {}): QuantIdAdapterClass {
  migrateQuantIdAdapter(db);
  const now = options.now ?? Date.now;
  const onConsumed = options.onConsumed;
  let lastPrune = 0;

  const upsertStmt = db.prepare(`
    INSERT INTO oidc_models (model, id, payload, grant_id, user_code, uid, expires_at, consumed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT (model, id) DO UPDATE SET
      payload = excluded.payload,
      grant_id = excluded.grant_id,
      user_code = excluded.user_code,
      uid = excluded.uid,
      expires_at = excluded.expires_at
  `);
  const findStmt = db.prepare('SELECT payload, expires_at, consumed_at FROM oidc_models WHERE model = ? AND id = ?');
  const findByUidStmt = db.prepare('SELECT payload, expires_at, consumed_at FROM oidc_models WHERE model = ? AND uid = ?');
  const findByUserCodeStmt = db.prepare(
    'SELECT payload, expires_at, consumed_at FROM oidc_models WHERE model = ? AND user_code = ?',
  );
  const consumeStmt = db.prepare('UPDATE oidc_models SET consumed_at = ? WHERE model = ? AND id = ? AND consumed_at IS NULL');
  const grantIdStmt = db.prepare('SELECT grant_id FROM oidc_models WHERE model = ? AND id = ?');
  const destroyStmt = db.prepare('DELETE FROM oidc_models WHERE model = ? AND id = ?');
  const revokeStmt = db.prepare('DELETE FROM oidc_models WHERE model = ? AND grant_id = ?');
  const pruneStmt = db.prepare('DELETE FROM oidc_models WHERE expires_at IS NOT NULL AND expires_at <= ?');

  const toPayload = (row: Row | undefined): AdapterPayload | undefined => {
    if (!row) return undefined;
    const expiresAt = row['expires_at'];
    if (expiresAt !== null && expiresAt !== undefined && Number(expiresAt) <= now()) return undefined;
    const payload = JSON.parse(String(row['payload'])) as AdapterPayload;
    const consumedAt = row['consumed_at'];
    if (consumedAt !== null && consumedAt !== undefined) {
      payload.consumed = Math.floor(Number(consumedAt) / 1000);
    }
    return payload;
  };

  const maybePrune = (): void => {
    const t = now();
    if (t - lastPrune < PRUNE_INTERVAL_MS) return;
    lastPrune = t;
    pruneStmt.run(t);
  };

  return class SqliteOidcAdapter implements QuantIdAdapter {
    readonly model: string;

    constructor(model: string) {
      this.model = model;
    }

    async upsert(id: string, payload: AdapterPayload, expiresIn: number): Promise<void> {
      maybePrune();
      const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? now() + Math.round(expiresIn * 1000) : null;
      const stored: AdapterPayload = { ...payload };
      delete stored.consumed;
      upsertStmt.run(
        this.model,
        id,
        JSON.stringify(stored),
        typeof payload.grantId === 'string' ? payload.grantId : null,
        typeof payload.userCode === 'string' ? payload.userCode : null,
        typeof payload.uid === 'string' ? payload.uid : null,
        expiresAt,
      );
    }

    async find(id: string): Promise<AdapterPayload | undefined> {
      return toPayload(findStmt.get(this.model, id) as Row | undefined);
    }

    async findByUid(uid: string): Promise<AdapterPayload | undefined> {
      return toPayload(findByUidStmt.get(this.model, uid) as Row | undefined);
    }

    async findByUserCode(userCode: string): Promise<AdapterPayload | undefined> {
      return toPayload(findByUserCodeStmt.get(this.model, userCode) as Row | undefined);
    }

    async consume(id: string): Promise<void> {
      const result = consumeStmt.run(now(), this.model, id);
      if (Number(result.changes) > 0) return;
      const row = grantIdStmt.get(this.model, id) as Row | undefined;
      if (!row) return; // Unknown or pruned: nothing to protect.
      const grantId = row['grant_id'];
      onConsumed?.(this.model, id, typeof grantId === 'string' ? grantId : null);
    }

    async destroy(id: string): Promise<void> {
      destroyStmt.run(this.model, id);
    }

    async revokeByGrantId(grantId: string): Promise<void> {
      revokeStmt.run(this.model, grantId);
    }
  };
}
