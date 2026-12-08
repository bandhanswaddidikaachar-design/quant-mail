import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * Idempotency-Key support for send routes.
 *
 * A client that retries a send with the same `Idempotency-Key` (header, or the
 * `idempotencyKey` body field) gets the stored first response back instead of a
 * second send. Keys are scoped to (owner, route). The same key with a different
 * request body is refused with 409 IDEMPOTENCY_KEY_REUSED, and a retry that
 * arrives while the first request is still running is refused with 409
 * IDEMPOTENCY_REQUEST_IN_PROGRESS. A request that fails stores nothing, so the
 * client can retry it with the same key.
 */

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_MEMORY_ENTRIES = 10_000;
const KEY_PATTERN = /^[\x21-\x7e]{1,255}$/;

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
}

interface Entry {
  requestHash: string;
  response: StoredIdempotentResponse;
  expiresAt: number;
}

export type IdempotencyClaim =
  | { kind: 'replay'; response: StoredIdempotentResponse }
  | { kind: 'claimed'; complete(response: StoredIdempotentResponse): void; release(): void };

export interface IdempotencyStoreOptions {
  /** Optional sqlite database; stored responses then survive a restart. */
  db?: DatabaseSync;
  ttlMs?: number;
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
      'Idempotency-Key must be 1-255 printable ASCII characters with no spaces',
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

export class IdempotencyStore {
  private readonly entries = new Map<string, Entry>();
  private readonly inFlight = new Map<string, string>();
  private readonly db?: DatabaseSync;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: IdempotencyStoreOptions = {}) {
    this.db = options.db;
    this.ttlMs = options.ttlMs ?? IDEMPOTENCY_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  private scopeKey(ownerId: string, route: string, key: string): string {
    return JSON.stringify([ownerId, route, key]);
  }

  private load(scope: string, nowMs: number): Entry | undefined {
    const cached = this.entries.get(scope);
    if (cached) {
      if (cached.expiresAt > nowMs) return cached;
      this.entries.delete(scope);
    }
    if (!this.db) return undefined;
    const row = this.db
      .prepare('SELECT request_hash, status_code, response_json, expires_at FROM idempotency_keys WHERE scope_key = ?')
      .get(scope) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const expiresAt = Number(row['expires_at']);
    if (!(expiresAt > nowMs)) {
      this.db.prepare('DELETE FROM idempotency_keys WHERE scope_key = ?').run(scope);
      return undefined;
    }
    const entry: Entry = {
      requestHash: String(row['request_hash']),
      response: { statusCode: Number(row['status_code']), body: JSON.parse(String(row['response_json'])) },
      expiresAt,
    };
    this.remember(scope, entry, nowMs);
    return entry;
  }

  private remember(scope: string, entry: Entry, nowMs: number): void {
    if (this.entries.size >= MAX_MEMORY_ENTRIES) {
      for (const [key, value] of this.entries) {
        if (value.expiresAt <= nowMs) this.entries.delete(key);
      }
      while (this.entries.size >= MAX_MEMORY_ENTRIES) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        // Evicted from memory only; the sqlite copy (when configured) still answers.
        this.entries.delete(oldest);
      }
    }
    this.entries.set(scope, entry);
  }

  /**
   * Looks up a key. Returns the stored response for a matching retry, or a claim the caller
   * must complete (on success) or release (on failure). Throws 409 on a body mismatch or
   * when the same key is still being processed.
   */
  begin(ownerId: string, route: string, key: string, requestHash: string): IdempotencyClaim {
    const nowMs = this.now();
    const scope = this.scopeKey(ownerId, route, key);
    const existing = this.load(scope, nowMs);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new IdempotencyError(
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was already used with a different request body',
          409,
        );
      }
      return { kind: 'replay', response: existing.response };
    }
    const running = this.inFlight.get(scope);
    if (running !== undefined) {
      throw new IdempotencyError(
        running === requestHash ? 'IDEMPOTENCY_REQUEST_IN_PROGRESS' : 'IDEMPOTENCY_KEY_REUSED',
        running === requestHash
          ? 'A request with this Idempotency-Key is still being processed'
          : 'This Idempotency-Key was already used with a different request body',
        409,
      );
    }
    this.inFlight.set(scope, requestHash);
    let settled = false;
    return {
      kind: 'claimed',
      complete: (response) => {
        if (settled) return;
        settled = true;
        this.inFlight.delete(scope);
        const createdAt = this.now();
        const entry: Entry = { requestHash, response, expiresAt: createdAt + this.ttlMs };
        this.remember(scope, entry, createdAt);
        if (this.db) {
          try {
            this.db
              .prepare(
                `INSERT INTO idempotency_keys (scope_key, owner_id, route, idempotency_key, request_hash, status_code, response_json, created_at, expires_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(scope_key) DO UPDATE SET
                   request_hash = excluded.request_hash,
                   status_code = excluded.status_code,
                   response_json = excluded.response_json,
                   created_at = excluded.created_at,
                   expires_at = excluded.expires_at`,
              )
              .run(
                scope,
                ownerId,
                route,
                key,
                requestHash,
                response.statusCode,
                JSON.stringify(response.body ?? null),
                createdAt,
                entry.expiresAt,
              );
            this.db.prepare('DELETE FROM idempotency_keys WHERE expires_at <= ?').run(createdAt);
          } catch (error) {
            // The in-memory copy still dedupes retries to this process.
            console.error(
              `[quant-mail] idempotency persist failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      },
      release: () => {
        if (settled) return;
        settled = true;
        this.inFlight.delete(scope);
      },
    };
  }
}
