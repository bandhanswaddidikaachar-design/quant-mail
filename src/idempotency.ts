import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * Idempotency-Key support for send routes.
 *
 * A client that retries a send with the same `Idempotency-Key` (header, or the
 * `idempotencyKey` body field) gets the stored first response back instead of a
 * second send. Keys are scoped to (owner, route). The same key with a different
 * request body is refused with 409 IDEMPOTENCY_KEY_REUSED, and a retry that
 * arrives while the first request is still running is refused with 409
 * IDEMPOTENCY_REQUEST_IN_PROGRESS.
 *
 * Each key moves through three states:
 * - `in_progress`: a request holds the key. The hold is a lease (default 10 min);
 *   a request that crashed without releasing loses the key when the lease runs out.
 * - `partial`: the request failed after recording progress (for a batch, the
 *   items already sent). A retry with the same body resumes from that progress,
 *   so items already sent are not sent again.
 * - `completed`: the response is stored and replayed until the TTL (24 h) ends.
 * A request that fails before recording any progress stores nothing, so the
 * client can retry it with the same key.
 *
 * With a sqlite database the claim is an atomic row insert and later state
 * changes are compare-and-swap updates on the claim id, so several processes
 * sharing one database file cannot both send under one key. Without a database
 * the store is per process (tests and local dev).
 *
 * Stored responses drop `contentBase64` fields (attachment bytes) and are capped
 * at 64 KiB. A larger response is not stored: the key is still marked completed,
 * and a retry gets the original status code with a short `responseStored: false`
 * body instead of a second send.
 */

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_LEASE_MS = 10 * 60 * 1000;
export const MAX_STORED_RESPONSE_BYTES = 64 * 1024;
const MAX_MEMORY_ENTRIES = 10_000;
const SWEEP_INTERVAL_MS = 60 * 1000;
const KEY_PATTERN = /^[\x21-\x7e]{1,256}$/;

export class IdempotencyError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.name = 'IdempotencyError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface StoredIdempotentResponse {
  statusCode: number;
  body: unknown;
  /** False when the body was over the size cap and was not kept. */
  stored?: boolean;
}

type EntryState = 'in_progress' | 'partial' | 'completed';

interface Entry {
  state: EntryState;
  requestHash: string;
  response?: StoredIdempotentResponse;
  progress: unknown[];
  claimId: string | null;
  leaseUntil: number;
  expiresAt: number;
}

export type IdempotencyClaim =
  | { kind: 'replay'; response: StoredIdempotentResponse }
  | {
      kind: 'claimed';
      /** Progress recorded by an earlier attempt that failed part way (empty on a fresh key). */
      priorProgress: unknown[];
      /** Persists the full progress so far. Throws when it cannot be stored. */
      recordProgress(progress: unknown[]): void;
      complete(response: StoredIdempotentResponse): void;
      release(): void;
    };

export interface IdempotencyStoreOptions {
  /** Optional sqlite database; keys then survive a restart and are shared across processes. */
  db?: DatabaseSync;
  ttlMs?: number;
  leaseMs?: number;
  now?: () => number;
}

/** Returns the trimmed key, undefined when none was sent, or throws 400 for a malformed key. */
export function normalizeIdempotencyKey(headerValue: unknown, bodyValue?: unknown): string | undefined {
  const header = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  const raw = header !== undefined && header !== null && header !== '' ? header : bodyValue;
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !KEY_PATTERN.test(raw.trim())) {
    throw new IdempotencyError(
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key must be 1-256 printable ASCII characters with no spaces',
      400,
    );
  }
  return raw.trim();
}

/** Stable JSON (sorted object keys) so key order in the request body does not change the hash. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

/** Hash of the parsed request body, ignoring the idempotencyKey field itself. */
export function hashIdempotentRequest(body: unknown): string {
  let material: unknown = body;
  if (body && typeof body === 'object' && !Array.isArray(body) && 'idempotencyKey' in body) {
    const { idempotencyKey: _ignored, ...rest } = body as Record<string, unknown>;
    material = rest;
  }
  return createHash('sha256').update(stableStringify(material)).digest('hex');
}

