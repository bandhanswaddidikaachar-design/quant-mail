import { DatabaseSync } from 'node:sqlite';
import { configureSqliteConnection } from './sqlite-pragmas.js';

import type { QueuedDelivery, SovereignRetryEntry, SovereignRetryStore } from './sovereign-mail-engine.js';

/**
 * On-disk queue of outbound deliveries that are waiting for a retry, so a restart or
 * deploy does not silently drop mail that a remote server deferred. Uses Node's
 * built-in `node:sqlite`; ':memory:' keeps the same behaviour for tests and dev.
 */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS delivery_retries (
  key TEXT PRIMARY KEY,
  item TEXT NOT NULL,
  notify INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS delivery_retries_due ON delivery_retries (due_at);
`;

function parseItem(raw: string): QueuedDelivery | undefined {
  try {
    const value = JSON.parse(raw) as Partial<QueuedDelivery>;
    if (
      typeof value.messageId !== 'string' ||
      typeof value.domain !== 'string' ||
      typeof value.envelopeFrom !== 'string' ||
      typeof value.rawMessage !== 'string' ||
      typeof value.attempts !== 'number' ||
      !Array.isArray(value.recipients) ||
      value.recipients.length === 0 ||
      !value.recipients.every((recipient) => typeof recipient === 'string')
    ) {
      return undefined;
    }
    return {
      messageId: value.messageId,
      domain: value.domain,
      envelopeFrom: value.envelopeFrom,
      originalSender: typeof value.originalSender === 'string' ? value.originalSender : value.envelopeFrom,
      recipients: value.recipients,
      rawMessage: value.rawMessage,
      attempts: value.attempts,
      // Submission mail must stay on the primary relay after a restart too.
      ...(value.primaryRelayOnly === true ? { primaryRelayOnly: true } : {}),
    };
  } catch {
    return undefined;
  }
}

export class SqliteRetryStore implements SovereignRetryStore {
  private readonly db: DatabaseSync;

  constructor(options: { dbPath?: string } = {}) {
    const path = options.dbPath ?? ':memory:';
    this.db = new DatabaseSync(path);
    // FULL, not NORMAL: a queued retry is a send the API already accepted, so it must survive a
    // power loss or OS crash, not only an app crash.
    configureSqliteConnection(this.db, path, { synchronous: 'FULL' });
    this.db.exec(SCHEMA_SQL);
  }

  save(entry: SovereignRetryEntry): void {
    this.db
      .prepare(
        `INSERT INTO delivery_retries (key, item, notify, due_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET item = excluded.item, notify = excluded.notify,
           due_at = excluded.due_at, updated_at = excluded.updated_at`,
      )
      .run(entry.key, JSON.stringify(entry.item), entry.notify ? 1 : 0, Math.floor(entry.dueAt), Date.now());
  }

  remove(key: string): void {
    this.db.prepare('DELETE FROM delivery_retries WHERE key = ?').run(key);
  }

  /** All valid entries, soonest first. Rows that no longer parse are dropped. */
  loadAll(): SovereignRetryEntry[] {
    const rows = this.db
      .prepare('SELECT key, item, notify, due_at FROM delivery_retries ORDER BY due_at ASC')
      .all() as Array<Record<string, unknown>>;
    const entries: SovereignRetryEntry[] = [];
    for (const row of rows) {
      const key = String(row['key']);
      const item = parseItem(String(row['item']));
      if (!item) {
        this.remove(key);
        continue;
      }
      entries.push({ key, item, notify: Number(row['notify']) === 1, dueAt: Number(row['due_at']) });
    }
    return entries;
  }

  get size(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM delivery_retries').get() as Record<string, unknown>;
    return Number(row['n']);
  }

  close(): void {
    this.db.close();
  }
}
