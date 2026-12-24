import type { DatabaseSync } from 'node:sqlite';

/** Default wait before a locked database returns SQLITE_BUSY. */
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

export interface SqliteConnectionOptions {
  /** Busy timeout in ms (default 5000). Clamped to 0..600000. */
  busyTimeoutMs?: number;
  /**
   * `NORMAL` (default) can lose the last commits on power loss or an OS crash, never on an app
   * crash, and never corrupts the file in WAL mode. Use `FULL` where a commit is a promise already
   * made to a user, such as an accepted send or a session revocation.
   */
  synchronous?: 'NORMAL' | 'FULL';
  /** When true, a failed WAL switch (read-only or unusual filesystems) is ignored. */
  walOptional?: boolean;
}

export function isMemoryPath(path: string | undefined): boolean {
  return path === undefined || path === ':memory:';
}

/**
 * The one connection setup for every DatabaseSync store, in this order: busy_timeout, then
 * journal_mode=WAL, then synchronous. In-memory databases only get busy_timeout: WAL and
 * synchronous have no effect there (journal_mode stays "memory").
 */
export function configureSqliteConnection(
  db: DatabaseSync,
  path: string | undefined,
  options: SqliteConnectionOptions = {},
): void {
  const raw = options.busyTimeoutMs;
  const busy =
    raw === undefined || !Number.isFinite(raw) ? DEFAULT_BUSY_TIMEOUT_MS : Math.min(600_000, Math.max(0, Math.floor(raw)));
  db.exec(`PRAGMA busy_timeout = ${busy};`);
  if (isMemoryPath(path)) return;
  if (options.walOptional) {
    try {
      db.exec('PRAGMA journal_mode = WAL;');
    } catch {
      // Read-only or unusual filesystems may not support WAL; the store still works.
    }
  } else {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec(`PRAGMA synchronous = ${options.synchronous === 'FULL' ? 'FULL' : 'NORMAL'};`);
}