/** Deep copy without `contentBase64` fields, so attachment bytes are never stored. */
export function slimForStorage(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => slimForStorage(item));
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'contentBase64') continue;
    out[key] = slimForStorage(item);
  }
  return out;
}

/** The response as stored: slimmed, and dropped (stored: false) when over the size cap. */
function prepareForStorage(response: StoredIdempotentResponse): { response: StoredIdempotentResponse; json: string | null } {
  const body = slimForStorage(response.body ?? null);
  const json = JSON.stringify(body) ?? 'null';
  if (Buffer.byteLength(json, 'utf8') > MAX_STORED_RESPONSE_BYTES) {
    return { response: { statusCode: response.statusCode, body: null, stored: false }, json: null };
  }
  return { response: { statusCode: response.statusCode, body, stored: true }, json };
}

function reusedError(): IdempotencyError {
  return new IdempotencyError(
    'IDEMPOTENCY_KEY_REUSED',
    'This Idempotency-Key was already used with a different request body',
    409,
  );
}

function inProgressError(): IdempotencyError {
  return new IdempotencyError(
    'IDEMPOTENCY_REQUEST_IN_PROGRESS',
    'A request with this Idempotency-Key is still being processed',
    409,
  );
}

function claimLostError(): IdempotencyError {
  return new IdempotencyError(
    'IDEMPOTENCY_CLAIM_LOST',
    'This request held the Idempotency-Key past its lease and another request took it over',
    409,
  );
}

function storeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class IdempotencyStore {
  /** Memory mode: every key. Sqlite mode: completed responses only (a read cache). */
  private readonly entries = new Map<string, Entry>();
  private readonly db?: DatabaseSync;
  private readonly ttlMs: number;
  private readonly leaseMs: number;
  private readonly now: () => number;
  private lastSweepAt = Number.NEGATIVE_INFINITY;

  constructor(options: IdempotencyStoreOptions = {}) {
    this.db = options.db;
    this.ttlMs = options.ttlMs ?? IDEMPOTENCY_TTL_MS;
    this.leaseMs = options.leaseMs ?? IDEMPOTENCY_LEASE_MS;
    this.now = options.now ?? Date.now;
  }

  private scopeKey(ownerId: string, route: string, key: string): string {
    return JSON.stringify([ownerId, route, key]);
  }

  private remember(scope: string, entry: Entry, nowMs: number): void {
    this.entries.delete(scope);
    if (this.entries.size >= MAX_MEMORY_ENTRIES) {
      for (const [key, value] of this.entries) {
        if (value.expiresAt <= nowMs) this.entries.delete(key);
      }
      for (const [key, value] of this.entries) {
        if (this.entries.size < MAX_MEMORY_ENTRIES) break;
        // Never evict a live claim; in memory mode that would let a second send start.
        if (value.state === 'in_progress' && value.leaseUntil > nowMs) continue;
        this.entries.delete(key);
      }
    }
    this.entries.set(scope, entry);
  }

  /** Deletes expired sqlite rows, at most once a minute. */
  private sweep(nowMs: number): void {
    if (!this.db || nowMs - this.lastSweepAt < SWEEP_INTERVAL_MS) return;
    this.lastSweepAt = nowMs;
    this.db.prepare('DELETE FROM idempotency_keys WHERE expires_at <= ?').run(nowMs);
  }

  private replayOf(entry: Entry): StoredIdempotentResponse {
    return entry.response ?? { statusCode: 200, body: null, stored: false };
  }

  /**
   * Looks up a key. Returns the stored response for a matching retry, or a claim the caller
   * must complete (on success) or release (on failure). Throws 409 on a body mismatch or
   * when the same key is still being processed, and 503 when the sqlite store cannot be read.
   */
  begin(ownerId: string, route: string, key: string, requestHash: string): IdempotencyClaim {
    if (this.db) {
      try {
        return this.beginSqlite(ownerId, route, key, requestHash);
      } catch (error) {
        if (error instanceof IdempotencyError) throw error;
        // Fail closed: without the store we cannot tell whether this key already sent.
        console.error(`[quant-mail] idempotency lookup failed: ${storeErrorMessage(error)}`);
        throw new IdempotencyError(
          'IDEMPOTENCY_STORE_UNAVAILABLE',
          'Idempotency store is unavailable; retry later with the same Idempotency-Key',
          503,
        );
      }
    }
    return this.beginMemory(ownerId, route, key, requestHash);
  }

  private beginMemory(ownerId: string, route: string, key: string, requestHash: string): IdempotencyClaim {
    const nowMs = this.now();
    const scope = this.scopeKey(ownerId, route, key);
    let existing = this.entries.get(scope);
    if (existing && existing.expiresAt <= nowMs) {
      this.entries.delete(scope);
      existing = undefined;
    }
    if (existing) {
      if (existing.requestHash !== requestHash) throw reusedError();
      if (existing.state === 'completed') return { kind: 'replay', response: this.replayOf(existing) };
      if (existing.state === 'in_progress' && existing.leaseUntil > nowMs) throw inProgressError();
    }
    const claimId = randomUUID();
    const entry: Entry = {
      state: 'in_progress',
      requestHash,
      progress: existing ? [...existing.progress] : [],
      claimId,
      leaseUntil: nowMs + this.leaseMs,
      expiresAt: nowMs + this.ttlMs,
    };
    this.remember(scope, entry, nowMs);
    const owns = (): Entry | undefined => {
      const current = this.entries.get(scope);
      return current && current.claimId === claimId ? current : undefined;
    };
    let settled = false;
    return {
      kind: 'claimed',
      priorProgress: [...entry.progress],
      recordProgress: (progress) => {
        if (settled) return;
        // Lease ran out and another request took the key over: stop, or both would send.
        if (!owns()) throw claimLostError();
        const current = owns() as Entry;
        current.progress = [...progress];
        current.leaseUntil = this.now() + this.leaseMs;
      },
      complete: (response) => {
        if (settled) return;
        settled = true;
        if (!owns()) return;
        const createdAt = this.now();
        this.remember(
          scope,
          {
            state: 'completed',
            requestHash,
            response: prepareForStorage(response).response,
            progress: [],
            claimId: null,
            leaseUntil: 0,
            expiresAt: createdAt + this.ttlMs,
          },
          createdAt,
        );
      },
      release: () => {
        if (settled) return;
        settled = true;
        const current = owns();
        if (!current) return;
        if (current.progress.length === 0) {
          this.entries.delete(scope);
          return;
        }
        current.state = 'partial';
        current.claimId = null;
        current.leaseUntil = 0;
      },
    };
  }

  private beginSqlite(ownerId: string, route: string, key: string, requestHash: string): IdempotencyClaim {
    const db = this.db as DatabaseSync;
    const scope = this.scopeKey(ownerId, route, key);
    const nowMs = this.now();
    this.sweep(nowMs);

    const cached = this.entries.get(scope);
    if (cached && cached.expiresAt > nowMs && cached.state === 'completed') {
      if (cached.requestHash !== requestHash) throw reusedError();
      return { kind: 'replay', response: this.replayOf(cached) };
    }

    // Two passes: a lost insert race re-reads the row the winner wrote.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const row = db
        .prepare(
          `SELECT state, request_hash, status_code, response_json, progress_json, claim_id, lease_until, expires_at
           FROM idempotency_keys WHERE scope_key = ?`,
        )
        .get(scope) as Record<string, unknown> | undefined;

      if (row && Number(row['expires_at']) <= nowMs) {
        db.prepare('DELETE FROM idempotency_keys WHERE scope_key = ? AND expires_at <= ?').run(scope, nowMs);
        continue;
      }

      const claimId = randomUUID();
      const leaseUntil = nowMs + this.leaseMs;
      const expiresAt = nowMs + this.ttlMs;

      if (!row) {
        const inserted = db
          .prepare(
            `INSERT INTO idempotency_keys
               (scope_key, owner_id, route, idempotency_key, request_hash, state, status_code, response_json,
                progress_json, claim_id, lease_until, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, 'in_progress', NULL, NULL, '[]', ?, ?, ?, ?)
             ON CONFLICT(scope_key) DO NOTHING`,
          )
          .run(scope, ownerId, route, key, requestHash, claimId, leaseUntil, nowMs, expiresAt);
        if (Number(inserted.changes) === 1) return this.sqliteClaim(scope, requestHash, claimId, []);
        continue;
      }

      if (String(row['request_hash']) !== requestHash) throw reusedError();
      const state = String(row['state']) as EntryState;
      if (state === 'completed') {
        const statusCode = Number(row['status_code']);
        const json = row['response_json'];
        const entry: Entry = {
          state: 'completed',
          requestHash,
          response:
            json === null || json === undefined
              ? { statusCode, body: null, stored: false }
              : { statusCode, body: JSON.parse(String(json)), stored: true },
          progress: [],
          claimId: null,
          leaseUntil: 0,
          expiresAt: Number(row['expires_at']),
        };
        this.remember(scope, entry, nowMs);
        return { kind: 'replay', response: this.replayOf(entry) };
      }
      if (state === 'in_progress' && Number(row['lease_until']) > nowMs) throw inProgressError();

      // A partial key, or a claim whose lease ran out: take it over, but only if nobody else did.
      const previousClaim = (row['claim_id'] ?? null) as string | null;
      const taken = db
        .prepare(
          `UPDATE idempotency_keys SET state = 'in_progress', claim_id = ?, lease_until = ?
           WHERE scope_key = ? AND state = ? AND claim_id IS ?`,
        )
        .run(claimId, leaseUntil, scope, state, previousClaim);
      if (Number(taken.changes) !== 1) throw inProgressError();
      const progress = JSON.parse(String(row['progress_json'] ?? '[]')) as unknown;
      return this.sqliteClaim(scope, requestHash, claimId, Array.isArray(progress) ? progress : []);
    }
    throw inProgressError();
  }

  private sqliteClaim(scope: string, requestHash: string, claimId: string, priorProgress: unknown[]): IdempotencyClaim {
    const db = this.db as DatabaseSync;
    let settled = false;
    let progressCount = priorProgress.length;
    return {
      kind: 'claimed',
      priorProgress: [...priorProgress],
      recordProgress: (progress) => {
        if (settled) return;
        // Throws on a db error: the caller must stop sending, since this item would not be
        // remembered and a retry would send it again.
        const updated = db
          .prepare(
            `UPDATE idempotency_keys SET progress_json = ?, lease_until = ?
             WHERE scope_key = ? AND claim_id = ?`,
          )
          .run(JSON.stringify(progress), this.now() + this.leaseMs, scope, claimId);
        // Lease ran out and another request took the key over: stop, or both would send.
        if (Number(updated.changes) !== 1) throw claimLostError();
        progressCount = progress.length;
      },
      complete: (response) => {
        if (settled) return;
        settled = true;
        const createdAt = this.now();
        const prepared = prepareForStorage(response);
        const entry: Entry = {
          state: 'completed',
          requestHash,
          response: prepared.response,
          progress: [],
          claimId: null,
          leaseUntil: 0,
          expiresAt: createdAt + this.ttlMs,
        };
        // The memory copy still dedupes retries to this process if the write below fails.
        this.remember(scope, entry, createdAt);
        try {
          db.prepare(
            `UPDATE idempotency_keys SET state = 'completed', status_code = ?, response_json = ?, progress_json = '[]',
               claim_id = NULL, lease_until = 0, created_at = ?, expires_at = ?
             WHERE scope_key = ? AND claim_id = ?`,
          ).run(prepared.response.statusCode, prepared.json, createdAt, entry.expiresAt, scope, claimId);
        } catch (error) {
          console.error(`[quant-mail] idempotency persist failed: ${storeErrorMessage(error)}`);
        }
      },
      release: () => {
        if (settled) return;
        settled = true;
        try {
          if (progressCount === 0) {
            db.prepare('DELETE FROM idempotency_keys WHERE scope_key = ? AND claim_id = ?').run(scope, claimId);
          } else {
            db.prepare(
              `UPDATE idempotency_keys SET state = 'partial', claim_id = NULL, lease_until = 0
               WHERE scope_key = ? AND claim_id = ?`,
            ).run(scope, claimId);
          }
        } catch (error) {
          // The lease still runs out, after which a retry resumes from the stored progress.
          console.error(`[quant-mail] idempotency release failed: ${storeErrorMessage(error)}`);
        }
      },
    };
  }
}
