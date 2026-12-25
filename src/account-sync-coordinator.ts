import { createHash } from 'node:crypto';
import { extractMessageIds } from './mox-adapter.js';
import {
  MultiAccountSyncError, publicMailAccount,
  type LiveSyncOptions, type LiveSyncResult, type MultiAccountSyncEngine, type RedactedMailAccount,
} from './multi-account-sync.js';
import type { IngestEmailResult, SmartInboxEngine } from './smart-inbox.js';

type ImportOptions = Pick<LiveSyncOptions, 'mailbox' | 'maxMessages' | 'forceFullResync' | 'resume'>;

/** Only allowlisted metadata crosses the HTTP boundary, including in the legacy syncResult. */
export interface AccountSyncOutcome {
  ok: boolean;
  accountId: string;
  account: RedactedMailAccount;
  syncedCount: number;
  ingested: number;
  duplicates: number;
  hasMore: boolean;
  status: RedactedMailAccount['status'];
  syncedAt?: string;
  errors?: string[];
  syncError?: string;
  syncResult?: Omit<LiveSyncResult, 'messages' | 'cursor'>;
  error?: { code: string; message: string };
}

type Pass = { statusCode: number; body: AccountSyncOutcome };

/** One coordinator per server. Explicit relinks/disconnects invalidate the flight for that authorization. */
export class AccountSyncCoordinator {
  private readonly flights = new Map<string, Promise<Pass>>();

  constructor(
    private readonly engine: MultiAccountSyncEngine,
    private readonly inbox: SmartInboxEngine,
    private readonly ensureDurable: (result: IngestEmailResult) => void,
    private readonly persistRemoval: (ownerId: string, accountId: string, providerMessageId: string) => void = () => {},
    private readonly repairRemovalThreads: (ownerId: string, accountId: string, providerMessageId: string) => void = () => {},
  ) {}

  invalidate(ownerId: string, accountId: string): void {
    this.flights.delete(JSON.stringify([ownerId, accountId]));
  }

  run(ownerId: string, accountId: string, options: ImportOptions = {}): Promise<Pass> {
    const key = JSON.stringify([ownerId, accountId]);
    const active = this.flights.get(key);
    if (active) return active;
    const flight = this.import(ownerId, accountId, options).finally(() => {
      if (this.flights.get(key) === flight) this.flights.delete(key);
    });
    this.flights.set(key, flight);
    return flight;
  }

  private async import(ownerId: string, accountId: string, options: ImportOptions): Promise<Pass> {
    if (!ownerId || !this.engine.getAccount(accountId, ownerId)) {
      throw new MultiAccountSyncError('ACCOUNT_NOT_FOUND', 'Mailbox not found', 404);
    }
    let ingested = 0;
    let duplicates = 0;
    let syncResult: AccountSyncOutcome['syncResult'];
    let statusCode = 200;
    let error: AccountSyncOutcome['error'];
    try {
      const result = await this.engine.syncAccountLive(accountId, ownerId, {
        ...options,
        onMessageRemoved: (ref) => {
          // Provider deleted or removed the copy: hide the matching owner+account row (never hard-delete).
          this.inbox.removeByProviderId(ownerId, accountId, ref.providerMessageId);
          // Unguarded: a failed tombstone write throws, so the sync checkpoint does not advance
          // and the next pass retries the removal. Runs even when memory had nothing to hide.
          try {
            this.persistRemoval(ownerId, accountId, ref.providerMessageId);
            // Repair the thread summary row too: when a prior pass failed mid-way, the in-memory
            // thread already has the correct count/unread, but the stored summary may be stale.
            this.repairRemovalThreads(ownerId, accountId, ref.providerMessageId);
          } catch {
            throw new MultiAccountSyncError('IMPORT_SAVE_FAILED', 'Could not save removed message', 500);
          }
        },
        onMessage: (message) => {
          // Preserve real RFC IDs; supply a stable local ID only when a provider omitted one.
          const hasId = extractMessageIds(message.parsed.headers['message-id']?.[0]).length > 0;
          const rawEmail = hasId ? message.raw :
            `Message-ID: <import-${createHash('sha256').update(JSON.stringify([accountId, message.providerMessageId])).digest('hex')}@quantmail.invalid>\r\n${message.raw}`;
          const stored = this.inbox.ingestEmail(
            { ownerId, accountId, rawEmail, unread: message.unread, providerMessageId: message.providerMessageId },
            { suppressObserver: true },
          );
          this.ensureDurable(stored);
          if (stored.duplicate) duplicates++;
          else ingested++;
        },
      });
      const { provider, syncedCount, hasMore, requiresFullResync, startedAt, finishedAt } = result;
      syncResult = { accountId, provider, syncedCount, hasMore, requiresFullResync, startedAt, finishedAt,
        warnings: result.warnings.length ? ['PROVIDER_WARNING'] : [] };
    } catch (cause) {
      const failure = cause instanceof MultiAccountSyncError ? cause : undefined;
      const reauth = failure?.code === 'ACCOUNT_NEEDS_REAUTH' || failure?.code.startsWith('OAUTH_REFRESH_');
      const code = reauth ? 'ACCOUNT_NEEDS_REAUTH' : failure?.code ?? 'SYNC_FAILED';
      statusCode = reauth ? 409 : failure && failure.statusCode !== 401 ? failure.statusCode : 502;
      error = { code, message: reauth ? 'Reconnect this mailbox' : 'Mailbox sync failed' };
    }
    const account = publicMailAccount(this.engine.getAccount(accountId, ownerId)!);
    return {
      statusCode,
      body: {
        ok: !error, accountId, account, status: account.status,
        syncedCount: ingested + duplicates, ingested, duplicates,
        hasMore: account.syncCursor.hasMore ?? false, syncedAt: account.syncCursor.lastSyncedAt,
        ...(error ? { error, errors: [error.code], syncError: error.code } : { syncResult }),
      },
    };
  }
}
