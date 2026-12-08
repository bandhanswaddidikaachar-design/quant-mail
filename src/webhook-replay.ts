import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * Replay cache for Mox webhooks that arrive with the static bearer token.
 *
 * A bearer token has no per-request nonce, so the caller derives a replay key from the
 * payload and claims it here before processing. Each key moves through:
 * - `in_progress`: a request holds the key under a lease (default 5 min). A second delivery
 *   while the lease is live is refused as in progress (Mox retries it later). A request that
 *   crashed loses the key when the lease runs out.
 * - `completed`: the delivery was processed. Any later delivery with the same key is a replay
 *   until the TTL (24 h) ends.
 * A request that fails to process releases the key (the row is deleted), so the Mox retry
 * of that delivery is accepted.
 *
 * With a sqlite database the claim is an atomic insert and later changes are compare-and-swap
 * updates on the claim id, so the cache survives a restart. It assumes one server process per
 * SQLite file. Without a database the cache is per process (tests and local dev), capped at
 * 10 000 entries; only completed entries are evicted, oldest first.
 */

export const WEBHOOK_REPLAY_TTL_MS = 24 * 60 * 60 * 1000;
export const WEBHOOK_REPLAY_LEASE_MS = 5 * 60 * 1000;
const MAX_MEMORY_ENTRIES = 10_000;
const SWEEP_INTERVAL_MS = 60 * 1000;

export class WebhookReplayError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.name = 'WebhookReplayError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export type WebhookReplayClaim =
  | { kind: 'replay' }
  | { kind: 'in_progress' }
  | { kind: 'claimed'; complete(): void; release(): void };

export interface WebhookReplayCacheOptions {
  db?: DatabaseSync;
  ttlMs?: number;
  leaseMs?: number;
  now?: () => number;
}

interface MemoryEntry {
  state: 'in_progress' | 'completed';
  claimId: string | null;
  leaseUntil: number;
  expiresAt: number;
}

function storeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class WebhookReplayCache {
  private readonly db?: DatabaseSync;
  private readonly ttlMs: number;
  private readonly leaseMs: number;
  private readonly now: () => number;
  /** Memory mode: every key. Sqlite mode: completed keys only (a read cache). */
  private readonly entries = new Map<string, MemoryEntry>();
  private lastSweepAt = Number.NEGATIVE_INFINITY;

  constructor(options: WebhookReplayCacheOptions = {}) {
    this.db = options.db;
    this.ttlMs = options.ttlMs ?? WEBHOOK_REPLAY_TTL_MS;
    this.leaseMs = options.leaseMs ?? WEBHOOK_REPLAY_LEASE_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * Claims a replay key. Throws 503 WEBHOOK_REPLAY_STORE_UNAVAILABLE when the sqlite store
   * cannot be used: without it we cannot tell whether the delivery was already processed.
   */
  claim(replayKey: string): WebhookReplayClaim {
    // Hash the key so the stored value has a fixed size whatever the payload carried.
    const key = createHash('sha256').update(replayKey).digest('hex');
    if (!this.db) return this.claimMemory(key);
    try {
      return this.claimSqlite(key);
    } catch (error) {
      console.error(`[quant-mail] webhook replay lookup failed: ${storeErrorMessage(error)}`);
      throw new WebhookReplayError(
        'WEBHOOK_REPLAY_STORE_UNAVAILABLE',
        'Webhook replay store is unavailable; retry the delivery later',
        503,
      );
    }
  }

  private remember(key: string, entry: MemoryEntry, nowMs: number): void {
    this.entries.delete(key);
    if (this.entries.size >= MAX_MEMORY_ENTRIES) {
      for (const [k, value] of this.entries) {
        if (value.expiresAt <= nowMs) this.entries.delete(k);
      }
      for (const [k, value] of this.entries) {
        if (this.entries.size < MAX_MEMORY_ENTRIES) break;
        // Never evict a live claim: a second copy could then be processed alongside it.
        if (value.state === 'in_progress' && value.leaseUntil > nowMs) continue;
        this.entries.delete(k);
      }
    }
    this.entries.set(key, entry);
  }

  private claimMemory(key: string): WebhookReplayClaim {
    const nowMs = this.now();
    const existing = this.entries.get(key);
    if (existing && existing.expiresAt > nowMs) {
      if (existing.state === 'completed') return { kind: 'replay' };
      if (existing.leaseUntil > nowMs) return { kind: 'in_progress' };
    }
    const claimId = randomUUID();
    this.remember(key, { state: 'in_progress', claimId, leaseUntil: nowMs + this.leaseMs, expiresAt: nowMs + this.ttlMs }, nowMs);
    const owns = (): boolean => this.entries.get(key)?.claimId === claimId;
    let settled = false;
    return {
      kind: 'claimed',
      complete: () => {
        if (settled) return;
        settled = true;
        if (!owns()) return;
        const doneAt = this.now();
        this.remember(key, { state: 'completed', claimId: null, leaseUntil: 0, expiresAt: doneAt + this.ttlMs }, doneAt);
      },
      release: () => {
        if (settled) return;
        settled = true;
        if (owns()) this.entries.delete(key);
      },
    };
  }

  /** Deletes expired rows, at most once a minute. */
  private sweep(nowMs: number): void {
    const db = this.db as DatabaseSync;
    if (nowMs - this.lastSweepAt < SWEEP_INTERVAL_MS) return;
    this.lastSweepAt = nowMs;
    db.prepare('DELETE FROM mox_webhook_replay WHERE expires_at <= ?').run(nowMs);
  }

  private claimSqlite(key: string): WebhookReplayClaim {
    const db = this.db as DatabaseSync;
    const nowMs = this.now();
    this.sweep(nowMs);
    const cached = this.entries.get(key);
    if (cached && cached.state === 'completed' && cached.expiresAt > nowMs) return { kind: 'replay' };

    const claimId = randomUUID();
    const leaseUntil = nowMs + this.leaseMs;
    const expiresAt = nowMs + this.ttlMs;
    // Two passes: a lost insert race re-reads the row the winner wrote.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const row = db
        .prepare('SELECT state, claim_id, lease_until, expires_at FROM mox_webhook_replay WHERE replay_key = ?')
        .get(key) as Record<string, unknown> | undefined;
      if (!row) {
        const inserted = db
          .prepare(
            `INSERT INTO mox_webhook_replay (replay_key, state, claim_id, lease_until, expires_at)
             VALUES (?, 'in_progress', ?, ?, ?)
             ON CONFLICT(replay_key) DO NOTHING`,
          )
          .run(key, claimId, leaseUntil, expiresAt);
        if (Number(inserted.changes) === 1) return this.sqliteClaim(key, claimId);
        continue;
      }
      const expired = Number(row['expires_at']) <= nowMs;
      const state = String(row['state']);
      if (!expired && state === 'completed') {
        this.remember(key, { state: 'completed', claimId: null, leaseUntil: 0, expiresAt: Number(row['expires_at']) }, nowMs);
        return { kind: 'replay' };
      }
      if (!expired && Number(row['lease_until']) > nowMs) return { kind: 'in_progress' };
      // An expired row, or a claim whose lease ran out: take it over, but only if nobody else did.
      const taken = db
        .prepare(
          `UPDATE mox_webhook_replay SET state = 'in_progress', claim_id = ?, lease_until = ?, expires_at = ?
           WHERE replay_key = ? AND state = ? AND claim_id IS ? AND lease_until = ?`,
        )
        .run(claimId, leaseUntil, expiresAt, key, state, (row['claim_id'] ?? null) as string | null, Number(row['lease_until']));
      if (Number(taken.changes) === 1) return this.sqliteClaim(key, claimId);
      return { kind: 'in_progress' };
    }
    return { kind: 'in_progress' };
  }

  private sqliteClaim(key: string, claimId: string): WebhookReplayClaim {
    const db = this.db as DatabaseSync;
    let settled = false;
    return {
      kind: 'claimed',
      complete: () => {
        if (settled) return;
        settled = true;
        const doneAt = this.now();
        const expiresAt = doneAt + this.ttlMs;
        // The memory copy still catches replays to this process if the write below fails.
        this.remember(key, { state: 'completed', claimId: null, leaseUntil: 0, expiresAt }, doneAt);
        try {
          db.prepare(
            `UPDATE mox_webhook_replay SET state = 'completed', claim_id = NULL, lease_until = 0, expires_at = ?
             WHERE replay_key = ? AND claim_id = ?`,
          ).run(expiresAt, key, claimId);
        } catch (error) {
          console.error(`[quant-mail] webhook replay persist failed: ${storeErrorMessage(error)}`);
        }
      },
      release: () => {
        if (settled) return;
        settled = true;
        try {
          db.prepare('DELETE FROM mox_webhook_replay WHERE replay_key = ? AND claim_id = ?').run(key, claimId);
        } catch (error) {
          // The lease still runs out, after which the Mox retry is accepted.
          console.error(`[quant-mail] webhook replay release failed: ${storeErrorMessage(error)}`);
        }
      },
    };
  }
}
