import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { configureSqliteConnection } from './sqlite-pragmas.js';

/**
 * QuantMail built-in persistence layer.
 *
 * Zero external dependencies: uses Node's built-in `node:sqlite`
 * (`DatabaseSync`) with WAL journaling and an FTS5 index over messages. When
 * the runtime's SQLite build omits FTS5 the store automatically falls back to
 * `LIKE` search, so the public API is stable either way.
 */

export class SqliteStoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SqliteStoreError';
    this.code = code;
  }
}

export interface SqliteMailStoreOptions {
  /** Database file path, or `':memory:'` (default). */
  path?: string;
  /** Alias for `path`, kept for callers that use `filename`. */
  filename?: string;
  /** SQLite busy timeout in milliseconds (default 5000). */
  busyTimeoutMs?: number;
  /** Disable FTS5 even when the runtime supports it (forces LIKE search). */
  enableFts5?: boolean;
}

export interface SqliteUserRecord {
  id: string;
  email: string;
  handle: string;
  passwordHash: string;
  displayName: string;
  avatarUrl?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SqliteUserInput {
  id?: string;
  email: string;
  handle: string;
  passwordHash?: string;
  password_hash?: string;
  displayName?: string;
  display_name?: string;
  avatarUrl?: string | null;
  avatar_url?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface SqliteAuthVerificationRecord {
  id: string;
  email: string;
  code: string;
  verificationToken?: string | null;
  expiresAt: string;
  used: boolean | number;
  createdAt: string;
}

export interface SqliteAccountRecord {
  accountId: string;
  ownerId: string;
  provider: string;
  email: string;
  displayName: string;
  /** Opaque AES-256-GCM envelope for durable OAuth, otherwise a fingerprint. */
  encryptedCredentials: unknown;
  aliases?: unknown;
  status?: string;
  syncCursor?: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface SqliteThreadRecord {
  threadId: string;
  ownerId: string;
  accountIds: string[];
  subject: string;
  snippet: string;
  participants: string[];
  primarySender: string;
  folder: string;
  previousFolder?: string | null;
  category: string;
  focus: string;
  unread: boolean;
  flagged: boolean;
  snoozedUntil?: string | null;
  highestPhishingRisk: number;
  phishingVerdict: string;
  messageCount: number;
  lastMessageAt: string;
  createdAt: string;
  updatedAt: string;
  /** User labels. When omitted on upsert, stored labels are left unchanged. */
  labels?: string[];
  /** Pinned threads sort first. Defaults to false. */
  pinned?: boolean;
  /** Highest importance of any message in the thread: 'low' | 'normal' | 'high'. */
  importance?: string | null;
  /** Read-only: true when any stored message has attachments. Only populated by listThreads. */
  hasAttachments?: boolean;
}

export interface SqliteThreadQueryFilters {
  ownerId?: string;
  accountId?: string;
  folder?: string;
  /** Threads in any of these folders are left out (e.g. TRASH and SPAM for all-folder search). */
  excludeFolders?: string[];
  category?: string;
  focus?: string;
  q?: string;
  unreadOnly?: boolean;
  flaggedOnly?: boolean;
  /** Case-insensitive exact label match. */
  label?: string;
  /** true = unread only, false = read only. */
  unread?: boolean;
  /** true = flagged only, false = unflagged only. */
  flagged?: boolean;
  /** true = threads with at least one attachment, false = without. */
  hasAttachments?: boolean;
  /** true = pinned only, false = unpinned only. */
  pinned?: boolean;
  /** Threads whose message bodies mention any of these terms (e.g. "@handle", an address). */
  mentions?: string[];
  /** Substring match on any message sender address/name in the thread. */
  from?: string;
  /** ISO timestamp; last_message_at >= since. */
  since?: string;
  /** ISO timestamp; last_message_at < before. */
  before?: string;
  limit?: number;
  /** Legacy OFFSET paging. Ignored when `cursor` is set. */
  offset?: number;
  /** Opaque keyset cursor from a previous `listThreadsPage` call (`nextCursor`). */
  cursor?: string;
}

export interface SqliteThreadPage {
  threads: SqliteThreadRecord[];
  /** Pass back as `cursor` for the next page; null when there are no more rows. */
  nextCursor: string | null;
}

export interface SqliteMessagePageOptions {
  /** Page size, 1..1000 (default 200). */
  limit?: number;
  /** Opaque cursor from a previous `listMessagesByThreadPage` call; returns the next older page. */
  cursor?: string;
}

export interface SqliteMessagePage {
  /** Oldest first (newest last), like `listMessagesByThread`. */
  messages: SqliteMessageRecord[];
  /** Cursor for the next older page; null when the oldest message is included. */
  nextCursor: string | null;
}

export type SqliteThreadReportReason = 'SPAM' | 'PHISHING' | 'ABUSE' | 'OTHER';

export interface SqliteThreadReportRecord {
  reportId: string;
  ownerId: string;
  threadId: string;
  reason: SqliteThreadReportReason;
  note?: string | null;
  senderEmail?: string | null;
  previousFolder?: string | null;
  createdAt: string;
}

export interface SqliteThreadPatch {
  folder?: string;
  previousFolder?: string | null;
  category?: string;
  focus?: string;
  unread?: boolean;
  flagged?: boolean;
  snoozedUntil?: string | null;
  highestPhishingRisk?: number;
  phishingVerdict?: string;
  snippet?: string;
  messageCount?: number;
  lastMessageAt?: string;
  updatedAt?: string;
}

export interface SqliteMessageRecord {
  id: string;
  threadId: string;
  ownerId: string;
  accountId: string;
  messageId: string;
  inReplyTo?: string | null;
  references: string[];
  from: string;
  fromName?: string | null;
  to: string[];
  cc: string[];
  replyTo: string[];
  subject: string;
  body: string;
  htmlBody?: string | null;
  attachments: unknown;
  phishingSignals: unknown;
  /** Provider's own message id (Gmail id, Graph id, IMAP uid key). NULL for mail that did not come from a linked account sync. */
  providerMessageId?: string | null;
  /** Set when the provider reports the message deleted or removed. Hidden from listings, never hard-deleted. */
  removedAt?: string | null;
  /** Full phishing scan report (JSON). When omitted on upsert, the stored value is kept. */
  phishing?: unknown;
  /** Classification result (JSON). When omitted on upsert, the stored value is kept. */
  classification?: unknown;
  folder?: string;
  category?: string;
  focus?: string;
  unread?: boolean;
  sentAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface SqliteDraftRecord {
  draftId: string;
  ownerId: string;
  accountId: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  htmlBody?: string | null;
  inReplyTo?: string | null;
  references: string[];
  threadId?: string | null;
  /** Attachments (JSON). When omitted on upsert, the stored value is kept. */
  attachments?: unknown;
  createdAt: string;
  updatedAt: string;
}

export type SqliteScheduledSendStatus = 'SCHEDULED' | 'SENT' | 'CANCELLED' | 'FAILED';

export interface SqliteScheduledSendRecord {
  jobId: string;
  ownerId: string;
  accountId: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  htmlBody?: string | null;
  inReplyTo?: string | null;
  references: string[];
  draftId?: string | null;
  approvalGrantId?: string | null;
  /** Attachments (JSON). When omitted on upsert, the stored value is kept. */
  attachments?: unknown;
  scheduledAt: string;
  status: SqliteScheduledSendStatus;
  createdAt: string;
  executedAt?: string | null;
  messageId?: string | null;
  error?: string | null;
}

export interface SqliteSenderCategoryOverrideRecord {
  ownerId: string;
  senderEmail: string;
  category: string;
  source: string;
  updatedAt: string;
}

export interface SqliteApiKeyRecord {
  keyId: string;
  ownerId: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  scopes: string[];
  createdAt: string;
  expiresAt?: string | null;
  lastUsedAt?: string | null;
  revokedAt?: string | null;
}

export interface SqliteDomainRecord {
  domainId: string;
  ownerId: string;
  domain: string;
  dkimSelector: string;
  dnsStatus: string;
  dnsScore: number;
  dnsGrade: string;
  dnsReport: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface SqliteWebhookRecord {
  webhookId: string;
  ownerId: string;
  accountId?: string | null;
  url: string;
  secret: string;
  events: string[];
  enabled: boolean;
  failureCount: number;
  createdAt: string;
  updatedAt: string;
  lastTriggeredAt?: string | null;
}

export interface SqliteWebhookDeliveryRecord {
  deliveryId: string;
  webhookId: string;
  event: string;
  status: string;
  attempt: number;
  requestBody: string;
  responseStatus?: number | null;
  responseBody?: string | null;
  error?: string | null;
  createdAt: string;
  deliveredAt?: string | null;
}

export interface SqliteSuppressionRecord {
  ownerId: string;
  email: string;
  reason: string;
  source: string;
  createdAt: string;
}

export interface SqliteSuppressionInput {
  ownerId: string;
  email: string;
  reason?: string;
  source?: string;
  createdAt?: string;
}

export interface SqliteEmailLogRecord {
  logId: string;
  ownerId: string;
  accountId?: string | null;
  direction: string;
  messageId?: string | null;
  from: string;
  to: string[];
  subject: string;
  status: string;
  provider?: string | null;
  error?: string | null;
  metadata: unknown;
  createdAt: string;
}

export interface SqliteUnsubscribeRecord {
  ownerId: string;
  email: string;
  reason: string;
  source: string;
  createdAt: string;
}

export interface SqliteUnsubscribeInput {
  ownerId: string;
  email: string;
  reason?: string;
  source?: string;
  createdAt?: string;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  handle TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_handle ON users(handle);

CREATE TABLE IF NOT EXISTS auth_verifications (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code TEXT NOT NULL,
  verification_token TEXT,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_verifications_email ON auth_verifications(email);
CREATE INDEX IF NOT EXISTS idx_auth_verifications_token ON auth_verifications(verification_token);

CREATE TABLE IF NOT EXISTS accounts (
  account_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  email TEXT NOT NULL,
  display_name TEXT NOT NULL,
  encrypted_credentials_json TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'CONNECTED',
  sync_cursor_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_id, email)
);
CREATE INDEX IF NOT EXISTS idx_accounts_owner ON accounts(owner_id);

CREATE TABLE IF NOT EXISTS threads (
  thread_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  account_ids_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL,
  snippet TEXT NOT NULL DEFAULT '',
  participants_json TEXT NOT NULL DEFAULT '[]',
  primary_sender TEXT NOT NULL,
  folder TEXT NOT NULL DEFAULT 'INBOX',
  previous_folder TEXT,
  category TEXT NOT NULL DEFAULT 'PRIMARY',
  focus TEXT NOT NULL DEFAULT 'FOCUSED',
  unread INTEGER NOT NULL DEFAULT 1,
  flagged INTEGER NOT NULL DEFAULT 0,
  snoozed_until TEXT,
  highest_phishing_risk INTEGER NOT NULL DEFAULT 0,
  phishing_verdict TEXT NOT NULL DEFAULT 'SAFE',
  message_count INTEGER NOT NULL DEFAULT 0,
  last_message_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_owner_folder ON threads(owner_id, folder, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_owner_category ON threads(owner_id, category, last_message_at DESC);

CREATE TABLE IF NOT EXISTS thread_reports (
  report_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  note TEXT,
  sender_email TEXT,
  previous_folder TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_thread_reports_owner ON thread_reports(owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  rfc_message_id TEXT NOT NULL,
  in_reply_to TEXT,
  references_json TEXT NOT NULL DEFAULT '[]',
  from_address TEXT NOT NULL,
  from_name TEXT,
  to_addresses_json TEXT NOT NULL DEFAULT '[]',
  cc_addresses_json TEXT NOT NULL DEFAULT '[]',
  reply_to_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  body_html TEXT,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  phishing_signals_json TEXT NOT NULL DEFAULT '[]',
  folder TEXT NOT NULL DEFAULT 'INBOX',
  category TEXT NOT NULL DEFAULT 'PRIMARY',
  focus TEXT NOT NULL DEFAULT 'FOCUSED',
  unread INTEGER NOT NULL DEFAULT 1,
  sent_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, sent_at);
CREATE INDEX IF NOT EXISTS idx_messages_owner ON messages(owner_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_rfc_id ON messages(rfc_message_id);

CREATE TABLE IF NOT EXISTS drafts (
  draft_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  from_address TEXT NOT NULL,
  to_addresses_json TEXT NOT NULL DEFAULT '[]',
  cc_addresses_json TEXT NOT NULL DEFAULT '[]',
  bcc_addresses_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  body_html TEXT,
  in_reply_to TEXT,
  references_json TEXT NOT NULL DEFAULT '[]',
  thread_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drafts_owner ON drafts(owner_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS scheduled_sends (
  job_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  from_address TEXT NOT NULL,
  to_addresses_json TEXT NOT NULL DEFAULT '[]',
  cc_addresses_json TEXT NOT NULL DEFAULT '[]',
  bcc_addresses_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  body_html TEXT,
  in_reply_to TEXT,
  references_json TEXT NOT NULL DEFAULT '[]',
  draft_id TEXT,
  approval_grant_id TEXT,
  scheduled_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'SCHEDULED',
  created_at TEXT NOT NULL,
  executed_at TEXT,
  message_id TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_scheduled_status ON scheduled_sends(status, scheduled_at);

CREATE TABLE IF NOT EXISTS sender_category_overrides (
  owner_id TEXT NOT NULL,
  sender_email TEXT NOT NULL,
  category TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'USER_MANUAL',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, sender_email)
);

CREATE TABLE IF NOT EXISTS api_keys (
  key_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  expires_at TEXT,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_api_keys_owner ON api_keys(owner_id);

CREATE TABLE IF NOT EXISTS domains (
  domain_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  dkim_selector TEXT NOT NULL DEFAULT 'mox',
  dns_status TEXT NOT NULL DEFAULT 'UNKNOWN',
  dns_score INTEGER NOT NULL DEFAULT 0,
  dns_grade TEXT NOT NULL DEFAULT 'F',
  dns_report_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_id, domain)
);

CREATE TABLE IF NOT EXISTS webhooks (
  webhook_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  account_id TEXT,
  url TEXT NOT NULL,
  secret TEXT NOT NULL DEFAULT '',
  events_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  failure_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_triggered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_webhooks_owner ON webhooks(owner_id);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES webhooks(webhook_id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  request_body TEXT NOT NULL DEFAULT '',
  response_status INTEGER,
  response_body TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook ON webhook_deliveries(webhook_id, created_at DESC);

CREATE TABLE IF NOT EXISTS suppressions (
  owner_id TEXT NOT NULL,
  email TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'manual-suppression',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, email)
);

CREATE TABLE IF NOT EXISTS email_logs (
  log_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  account_id TEXT,
  direction TEXT NOT NULL,
  message_id TEXT,
  from_address TEXT NOT NULL DEFAULT '',
  to_addresses_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  provider TEXT,
  error TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_logs_owner ON email_logs(owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS unsubscribes (
  owner_id TEXT NOT NULL,
  email TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'unsubscribed',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, email)
);

-- Idempotency-Key claims and results for send routes (see src/idempotency.ts). Rows expire after 24 h.
-- state: in_progress (claim_id holds it until lease_until), partial (progress_json kept for a resume),
-- completed (status_code + response_json; response_json is NULL when the body was over the size cap).
CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope_key TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  route TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'in_progress',
  status_code INTEGER,
  response_json TEXT,
  progress_json TEXT NOT NULL DEFAULT '[]',
  claim_id TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_idempotency_keys_expires ON idempotency_keys(expires_at);

-- Replay cache for bearer-authenticated Mox webhooks (see src/webhook-replay.ts). replay_key is a
-- sha256 of the payload-derived key. state: in_progress (claim_id holds it until lease_until) or
-- completed. Rows expire after 24 h.
CREATE TABLE IF NOT EXISTS mox_webhook_replay (
  replay_key TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  claim_id TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mox_webhook_replay_expires ON mox_webhook_replay(expires_at);
`;

const FTS_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  message_id UNINDEXED,
  subject,
  body_text,
  from_address
);
CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, message_id, subject, body_text, from_address)
  VALUES (new.rowid, new.id, new.subject, new.body_text, new.from_address);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.rowid;
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.rowid;
  INSERT INTO messages_fts(rowid, message_id, subject, body_text, from_address)
  VALUES (new.rowid, new.id, new.subject, new.body_text, new.from_address);
END;
`;

type Row = Record<string, unknown>;
type SqlParam = string | number | null;

/**
 * SQL predicate for a thread that has tombstoned copies and no live copy: the row is kept for
 * its tombstones but must not appear in thread lists. Threads with no message rows are not matched.
 */
const REMOVED_ONLY_THREAD_SQL = `(EXISTS (SELECT 1 FROM messages rm WHERE rm.thread_id = threads.thread_id AND rm.removed_at IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM messages lm WHERE lm.thread_id = threads.thread_id AND lm.removed_at IS NULL))`;

function nowIso(): string {
  return new Date().toISOString();
}

function toText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  return '';
}

function toOptionalText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = toText(value);
  return text.length > 0 ? text : null;
}

function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return fallback;
}

function toBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  return toNumber(value) !== 0;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function jsonText(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  try {
    return JSON.stringify(value) ?? fallback;
  } catch {
    return fallback;
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function normalizeEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(normalized)) {
    throw new SqliteStoreError('INVALID_EMAIL', `Invalid email address '${email}'`);
  }
  return normalized;
}

function likePattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, '\\$&')}%`;
}

/** Trims, drops empties/over-long values, dedupes case-insensitively (first spelling wins). */
function normalizeLabels(labels: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of stringArray(labels)) {
    const label = raw.trim().slice(0, 64);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
  }
  return out;
}

function applyLabelChange(current: string[], change: { add?: string[]; remove?: string[] }): string[] {
  const removeKeys = new Set(normalizeLabels(change.remove ?? []).map((l) => l.toLowerCase()));
  const kept = normalizeLabels(current).filter((l) => !removeKeys.has(l.toLowerCase()));
  return normalizeLabels([...kept, ...normalizeLabels(change.add ?? []).filter((l) => !removeKeys.has(l.toLowerCase()))]);
}

function toFtsQuery(query: string): string {
  const tokens = query
    .split(/[^\p{L}\p{N}@._-]+/u)
    .map((token) => token.trim())
    .filter(Boolean);
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(' ');
}

/** Default and maximum page sizes for messages in one thread. */
export const DEFAULT_THREAD_MESSAGE_LIMIT = 200;
const MAX_THREAD_MESSAGE_LIMIT = 1_000;

/**
 * Composite indexes for the hot read paths, verified with EXPLAIN QUERY PLAN.
 * Applied after the column migrations because they cover `pinned`, which older
 * databases only gain through ALTER TABLE. IF NOT EXISTS makes them safe to run
 * on every open of an existing database.
 */
export const HOT_PATH_INDEXES: ReadonlyArray<{ name: string; sql: string }> = [
  // Thread list per folder, keyset order (pinned, last_message_at, thread_id), no temp sort.
  {
    name: 'idx_threads_owner_folder_keyset',
    sql: 'CREATE INDEX IF NOT EXISTS idx_threads_owner_folder_keyset ON threads(owner_id, folder, pinned DESC, last_message_at DESC, thread_id DESC)',
  },
  // Thread list across folders (search with excludeFolders, mentions, owner hydration).
  {
    name: 'idx_threads_owner_keyset',
    sql: 'CREATE INDEX IF NOT EXISTS idx_threads_owner_keyset ON threads(owner_id, pinned DESC, last_message_at DESC, thread_id DESC)',
  },
  // Unread count per folder becomes a covering index range count.
  {
    name: 'idx_threads_owner_folder_unread',
    sql: 'CREATE INDEX IF NOT EXISTS idx_threads_owner_folder_unread ON threads(owner_id, folder, unread)',
  },
  // Messages by thread with the id tie-breaker used by keyset paging.
  {
    name: 'idx_messages_thread_keyset',
    sql: 'CREATE INDEX IF NOT EXISTS idx_messages_thread_keyset ON messages(thread_id, sent_at, id)',
  },
];

interface ThreadCursor {
  pinned: number;
  lastMessageAt: string;
  threadId: string;
}

interface MessageCursor {
  sentAt: string;
  id: string;
}

function encodeCursor(kind: 't' | 'm', parts: Array<string | number>): string {
  return Buffer.from(JSON.stringify({ v: 1, k: kind, p: parts }), 'utf8').toString('base64url');
}

function decodeCursorParts(kind: 't' | 'm', cursor: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new SqliteStoreError('INVALID_CURSOR', 'Cursor is malformed');
  }
  const record = parsed as { v?: unknown; k?: unknown; p?: unknown } | null;
  if (!record || record.v !== 1 || record.k !== kind || !Array.isArray(record.p)) {
    throw new SqliteStoreError('INVALID_CURSOR', 'Cursor is malformed');
  }
  return record.p;
}

function decodeThreadCursor(cursor: string): ThreadCursor {
  const [pinned, lastMessageAt, threadId] = decodeCursorParts('t', cursor);
  if ((pinned !== 0 && pinned !== 1) || typeof lastMessageAt !== 'string' || typeof threadId !== 'string') {
    throw new SqliteStoreError('INVALID_CURSOR', 'Cursor is malformed');
  }
  return { pinned, lastMessageAt, threadId };
}

function decodeMessageCursor(cursor: string): MessageCursor {
  const [sentAt, id] = decodeCursorParts('m', cursor);
  if (typeof sentAt !== 'string' || typeof id !== 'string') {
    throw new SqliteStoreError('INVALID_CURSOR', 'Cursor is malformed');
  }
  return { sentAt, id };
}

function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export class SqliteMailStore {
  readonly db: DatabaseSync;
  readonly path: string;
  readonly fts5Available: boolean;
  private closed = false;

  constructor(options: SqliteMailStoreOptions | string = {}) {
    const config = typeof options === 'string' ? { path: options } : options;
    this.path = config.path ?? config.filename ?? ':memory:';
    this.db = new DatabaseSync(this.path);
    this.db.exec('PRAGMA foreign_keys = ON;');
    // busy_timeout, then WAL + synchronous=NORMAL for persistent files (no-ops for :memory:).
    configureSqliteConnection(this.db, this.path, { busyTimeoutMs: clamp(config.busyTimeoutMs, 0, 600_000, 5_000) });
    this.db.exec(SCHEMA_SQL);
    this.applyColumnMigrations();
    this.applyIndexMigrations();
    this.fts5Available = this.initializeFts5(config.enableFts5 !== false);
  }

  /** Guarded additive migrations: only ADD COLUMN when PRAGMA table_info lacks it. */
  private applyColumnMigrations(): void {
    this.addColumnIfMissing('threads', 'labels_json', "TEXT NOT NULL DEFAULT '[]'");
    // Pinned threads and message importance (low/normal/high).
    this.addColumnIfMissing('threads', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumnIfMissing('threads', 'importance', 'TEXT');
    // Full phishing scan report and classification, so restored messages keep their verdicts.
    this.addColumnIfMissing('messages', 'phishing_json', 'TEXT');
    this.addColumnIfMissing('messages', 'classification_json', 'TEXT');
    // Attachment metadata/content for drafts and scheduled sends, so restored jobs send what the user composed.
    this.addColumnIfMissing('drafts', 'attachments_json', 'TEXT');
    this.addColumnIfMissing('scheduled_sends', 'attachments_json', 'TEXT');
    // Provider message identity for linked-account sync (NULL = unknown, pre-migration rows).
    // removed_at marks provider-side deletions; rows are hidden, never hard-deleted.
    this.addColumnIfMissing('messages', 'provider_message_id', 'TEXT');
    this.addColumnIfMissing('messages', 'removed_at', 'TEXT');
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_messages_provider_id ON messages(owner_id, account_id, provider_message_id)',
    );
  }

  /** Additive, idempotent index migrations for the hot read paths (see HOT_PATH_INDEXES). */
  private applyIndexMigrations(): void {
    for (const index of HOT_PATH_INDEXES) this.db.exec(index.sql);
  }

  private addColumnIfMissing(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
    if (columns.some((col) => toText(col.name) === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  private initializeFts5(enabled: boolean): boolean {
    if (!enabled) return false;
    try {
      this.db.exec(FTS_SQL);
      // Backfill an index created against an existing database (triggers only
      // cover rows written after this point). A populated index is left intact.
      const indexed = this.db.prepare('SELECT COUNT(*) AS count FROM messages_fts').get() as Row | undefined;
      if (toNumber(indexed?.count) === 0) {
        this.db.exec(
          `INSERT INTO messages_fts(rowid, message_id, subject, body_text, from_address)
           SELECT rowid, id, subject, body_text, from_address FROM messages`,
        );
      }
      return true;
    } catch {
      // FTS5 is optional in some SQLite builds; search falls back to LIKE.
      return false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve the original failure if rollback also fails.
      }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // accounts
  // -------------------------------------------------------------------------

  upsertAccount(account: SqliteAccountRecord): void {
    const createdAt = account.createdAt || nowIso();
    const updatedAt = account.updatedAt || createdAt;
    let result: { changes: number | bigint };
    try {
      result = this.db
      .prepare(
        `INSERT INTO accounts (account_id, owner_id, provider, email, display_name, encrypted_credentials_json,
           aliases_json, status, sync_cursor_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
           display_name = excluded.display_name,
           encrypted_credentials_json = excluded.encrypted_credentials_json,
           aliases_json = excluded.aliases_json,
           status = excluded.status,
           sync_cursor_json = excluded.sync_cursor_json,
           updated_at = excluded.updated_at
         WHERE accounts.owner_id = excluded.owner_id AND accounts.provider = excluded.provider
           AND lower(trim(accounts.email)) = lower(trim(excluded.email))`,
      )
      .run(
        account.accountId,
        account.ownerId,
        account.provider,
        account.email,
        account.displayName,
        JSON.stringify(account.encryptedCredentials ?? {}),
        JSON.stringify(account.aliases ?? []),
        account.status ?? 'CONNECTED',
        JSON.stringify(account.syncCursor ?? {}),
          createdAt,
          updatedAt,
        );
    } catch (err: unknown) {
      // Another accountId already holds this owner's address: UNIQUE(owner_id, email).
      if (err instanceof Error && err.message.includes('UNIQUE constraint failed')) {
        throw new SqliteStoreError('ACCOUNT_CONFLICT', 'Mailbox is already linked under another account');
      }
      throw err;
    }
    if (!result.changes) throw new SqliteStoreError('ACCOUNT_CONFLICT', 'Account identity cannot be changed');
  }

  getAccount(accountId: string): SqliteAccountRecord | null {
    const row = this.db.prepare('SELECT * FROM accounts WHERE account_id = ?').get(accountId) as Row | undefined;
    return row ? rowToAccount(row) : null;
  }

  listAccounts(ownerId: string): SqliteAccountRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM accounts WHERE owner_id = ? ORDER BY created_at ASC')
      .all(ownerId) as Row[];
    return rows.map(rowToAccount);
  }

  /** Every persisted account across all owners (boot hydration; not capped). */
  listAllAccounts(): SqliteAccountRecord[] {
    const rows = this.db.prepare('SELECT * FROM accounts ORDER BY created_at ASC').all() as Row[];
    return rows.map(rowToAccount);
  }

  deleteAccount(accountId: string): boolean {
    const result = this.db.prepare('DELETE FROM accounts WHERE account_id = ?').run(accountId);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // threads
  // -------------------------------------------------------------------------

  upsertThread(thread: SqliteThreadRecord): void {
    const createdAt = thread.createdAt || nowIso();
    const updatedAt = thread.updatedAt || createdAt;
    const labelsParam: string | null = thread.labels === undefined ? null : jsonText(normalizeLabels(thread.labels), '[]');
    this.db
      .prepare(
        `INSERT INTO threads (thread_id, owner_id, account_ids_json, subject, snippet, participants_json,
           primary_sender, folder, previous_folder, category, focus, unread, flagged, snoozed_until,
           highest_phishing_risk, phishing_verdict, message_count, last_message_at, created_at, updated_at, labels_json,
           pinned, importance)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, '[]'), ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           owner_id = excluded.owner_id,
           account_ids_json = excluded.account_ids_json,
           subject = excluded.subject,
           snippet = excluded.snippet,
           participants_json = excluded.participants_json,
           primary_sender = excluded.primary_sender,
           folder = excluded.folder,
           previous_folder = excluded.previous_folder,
           category = excluded.category,
           focus = excluded.focus,
           unread = excluded.unread,
           flagged = excluded.flagged,
           snoozed_until = excluded.snoozed_until,
           highest_phishing_risk = excluded.highest_phishing_risk,
           phishing_verdict = excluded.phishing_verdict,
           message_count = excluded.message_count,
           last_message_at = excluded.last_message_at,
           updated_at = excluded.updated_at,
            pinned = excluded.pinned,
            importance = excluded.importance,
            labels_json = CASE WHEN ? IS NULL THEN threads.labels_json ELSE excluded.labels_json END`,
      )
      .run(
        thread.threadId,
        thread.ownerId,
        jsonText(thread.accountIds, '[]'),
        thread.subject,
        thread.snippet,
        jsonText(thread.participants, '[]'),
        thread.primarySender,
        thread.folder,
        thread.previousFolder ?? null,
        thread.category,
        thread.focus,
        thread.unread ? 1 : 0,
        thread.flagged ? 1 : 0,
        thread.snoozedUntil ?? null,
        thread.highestPhishingRisk,
        thread.phishingVerdict,
        thread.messageCount,
        thread.lastMessageAt,
        createdAt,
        updatedAt,
        labelsParam,
        thread.pinned ? 1 : 0,
        thread.importance ?? null,
        labelsParam,
      );
  }

  getThread(threadId: string): SqliteThreadRecord | null {
    const row = this.db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(threadId) as Row | undefined;
    return row ? rowToThread(row) : null;
  }

  /**
   * Threads ordered by (pinned DESC, last_message_at DESC, thread_id DESC).
   * With `cursor` this is keyset paging; without it the legacy `offset` applies.
   */
  listThreads(filters: SqliteThreadQueryFilters = {}): SqliteThreadRecord[] {
    return this.listThreadsPage(filters).threads;
  }

  /**
   * Keyset-paged thread list. Pass `nextCursor` back as `filters.cursor` with the
   * same filters to get the next page. Ties on last_message_at are broken by
   * thread_id, so rows are never skipped or repeated, and threads inserted with a
   * newer timestamp while paging land before the cursor instead of shifting pages.
   */
  listThreadsPage(filters: SqliteThreadQueryFilters = {}): SqliteThreadPage {
    const { where, params } = this.buildThreadWhere(filters);
    const limit = clamp(filters.limit, 1, 1_000, 50);
    let offset = clamp(filters.offset, 0, 1_000_000, 0);
    if (filters.cursor) {
      const after = decodeThreadCursor(filters.cursor);
      where.push('(pinned, last_message_at, thread_id) < (?, ?, ?)');
      params.push(after.pinned, after.lastMessageAt, after.threadId);
      offset = 0;
    }
    const hasAttachmentsColumn = `EXISTS (SELECT 1 FROM messages ma WHERE ma.thread_id = threads.thread_id AND ma.removed_at IS NULL
           AND (CASE WHEN json_valid(ma.attachments_json) THEN json_array_length(ma.attachments_json) ELSE 0 END) > 0) AS has_attachments`;
    const sql = `SELECT threads.*, ${hasAttachmentsColumn} FROM threads ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY pinned DESC, last_message_at DESC, thread_id DESC LIMIT ? OFFSET ?`;
    const rows = this.db.prepare(sql).all(...params, limit + 1, offset) as Row[];
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeCursor('t', [toNumber(last.pinned) ? 1 : 0, toText(last.last_message_at), toText(last.thread_id)])
        : null;
    return { threads: pageRows.map(rowToThread), nextCursor };
  }

  /** Every persisted thread across all owners (boot hydration; not capped). */
  listAllThreads(): SqliteThreadRecord[] {
    const rows = this.db.prepare('SELECT * FROM threads ORDER BY last_message_at ASC').all() as Row[];
    return rows.map(rowToThread);
  }

  /** Counts threads matching the same filters as listThreads (limit/offset ignored). */
  countThreads(filters: SqliteThreadQueryFilters = {}): number {
    const { where, params } = this.buildThreadWhere(filters);
    const sql = `SELECT COUNT(*) AS count FROM threads ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}`;
    const row = this.db.prepare(sql).get(...params) as Row | undefined;
    return toNumber(row?.count);
  }

  /**
   * Focus-tab counts for the same filters as listThreads. The `focus` filter is
   * ignored so callers get the stable totals behind All / Focused / Other.
   */
  countThreadsByFocus(filters: SqliteThreadQueryFilters = {}): { all: number; focused: number; other: number } {
    const { focus: _focus, limit: _limit, offset: _offset, ...rest } = filters;
    const { where, params } = this.buildThreadWhere(rest);
    const sql = `SELECT focus, COUNT(*) AS count FROM threads ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} GROUP BY focus`;
    const rows = this.db.prepare(sql).all(...params) as Row[];
    let focused = 0;
    let other = 0;
    for (const row of rows) {
      const count = toNumber(row.count);
      if (toText(row.focus) === 'FOCUSED') focused += count;
      else other += count;
    }
    return { all: focused + other, focused, other };
  }

  /** Adds/removes labels on an owner's thread. Returns null when the thread does not exist. */
  setThreadLabels(
    threadId: string,
    ownerId: string,
    change: { add?: string[]; remove?: string[] },
  ): SqliteThreadRecord | null {
    const existing = this.getThread(threadId);
    if (!existing) return null;
    if (existing.ownerId !== ownerId) {
      throw new SqliteStoreError('OWNER_MISMATCH', `Thread '${threadId}' does not belong to owner '${ownerId}'`);
    }
    const labels = applyLabelChange(existing.labels ?? [], change);
    this.db
      .prepare('UPDATE threads SET labels_json = ?, updated_at = ? WHERE thread_id = ?')
      .run(jsonText(labels, '[]'), nowIso(), threadId);
    return this.getThread(threadId);
  }

  /** Distinct labels used across an owner's threads, sorted. */
  listLabels(ownerId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT json_each.value AS label FROM threads, json_each(threads.labels_json)
         WHERE threads.owner_id = ? ORDER BY label`,
      )
      .all(ownerId) as Row[];
    return rows.map((row) => toText(row.label)).filter(Boolean);
  }

  insertThreadReport(report: SqliteThreadReportRecord): void {
    this.db
      .prepare(
        `INSERT INTO thread_reports (report_id, owner_id, thread_id, reason, note, sender_email, previous_folder, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        report.reportId,
        report.ownerId,
        report.threadId,
        report.reason,
        report.note ?? null,
        report.senderEmail ?? null,
        report.previousFolder ?? null,
        report.createdAt || nowIso(),
      );
  }

  listThreadReports(ownerId: string, limit = 100): SqliteThreadReportRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM thread_reports WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(ownerId, clamp(limit, 1, 1_000, 100)) as Row[];
    return rows.map((row) => ({
      reportId: toText(row.report_id),
      ownerId: toText(row.owner_id),
      threadId: toText(row.thread_id),
      reason: toText(row.reason) as SqliteThreadReportReason,
      note: toOptionalText(row.note),
      senderEmail: toOptionalText(row.sender_email),
      previousFolder: toOptionalText(row.previous_folder),
      createdAt: toText(row.created_at),
    }));
  }

  private buildThreadWhere(filters: SqliteThreadQueryFilters): { where: string[]; params: SqlParam[] } {
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (filters.ownerId) {
      where.push('owner_id = ?');
      params.push(filters.ownerId);
    }
    // A thread whose every stored copy was provider-removed keeps its row (for the tombstones) but is not listed.
    where.push(`NOT ${REMOVED_ONLY_THREAD_SQL}`);
    if (filters.accountId) {
      where.push('EXISTS (SELECT 1 FROM json_each(account_ids_json) WHERE json_each.value = ?)');
      params.push(filters.accountId);
    }
    if (filters.folder) {
      where.push('folder = ?');
      params.push(filters.folder);
    }
    if (filters.excludeFolders && filters.excludeFolders.length > 0) {
      where.push(`folder NOT IN (${filters.excludeFolders.map(() => '?').join(', ')})`);
      params.push(...filters.excludeFolders);
    }
    if (filters.category) {
      where.push('category = ?');
      params.push(filters.category);
    }
    if (filters.focus) {
      where.push('focus = ?');
      params.push(filters.focus);
    }
    if (filters.unreadOnly) {
      where.push('unread = 1');
    }
    if (filters.flaggedOnly) {
      where.push('flagged = 1');
    }
    if (typeof filters.unread === 'boolean') {
      where.push(`unread = ${filters.unread ? 1 : 0}`);
    }
    if (typeof filters.flagged === 'boolean') {
      where.push(`flagged = ${filters.flagged ? 1 : 0}`);
    }
    if (filters.label && filters.label.trim()) {
      where.push('EXISTS (SELECT 1 FROM json_each(labels_json) WHERE lower(json_each.value) = lower(?))');
      params.push(filters.label.trim());
    }
    if (typeof filters.hasAttachments === 'boolean') {
      where.push(
        `${filters.hasAttachments ? '' : 'NOT '}EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.thread_id AND m.removed_at IS NULL
           AND json_array_length(m.attachments_json) > 0)`,
      );
    }
    if (typeof filters.pinned === 'boolean') {
      where.push(`pinned = ${filters.pinned ? 1 : 0}`);
    }
    if (filters.mentions && filters.mentions.length > 0) {
      const terms = filters.mentions.map((t) => t.trim().toLowerCase()).filter((t) => t.length > 0);
      if (terms.length > 0) {
        const clauses = terms.map(() => `lower(m.body_text) LIKE ? ESCAPE '\\'`).join(' OR ');
        where.push(`EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.thread_id AND m.removed_at IS NULL AND (${clauses}))`);
        for (const term of terms) params.push(likePattern(term));
      }
    }
    if (filters.from && filters.from.trim()) {
      const like = likePattern(filters.from.trim().toLowerCase());
      where.push(
        `(lower(primary_sender) LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.thread_id AND m.removed_at IS NULL
           AND (lower(m.from_address) LIKE ? ESCAPE '\\' OR lower(COALESCE(m.from_name, '')) LIKE ? ESCAPE '\\')))`,
      );
      params.push(like, like, like);
    }
    if (filters.since) {
      where.push('last_message_at >= ?');
      params.push(filters.since);
    }
    if (filters.before) {
      where.push('last_message_at < ?');
      params.push(filters.before);
    }
    if (filters.q && filters.q.trim()) {
      const like = likePattern(filters.q.trim());
      where.push(`(subject LIKE ? ESCAPE '\\' OR snippet LIKE ? ESCAPE '\\' OR primary_sender LIKE ? ESCAPE '\\')`);
      params.push(like, like, like);
    }
    return { where, params };
  }

  updateThread(threadId: string, ownerId: string, patch: SqliteThreadPatch): SqliteThreadRecord | null {
    const existing = this.getThread(threadId);
    if (!existing) return null;
    if (existing.ownerId !== ownerId) {
      throw new SqliteStoreError('OWNER_MISMATCH', `Thread '${threadId}' does not belong to owner '${ownerId}'`);
    }
    const merged: SqliteThreadRecord = {
      ...existing,
      ...definedPatch(patch),
      updatedAt: patch.updatedAt ?? nowIso(),
    };
    this.upsertThread(merged);
    return merged;
  }

  deleteThread(threadId: string): boolean {
    const result = this.db.prepare('DELETE FROM threads WHERE thread_id = ?').run(threadId);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // messages (+ FTS5 search)
  // -------------------------------------------------------------------------

  upsertMessage(message: SqliteMessageRecord): void {
    const createdAt = message.createdAt || nowIso();
    const updatedAt = message.updatedAt || createdAt;
    this.db
      .prepare(
        `INSERT INTO messages (id, thread_id, owner_id, account_id, rfc_message_id, in_reply_to,
           references_json, from_address, from_name, to_addresses_json, cc_addresses_json, reply_to_json,
           subject, body_text, body_html, attachments_json, phishing_signals_json, folder, category, focus,
           unread, sent_at, created_at, updated_at, phishing_json, classification_json, provider_message_id, removed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           phishing_json = COALESCE(excluded.phishing_json, messages.phishing_json),
           classification_json = COALESCE(excluded.classification_json, messages.classification_json),
           provider_message_id = COALESCE(excluded.provider_message_id, messages.provider_message_id),
           removed_at = COALESCE(excluded.removed_at, messages.removed_at),
           thread_id = excluded.thread_id,
           owner_id = excluded.owner_id,
           account_id = excluded.account_id,
           rfc_message_id = excluded.rfc_message_id,
           in_reply_to = excluded.in_reply_to,
           references_json = excluded.references_json,
           from_address = excluded.from_address,
           from_name = excluded.from_name,
           to_addresses_json = excluded.to_addresses_json,
           cc_addresses_json = excluded.cc_addresses_json,
           reply_to_json = excluded.reply_to_json,
           subject = excluded.subject,
           body_text = excluded.body_text,
           body_html = excluded.body_html,
           attachments_json = excluded.attachments_json,
           phishing_signals_json = excluded.phishing_signals_json,
           folder = excluded.folder,
           category = excluded.category,
           focus = excluded.focus,
           unread = excluded.unread,
           sent_at = excluded.sent_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        message.id,
        message.threadId,
        message.ownerId,
        message.accountId,
        message.messageId,
        message.inReplyTo ?? null,
        jsonText(message.references, '[]'),
        message.from,
        message.fromName ?? null,
        jsonText(message.to, '[]'),
        jsonText(message.cc, '[]'),
        jsonText(message.replyTo, '[]'),
        message.subject,
        message.body,
        message.htmlBody ?? null,
        jsonText(message.attachments, '[]'),
        jsonText(message.phishingSignals, '[]'),
        message.folder ?? 'INBOX',
        message.category ?? 'PRIMARY',
        message.focus ?? 'FOCUSED',
        message.unread === false ? 0 : 1,
        message.sentAt,
        createdAt,
        updatedAt,
        message.phishing === undefined ? null : jsonText(message.phishing, 'null'),
        message.classification === undefined ? null : jsonText(message.classification, 'null'),
        message.providerMessageId ?? null,
        message.removedAt ?? null,
      );
  }

  /**
   * Owner- and account-scoped lookup by the provider's own id. Returns the live row (not removed)
   * or null. Never crosses owners or accounts, even when the provider id is the same.
   */
  findMessageByProviderId(ownerId: string, accountId: string, providerMessageId: string): SqliteMessageRecord | null {
    const row = this.db
      .prepare(
        'SELECT * FROM messages WHERE owner_id = ? AND account_id = ? AND provider_message_id = ? AND removed_at IS NULL LIMIT 1',
      )
      .get(ownerId, accountId, providerMessageId) as Row | undefined;
    return row ? rowToMessage(row) : null;
  }

  /**
   * Marks the matching live message removed (hidden from listings). Scoped to owner + account +
   * provider id. Never deletes the row. Returns true when a live row was marked.
   */
  markMessageRemovedByProviderId(
    ownerId: string,
    accountId: string,
    providerMessageId: string,
    removedAt: string,
  ): boolean {
    const result = this.db
      .prepare(
        'UPDATE messages SET removed_at = ? WHERE owner_id = ? AND account_id = ? AND provider_message_id = ? AND removed_at IS NULL',
      )
      .run(removedAt, ownerId, accountId, providerMessageId) as { changes?: number | bigint };
    return Number(result.changes ?? 0) > 0;
  }

  getMessage(id: string): SqliteMessageRecord | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Row | undefined;
    return row ? rowToMessage(row) : null;
  }

  /**
   * Owner of the most recent SENT message whose RFC Message-ID is one of `rfcMessageIds`
   * (with or without angle brackets). Used to route replies that reach a shared sender address.
   */
  findSentMessageOwner(rfcMessageIds: string[]): string | null {
    const ids = [
      ...new Set(
        rfcMessageIds.flatMap((id) => {
          const bare = id.trim().replace(/^<+|>+$/g, '');
          return bare ? [`<${bare}>`, bare] : [];
        }),
      ),
    ].slice(0, 100);
    if (ids.length === 0) return null;
    const row = this.db
      .prepare(
        `SELECT owner_id FROM messages WHERE folder = 'SENT' AND rfc_message_id IN (${ids.map(() => '?').join(', ')})
         ORDER BY sent_at DESC LIMIT 1`,
      )
      .get(...ids) as Row | undefined;
    return row ? toText(row.owner_id) : null;
  }

  /**
   * Messages of a thread, oldest first. Without options this returns every
   * message, as it always has. Passing `limit` and/or `cursor` opts into the
   * paged read (`listMessagesByThreadPage`, default 200 newest).
   */
  listMessagesByThread(threadId: string, options?: SqliteMessagePageOptions): SqliteMessageRecord[] {
    if (options && (options.limit !== undefined || options.cursor)) {
      return this.listMessagesByThreadPage(threadId, options).messages;
    }
    return this.listAllMessagesByThread(threadId);
  }

  /**
   * Keyset page of a thread's messages ordered by (sent_at, id). The first page
   * holds the newest messages; `nextCursor` walks toward older ones. Messages
   * that arrive while paging are newer than every cursor, so they never shift
   * or repeat rows on later pages.
   */
  listMessagesByThreadPage(threadId: string, options: SqliteMessagePageOptions = {}): SqliteMessagePage {
    const limit = clamp(options.limit, 1, MAX_THREAD_MESSAGE_LIMIT, DEFAULT_THREAD_MESSAGE_LIMIT);
    const where = ['thread_id = ?', 'removed_at IS NULL'];
    const params: SqlParam[] = [threadId];
    if (options.cursor) {
      const before = decodeMessageCursor(options.cursor);
      where.push('(sent_at, id) < (?, ?)');
      params.push(before.sentAt, before.id);
    }
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY sent_at DESC, id DESC LIMIT ?`)
      .all(...params, limit + 1) as Row[];
    const hasMore = rows.length > limit;
    const pageRows = (hasMore ? rows.slice(0, limit) : rows).reverse();
    const oldest = pageRows[0];
    const nextCursor = hasMore && oldest ? encodeCursor('m', [toText(oldest.sent_at), toText(oldest.id)]) : null;
    return { messages: pageRows.map(rowToMessage), nextCursor };
  }

  /** True when the thread has tombstoned copies and no live copy left (hidden from thread lists). */
  hasOnlyRemovedMessages(threadId: string): boolean {
    const row = this.db
      .prepare(`SELECT ${REMOVED_ONLY_THREAD_SQL} AS hidden FROM threads WHERE thread_id = ?`)
      .get(threadId) as Row | undefined;
    return toNumber(row?.hidden) === 1;
  }

  /** Every message of a thread, oldest first, uncapped (boot hydration and full thread restore). */
  listAllMessagesByThread(threadId: string): SqliteMessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE thread_id = ? AND removed_at IS NULL ORDER BY sent_at ASC, id ASC')
      .all(threadId) as Row[];
    return rows.map(rowToMessage);
  }

  /**
   * Full-text search over `subject`, `body_text`, and `from_address`. Uses the
   * FTS5 index when available and transparently falls back to `LIKE`.
   */
  searchMessages(ownerId: string, query: string, limit = 50): SqliteMessageRecord[] {
    const trimmed = query.trim();
    const max = clamp(limit, 1, 1_000, 50);

    if (!trimmed) {
      const rows = this.db
        .prepare('SELECT * FROM messages WHERE owner_id = ? AND removed_at IS NULL ORDER BY sent_at DESC LIMIT ?')
        .all(ownerId, max) as Row[];
      return rows.map(rowToMessage);
    }

    if (this.fts5Available) {
      const ftsQuery = toFtsQuery(trimmed);
      if (ftsQuery) {
        try {
          const rows = this.db
            .prepare(
              `SELECT m.* FROM messages m
               JOIN messages_fts f ON f.rowid = m.rowid
               WHERE messages_fts MATCH ? AND m.owner_id = ? AND m.removed_at IS NULL
               ORDER BY m.sent_at DESC LIMIT ?`,
            )
            .all(ftsQuery, ownerId, max) as Row[];
          return rows.map(rowToMessage);
        } catch {
          // Malformed FTS expression or damaged index: use the LIKE fallback.
        }
      }
    }

    const like = likePattern(trimmed);
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE owner_id = ?
           AND removed_at IS NULL
           AND (subject LIKE ? ESCAPE '\\' OR body_text LIKE ? ESCAPE '\\' OR from_address LIKE ? ESCAPE '\\')
         ORDER BY sent_at DESC LIMIT ?`,
      )
      .all(ownerId, like, like, like, max) as Row[];
    return rows.map(rowToMessage);
  }

  deleteMessage(id: string): boolean {
    const result = this.db.prepare('DELETE FROM messages WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // drafts
  // -------------------------------------------------------------------------

  upsertDraft(draft: SqliteDraftRecord): void {
    const createdAt = draft.createdAt || nowIso();
    const updatedAt = draft.updatedAt || createdAt;
    this.db
      .prepare(
        `INSERT INTO drafts (draft_id, owner_id, account_id, from_address, to_addresses_json, cc_addresses_json,
           bcc_addresses_json, subject, body_text, body_html, in_reply_to, references_json, thread_id, created_at, updated_at,
           attachments_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(draft_id) DO UPDATE SET
           attachments_json = COALESCE(excluded.attachments_json, drafts.attachments_json),
           owner_id = excluded.owner_id,
           account_id = excluded.account_id,
           from_address = excluded.from_address,
           to_addresses_json = excluded.to_addresses_json,
           cc_addresses_json = excluded.cc_addresses_json,
           bcc_addresses_json = excluded.bcc_addresses_json,
           subject = excluded.subject,
           body_text = excluded.body_text,
           body_html = excluded.body_html,
           in_reply_to = excluded.in_reply_to,
           references_json = excluded.references_json,
           thread_id = excluded.thread_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        draft.draftId,
        draft.ownerId,
        draft.accountId,
        draft.from,
        jsonText(draft.to, '[]'),
        jsonText(draft.cc, '[]'),
        jsonText(draft.bcc, '[]'),
        draft.subject,
        draft.body,
        draft.htmlBody ?? null,
        draft.inReplyTo ?? null,
        jsonText(draft.references, '[]'),
        draft.threadId ?? null,
        createdAt,
        updatedAt,
        draft.attachments === undefined ? null : jsonText(draft.attachments, '[]'),
      );
  }

  getDraft(draftId: string): SqliteDraftRecord | null {
    const row = this.db.prepare('SELECT * FROM drafts WHERE draft_id = ?').get(draftId) as Row | undefined;
    return row ? rowToDraft(row) : null;
  }

  listDrafts(ownerId: string): SqliteDraftRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM drafts WHERE owner_id = ? ORDER BY updated_at DESC')
      .all(ownerId) as Row[];
    return rows.map(rowToDraft);
  }

  /** Every persisted draft across all owners (boot hydration; not capped). */
  listAllDrafts(): SqliteDraftRecord[] {
    const rows = this.db.prepare('SELECT * FROM drafts ORDER BY updated_at ASC').all() as Row[];
    return rows.map(rowToDraft);
  }

  deleteDraft(draftId: string): boolean {
    const result = this.db.prepare('DELETE FROM drafts WHERE draft_id = ?').run(draftId);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // scheduled sends
  // -------------------------------------------------------------------------

  upsertScheduledSend(job: SqliteScheduledSendRecord): void {
    const createdAt = job.createdAt || nowIso();
    this.db
      .prepare(
        `INSERT INTO scheduled_sends (job_id, owner_id, account_id, from_address, to_addresses_json, cc_addresses_json,
           bcc_addresses_json, subject, body_text, body_html, in_reply_to, references_json, draft_id,
           approval_grant_id, scheduled_at, status, created_at, executed_at, message_id, error, attachments_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
           attachments_json = COALESCE(excluded.attachments_json, scheduled_sends.attachments_json),
           owner_id = excluded.owner_id,
           account_id = excluded.account_id,
           from_address = excluded.from_address,
           to_addresses_json = excluded.to_addresses_json,
           cc_addresses_json = excluded.cc_addresses_json,
           bcc_addresses_json = excluded.bcc_addresses_json,
           subject = excluded.subject,
           body_text = excluded.body_text,
           body_html = excluded.body_html,
           in_reply_to = excluded.in_reply_to,
           references_json = excluded.references_json,
           draft_id = excluded.draft_id,
           approval_grant_id = excluded.approval_grant_id,
           scheduled_at = excluded.scheduled_at,
           status = excluded.status,
           executed_at = excluded.executed_at,
           message_id = excluded.message_id,
           error = excluded.error`,
      )
      .run(
        job.jobId,
        job.ownerId,
        job.accountId,
        job.from,
        jsonText(job.to, '[]'),
        jsonText(job.cc, '[]'),
        jsonText(job.bcc, '[]'),
        job.subject,
        job.body,
        job.htmlBody ?? null,
        job.inReplyTo ?? null,
        jsonText(job.references, '[]'),
        job.draftId ?? null,
        job.approvalGrantId ?? null,
        job.scheduledAt,
        job.status,
        createdAt,
        job.executedAt ?? null,
        job.messageId ?? null,
        job.error ?? null,
        job.attachments === undefined ? null : jsonText(job.attachments, '[]'),
      );
  }

  /** Every persisted scheduled-send job across all owners (boot hydration; not capped). */
  listAllScheduledSends(): SqliteScheduledSendRecord[] {
    const rows = this.db.prepare('SELECT * FROM scheduled_sends ORDER BY scheduled_at ASC').all() as Row[];
    return rows.map(rowToScheduledSend);
  }

  getScheduledSend(jobId: string): SqliteScheduledSendRecord | null {
    const row = this.db.prepare('SELECT * FROM scheduled_sends WHERE job_id = ?').get(jobId) as Row | undefined;
    return row ? rowToScheduledSend(row) : null;
  }

  listScheduledSends(filters: { ownerId?: string; status?: SqliteScheduledSendStatus; limit?: number } = {}): SqliteScheduledSendRecord[] {
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (filters.ownerId) {
      where.push('owner_id = ?');
      params.push(filters.ownerId);
    }
    if (filters.status) {
      where.push('status = ?');
      params.push(filters.status);
    }
    const limit = clamp(filters.limit, 1, 1_000, 100);
    const sql = `SELECT * FROM scheduled_sends ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY scheduled_at ASC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, limit) as Row[];
    return rows.map(rowToScheduledSend);
  }

  updateScheduledSendStatus(
    jobId: string,
    status: SqliteScheduledSendStatus,
    patch: { executedAt?: string | null; messageId?: string | null; error?: string | null } = {},
  ): SqliteScheduledSendRecord | null {
    const existing = this.getScheduledSend(jobId);
    if (!existing) return null;
    const updated: SqliteScheduledSendRecord = {
      ...existing,
      status,
      executedAt: patch.executedAt !== undefined ? patch.executedAt : existing.executedAt,
      messageId: patch.messageId !== undefined ? patch.messageId : existing.messageId,
      error: patch.error !== undefined ? patch.error : existing.error,
    };
    this.upsertScheduledSend(updated);
    return updated;
  }

  deleteScheduledSend(jobId: string): boolean {
    const result = this.db.prepare('DELETE FROM scheduled_sends WHERE job_id = ?').run(jobId);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // learned sender overrides
  // -------------------------------------------------------------------------

  upsertSenderCategoryOverride(override: SqliteSenderCategoryOverrideRecord): void {
    this.db
      .prepare(
        `INSERT INTO sender_category_overrides (owner_id, sender_email, category, source, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, sender_email) DO UPDATE SET
           category = excluded.category,
           source = excluded.source,
           updated_at = excluded.updated_at`,
      )
      .run(
        override.ownerId,
        normalizeEmail(override.senderEmail),
        override.category,
        override.source,
        override.updatedAt || nowIso(),
      );
  }

  getSenderCategoryOverride(ownerId: string, senderEmail: string): SqliteSenderCategoryOverrideRecord | null {
    const row = this.db
      .prepare('SELECT * FROM sender_category_overrides WHERE owner_id = ? AND sender_email = ?')
      .get(ownerId, normalizeEmail(senderEmail)) as Row | undefined;
    return row ? rowToSenderOverride(row) : null;
  }

  listSenderCategoryOverrides(ownerId: string): SqliteSenderCategoryOverrideRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sender_category_overrides WHERE owner_id = ? ORDER BY updated_at DESC')
      .all(ownerId) as Row[];
    return rows.map(rowToSenderOverride);
  }

  deleteSenderCategoryOverride(ownerId: string, senderEmail: string): boolean {
    const result = this.db
      .prepare('DELETE FROM sender_category_overrides WHERE owner_id = ? AND sender_email = ?')
      .run(ownerId, normalizeEmail(senderEmail));
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // API keys
  // -------------------------------------------------------------------------

  insertApiKey(key: SqliteApiKeyRecord): void {
    this.db
      .prepare(
        `INSERT INTO api_keys (key_id, owner_id, name, key_prefix, key_hash, scopes_json, created_at,
           expires_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key_id) DO UPDATE SET
           name = excluded.name,
           scopes_json = excluded.scopes_json,
           expires_at = excluded.expires_at,
           last_used_at = excluded.last_used_at,
           revoked_at = excluded.revoked_at`,
      )
      .run(
        key.keyId,
        key.ownerId,
        key.name,
        key.keyPrefix,
        key.keyHash,
        jsonText(key.scopes, '[]'),
        key.createdAt || nowIso(),
        key.expiresAt ?? null,
        key.lastUsedAt ?? null,
        key.revokedAt ?? null,
      );
  }

  getApiKey(keyId: string): SqliteApiKeyRecord | null {
    const row = this.db.prepare('SELECT * FROM api_keys WHERE key_id = ?').get(keyId) as Row | undefined;
    return row ? rowToApiKey(row) : null;
  }

  findApiKeyByHash(keyHash: string): SqliteApiKeyRecord | null {
    const row = this.db.prepare('SELECT * FROM api_keys WHERE key_hash = ?').get(keyHash) as Row | undefined;
    return row ? rowToApiKey(row) : null;
  }

  listApiKeys(ownerId: string): SqliteApiKeyRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM api_keys WHERE owner_id = ? ORDER BY created_at DESC')
      .all(ownerId) as Row[];
    return rows.map(rowToApiKey);
  }

  /** Revokes a key. When `ownerId` is given, only that owner's key can match. */
  revokeApiKey(keyId: string, revokedAt = nowIso(), ownerId?: string): boolean {
    const result =
      ownerId === undefined
        ? this.db.prepare('UPDATE api_keys SET revoked_at = ? WHERE key_id = ?').run(revokedAt, keyId)
        : this.db
            .prepare('UPDATE api_keys SET revoked_at = ? WHERE key_id = ? AND owner_id = ?')
            .run(revokedAt, keyId, ownerId);
    return Number(result.changes) > 0;
  }

  deleteApiKey(keyId: string): boolean {
    const result = this.db.prepare('DELETE FROM api_keys WHERE key_id = ?').run(keyId);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // domains
  // -------------------------------------------------------------------------

  upsertDomain(domain: SqliteDomainRecord): void {
    const createdAt = domain.createdAt || nowIso();
    const updatedAt = domain.updatedAt || createdAt;
    this.db
      .prepare(
        `INSERT INTO domains (domain_id, owner_id, domain, dkim_selector, dns_status, dns_score, dns_grade,
           dns_report_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(domain_id) DO UPDATE SET
           owner_id = excluded.owner_id,
           domain = excluded.domain,
           dkim_selector = excluded.dkim_selector,
           dns_status = excluded.dns_status,
           dns_score = excluded.dns_score,
           dns_grade = excluded.dns_grade,
           dns_report_json = excluded.dns_report_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        domain.domainId,
        domain.ownerId,
        domain.domain.trim().toLowerCase(),
        domain.dkimSelector,
        domain.dnsStatus,
        domain.dnsScore,
        domain.dnsGrade,
        jsonText(domain.dnsReport, '{}'),
        createdAt,
        updatedAt,
      );
  }

  getDomain(domainId: string): SqliteDomainRecord | null {
    const row = this.db.prepare('SELECT * FROM domains WHERE domain_id = ?').get(domainId) as Row | undefined;
    return row ? rowToDomain(row) : null;
  }

  getDomainByName(ownerId: string, domain: string): SqliteDomainRecord | null {
    const row = this.db
      .prepare('SELECT * FROM domains WHERE owner_id = ? AND domain = ?')
      .get(ownerId, domain.trim().toLowerCase()) as Row | undefined;
    return row ? rowToDomain(row) : null;
  }

  listDomains(ownerId: string): SqliteDomainRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM domains WHERE owner_id = ? ORDER BY domain ASC')
      .all(ownerId) as Row[];
    return rows.map(rowToDomain);
  }

  deleteDomain(domainId: string): boolean {
    const result = this.db.prepare('DELETE FROM domains WHERE domain_id = ?').run(domainId);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // webhooks + deliveries
  // -------------------------------------------------------------------------

  upsertWebhook(webhook: SqliteWebhookRecord): void {
    const createdAt = webhook.createdAt || nowIso();
    const updatedAt = webhook.updatedAt || createdAt;
    this.db
      .prepare(
        `INSERT INTO webhooks (webhook_id, owner_id, account_id, url, secret, events_json, enabled,
           failure_count, created_at, updated_at, last_triggered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(webhook_id) DO UPDATE SET
           owner_id = excluded.owner_id,
           account_id = excluded.account_id,
           url = excluded.url,
           secret = excluded.secret,
           events_json = excluded.events_json,
           enabled = excluded.enabled,
           failure_count = excluded.failure_count,
           updated_at = excluded.updated_at,
           last_triggered_at = excluded.last_triggered_at`,
      )
      .run(
        webhook.webhookId,
        webhook.ownerId,
        webhook.accountId ?? null,
        webhook.url,
        webhook.secret,
        jsonText(webhook.events, '[]'),
        webhook.enabled ? 1 : 0,
        webhook.failureCount,
        createdAt,
        updatedAt,
        webhook.lastTriggeredAt ?? null,
      );
  }

  getWebhook(webhookId: string): SqliteWebhookRecord | null {
    const row = this.db.prepare('SELECT * FROM webhooks WHERE webhook_id = ?').get(webhookId) as Row | undefined;
    return row ? rowToWebhook(row) : null;
  }

  listWebhooks(ownerId: string): SqliteWebhookRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM webhooks WHERE owner_id = ? ORDER BY created_at ASC')
      .all(ownerId) as Row[];
    return rows.map(rowToWebhook);
  }

  deleteWebhook(webhookId: string): boolean {
    const result = this.db.prepare('DELETE FROM webhooks WHERE webhook_id = ?').run(webhookId);
    return Number(result.changes) > 0;
  }

  insertWebhookDelivery(delivery: SqliteWebhookDeliveryRecord): void {
    this.db
      .prepare(
        `INSERT INTO webhook_deliveries (delivery_id, webhook_id, event, status, attempt, request_body,
           response_status, response_body, error, created_at, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(delivery_id) DO UPDATE SET
           status = excluded.status,
           attempt = excluded.attempt,
           response_status = excluded.response_status,
           response_body = excluded.response_body,
           error = excluded.error,
           delivered_at = excluded.delivered_at`,
      )
      .run(
        delivery.deliveryId,
        delivery.webhookId,
        delivery.event,
        delivery.status,
        delivery.attempt,
        delivery.requestBody,
        delivery.responseStatus ?? null,
        delivery.responseBody ?? null,
        delivery.error ?? null,
        delivery.createdAt || nowIso(),
        delivery.deliveredAt ?? null,
      );
  }

  listWebhookDeliveries(webhookId: string, limit = 100): SqliteWebhookDeliveryRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(webhookId, clamp(limit, 1, 1_000, 100)) as Row[];
    return rows.map(rowToWebhookDelivery);
  }

  // -------------------------------------------------------------------------
  // suppressions
  // -------------------------------------------------------------------------

  addSuppression(input: SqliteSuppressionInput): SqliteSuppressionRecord {
    const email = normalizeEmail(input.email);
    const record: SqliteSuppressionRecord = {
      ownerId: input.ownerId,
      email,
      reason: input.reason?.trim() || 'manual-suppression',
      source: input.source?.trim() || 'manual',
      createdAt: input.createdAt || nowIso(),
    };
    this.db
      .prepare(
        `INSERT INTO suppressions (owner_id, email, reason, source, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, email) DO UPDATE SET
           reason = excluded.reason,
           source = excluded.source,
           created_at = excluded.created_at`,
      )
      .run(record.ownerId, record.email, record.reason, record.source, record.createdAt);
    return record;
  }

  getSuppression(ownerId: string, email: string): SqliteSuppressionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM suppressions WHERE owner_id = ? AND email = ?')
      .get(ownerId, normalizeEmail(email)) as Row | undefined;
    return row ? rowToSuppression(row) : null;
  }

  isSuppressed(ownerId: string, email: string): boolean {
    return this.getSuppression(ownerId, email) !== null;
  }

  listSuppressions(ownerId: string): SqliteSuppressionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM suppressions WHERE owner_id = ? ORDER BY created_at DESC')
      .all(ownerId) as Row[];
    return rows.map(rowToSuppression);
  }

  removeSuppression(ownerId: string, email: string): boolean {
    const result = this.db
      .prepare('DELETE FROM suppressions WHERE owner_id = ? AND email = ?')
      .run(ownerId, normalizeEmail(email));
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // email logs
  // -------------------------------------------------------------------------

  insertEmailLog(log: SqliteEmailLogRecord): void {
    this.db
      .prepare(
        `INSERT INTO email_logs (log_id, owner_id, account_id, direction, message_id, from_address,
           to_addresses_json, subject, status, provider, error, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(log_id) DO UPDATE SET
           status = excluded.status,
           error = excluded.error,
           metadata_json = excluded.metadata_json`,
      )
      .run(
        log.logId,
        log.ownerId,
        log.accountId ?? null,
        log.direction,
        log.messageId ?? null,
        log.from,
        jsonText(log.to, '[]'),
        log.subject,
        log.status,
        log.provider ?? null,
        log.error ?? null,
        jsonText(log.metadata, '{}'),
        log.createdAt || nowIso(),
      );
  }

  listEmailLogs(filters: { ownerId: string; accountId?: string; direction?: string; limit?: number }): SqliteEmailLogRecord[] {
    const where: string[] = ['owner_id = ?'];
    const params: SqlParam[] = [filters.ownerId];
    if (filters.accountId) {
      where.push('account_id = ?');
      params.push(filters.accountId);
    }
    if (filters.direction) {
      where.push('direction = ?');
      params.push(filters.direction);
    }
    const limit = clamp(filters.limit, 1, 5_000, 200);
    const rows = this.db
      .prepare(`SELECT * FROM email_logs WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as Row[];
    return rows.map(rowToEmailLog);
  }

  // -------------------------------------------------------------------------
  // unsubscribes
  // -------------------------------------------------------------------------

  addUnsubscribe(input: SqliteUnsubscribeInput): SqliteUnsubscribeRecord {
    const email = normalizeEmail(input.email);
    const record: SqliteUnsubscribeRecord = {
      ownerId: input.ownerId,
      email,
      reason: input.reason?.trim() || 'unsubscribed',
      source: input.source?.trim() || 'manual',
      createdAt: input.createdAt || nowIso(),
    };
    this.db
      .prepare(
        `INSERT INTO unsubscribes (owner_id, email, reason, source, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, email) DO UPDATE SET
           reason = excluded.reason,
           source = excluded.source,
           created_at = excluded.created_at`,
      )
      .run(record.ownerId, record.email, record.reason, record.source, record.createdAt);
    return record;
  }

  isUnsubscribed(ownerId: string, email: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS present FROM unsubscribes WHERE owner_id = ? AND email = ?')
      .get(ownerId, normalizeEmail(email)) as Row | undefined;
    return Boolean(row);
  }

  listUnsubscribes(ownerId: string): SqliteUnsubscribeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM unsubscribes WHERE owner_id = ? ORDER BY created_at DESC')
      .all(ownerId) as Row[];
    return rows.map(rowToUnsubscribe);
  }

  removeUnsubscribe(ownerId: string, email: string): boolean {
    const result = this.db
      .prepare('DELETE FROM unsubscribes WHERE owner_id = ? AND email = ?')
      .run(ownerId, normalizeEmail(email));
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // users & auth verifications
  // -------------------------------------------------------------------------

  createUser(user: SqliteUserInput): SqliteUserRecord {
    const id = user.id?.trim() || `usr_${randomUUID()}`;
    const email = normalizeEmail(user.email);
    const handle = user.handle.trim().replace(/^@/, '').toLowerCase();
    const passwordHash = user.passwordHash || user.password_hash;
    if (!passwordHash) {
      throw new SqliteStoreError('INVALID_PASSWORD', 'Password hash is required');
    }
    const displayName = user.displayName?.trim() || user.display_name?.trim() || handle;
    const avatarUrl = user.avatarUrl !== undefined ? user.avatarUrl : (user.avatar_url ?? null);
    const createdAt = user.createdAt || nowIso();
    const updatedAt = user.updatedAt || createdAt;

    try {
      this.db
        .prepare(
          `INSERT INTO users (id, email, handle, password_hash, display_name, avatar_url, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, email, handle, passwordHash, displayName, avatarUrl, createdAt, updatedAt);
    } catch (err: unknown) {
      if (err instanceof Error && err.message.includes('UNIQUE constraint failed')) {
        throw new SqliteStoreError('USER_EXISTS', err.message);
      }
      throw err;
    }

    const created: SqliteUserRecord = {
      id,
      email,
      handle,
      passwordHash,
      displayName,
      avatarUrl,
      createdAt,
      updatedAt,
    };
    Object.defineProperty(created, 'password_hash', {
      enumerable: false,
      configurable: true,
      get: () => created.passwordHash,
    });
    Object.defineProperty(created, 'display_name', {
      enumerable: false,
      configurable: true,
      get: () => created.displayName,
    });
    Object.defineProperty(created, 'avatar_url', {
      enumerable: false,
      configurable: true,
      get: () => created.avatarUrl,
    });
    return created;
  }

  getUserById(id: string): SqliteUserRecord | null {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id.trim()) as Row | undefined;
    return row ? rowToUser(row) : null;
  }

  /** Replaces a user's stored display name. Returns false when the user does not exist. */
  updateUserDisplayName(id: string, displayName: string): boolean {
    const name = displayName.trim();
    if (!name) {
      throw new SqliteStoreError('INVALID_DISPLAY_NAME', 'Display name is required');
    }
    const result = this.db
      .prepare('UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?')
      .run(name, new Date().toISOString(), id.trim());
    return Number(result.changes) > 0;
  }

  /** Replaces a user's stored password hash. Returns false when the user does not exist. */
  updateUserPassword(id: string, passwordHash: string): boolean {
    if (!passwordHash) {
      throw new SqliteStoreError('INVALID_PASSWORD', 'Password hash is required');
    }
    const result = this.db
      .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .run(passwordHash, new Date().toISOString(), id.trim());
    return Number(result.changes) > 0;
  }

  getUserByEmail(email: string): SqliteUserRecord | null {
    let norm: string;
    try {
      norm = normalizeEmail(email);
    } catch {
      norm = email.trim().toLowerCase();
    }
    const row = this.db.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(norm) as Row | undefined;
    return row ? rowToUser(row) : null;
  }

  getUserByHandle(handle: string): SqliteUserRecord | null {
    const norm = handle.trim().replace(/^@/, '').toLowerCase();
    const row = this.db.prepare('SELECT * FROM users WHERE LOWER(handle) = ?').get(norm) as Row | undefined;
    return row ? rowToUser(row) : null;
  }

  isHandleAvailable(handle: string): boolean {
    const norm = handle.trim().replace(/^@/, '').toLowerCase();
    if (!norm) return false;
    const RESERVED = new Set([
      'admin',
      'administrator',
      'support',
      'root',
      'quant',
      'quantmail',
      'system',
      'postmaster',
      'abuse',
      'security',
      'founder',
      'help',
      'api',
      'mail',
      'noreply',
      'no-reply',
    ]);
    if (RESERVED.has(norm)) {
      return false;
    }
    const row = this.db.prepare('SELECT 1 AS present FROM users WHERE LOWER(handle) = ?').get(norm) as Row | undefined;
    return !row;
  }

  createVerification(email: string, code: string, expiresAt: string | Date): string {
    const id = `ver_${randomUUID()}`;
    const exp = expiresAt instanceof Date ? expiresAt.toISOString() : expiresAt;
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO auth_verifications (id, email, code, verification_token, expires_at, used, created_at)
         VALUES (?, ?, ?, NULL, ?, 0, ?)`,
      )
      .run(id, normalizeEmail(email), code.trim(), exp, createdAt);
    return id;
  }

  verifyCode(email: string, code: string): string | null {
    let norm: string;
    try {
      norm = normalizeEmail(email);
    } catch {
      return null;
    }
    const trimmedCode = code.trim();
    const rows = this.db
      .prepare(
        `SELECT * FROM auth_verifications
         WHERE LOWER(email) = ? AND code = ? AND used = 0
         ORDER BY created_at DESC`,
      )
      .all(norm, trimmedCode) as Row[];

    for (const row of rows) {
      const expiresAt = toText(row.expires_at);
      if (Date.parse(expiresAt) > Date.now()) {
        const verificationToken = randomUUID();
        this.db
          .prepare('UPDATE auth_verifications SET verification_token = ? WHERE id = ?')
          .run(verificationToken, toText(row.id));
        return verificationToken;
      }
    }
    return null;
  }

  consumeVerificationToken(token: string): string | null {
    const trimmed = token.trim();
    if (!trimmed) return null;
    const row = this.db
      .prepare('SELECT * FROM auth_verifications WHERE verification_token = ? AND used = 0')
      .get(trimmed) as Row | undefined;

    if (!row) {
      return null;
    }

    const expiresAt = toText(row.expires_at);
    if (Date.parse(expiresAt) <= Date.now()) {
      return null;
    }

    this.db.prepare('UPDATE auth_verifications SET used = 1 WHERE id = ?').run(toText(row.id));
    return toText(row.email);
  }

  // -------------------------------------------------------------------------
  // async CRUD helpers
  // -------------------------------------------------------------------------

  async upsertAccountAsync(account: SqliteAccountRecord): Promise<void> {
    this.upsertAccount(account);
  }

  async getAccountAsync(accountId: string): Promise<SqliteAccountRecord | null> {
    return this.getAccount(accountId);
  }

  async listAccountsAsync(ownerId: string): Promise<SqliteAccountRecord[]> {
    return this.listAccounts(ownerId);
  }

  async deleteAccountAsync(accountId: string): Promise<boolean> {
    return this.deleteAccount(accountId);
  }

  async upsertThreadAsync(thread: SqliteThreadRecord): Promise<void> {
    this.upsertThread(thread);
  }

  async getThreadAsync(threadId: string): Promise<SqliteThreadRecord | null> {
    return this.getThread(threadId);
  }

  async listThreadsAsync(filters: SqliteThreadQueryFilters = {}): Promise<SqliteThreadRecord[]> {
    return this.listThreads(filters);
  }

  async listThreadsPageAsync(filters: SqliteThreadQueryFilters = {}): Promise<SqliteThreadPage> {
    return this.listThreadsPage(filters);
  }

  async updateThreadAsync(
    threadId: string,
    ownerId: string,
    patch: SqliteThreadPatch,
  ): Promise<SqliteThreadRecord | null> {
    return this.updateThread(threadId, ownerId, patch);
  }

  async deleteThreadAsync(threadId: string): Promise<boolean> {
    return this.deleteThread(threadId);
  }

  async upsertMessageAsync(message: SqliteMessageRecord): Promise<void> {
    this.upsertMessage(message);
  }

  async getMessageAsync(id: string): Promise<SqliteMessageRecord | null> {
    return this.getMessage(id);
  }

  async listMessagesByThreadAsync(
    threadId: string,
    options?: SqliteMessagePageOptions,
  ): Promise<SqliteMessageRecord[]> {
    return this.listMessagesByThread(threadId, options);
  }

  async listMessagesByThreadPageAsync(
    threadId: string,
    options: SqliteMessagePageOptions = {},
  ): Promise<SqliteMessagePage> {
    return this.listMessagesByThreadPage(threadId, options);
  }

  async listAllMessagesByThreadAsync(threadId: string): Promise<SqliteMessageRecord[]> {
    return this.listAllMessagesByThread(threadId);
  }

  async searchMessagesAsync(ownerId: string, query: string, limit = 50): Promise<SqliteMessageRecord[]> {
    return this.searchMessages(ownerId, query, limit);
  }

  async deleteMessageAsync(id: string): Promise<boolean> {
    return this.deleteMessage(id);
  }

  async upsertDraftAsync(draft: SqliteDraftRecord): Promise<void> {
    this.upsertDraft(draft);
  }

  async getDraftAsync(draftId: string): Promise<SqliteDraftRecord | null> {
    return this.getDraft(draftId);
  }

  async listDraftsAsync(ownerId: string): Promise<SqliteDraftRecord[]> {
    return this.listDrafts(ownerId);
  }

  async deleteDraftAsync(draftId: string): Promise<boolean> {
    return this.deleteDraft(draftId);
  }

  async upsertScheduledSendAsync(job: SqliteScheduledSendRecord): Promise<void> {
    this.upsertScheduledSend(job);
  }

  async getScheduledSendAsync(jobId: string): Promise<SqliteScheduledSendRecord | null> {
    return this.getScheduledSend(jobId);
  }

  async listScheduledSendsAsync(
    filters: { ownerId?: string; status?: SqliteScheduledSendStatus; limit?: number } = {},
  ): Promise<SqliteScheduledSendRecord[]> {
    return this.listScheduledSends(filters);
  }

  async updateScheduledSendStatusAsync(
    jobId: string,
    status: SqliteScheduledSendStatus,
    patch: { executedAt?: string | null; messageId?: string | null; error?: string | null } = {},
  ): Promise<SqliteScheduledSendRecord | null> {
    return this.updateScheduledSendStatus(jobId, status, patch);
  }

  async deleteScheduledSendAsync(jobId: string): Promise<boolean> {
    return this.deleteScheduledSend(jobId);
  }

  async upsertSenderCategoryOverrideAsync(override: SqliteSenderCategoryOverrideRecord): Promise<void> {
    this.upsertSenderCategoryOverride(override);
  }

  async getSenderCategoryOverrideAsync(
    ownerId: string,
    senderEmail: string,
  ): Promise<SqliteSenderCategoryOverrideRecord | null> {
    return this.getSenderCategoryOverride(ownerId, senderEmail);
  }

  async listSenderCategoryOverridesAsync(ownerId: string): Promise<SqliteSenderCategoryOverrideRecord[]> {
    return this.listSenderCategoryOverrides(ownerId);
  }

  async deleteSenderCategoryOverrideAsync(ownerId: string, senderEmail: string): Promise<boolean> {
    return this.deleteSenderCategoryOverride(ownerId, senderEmail);
  }

  async insertApiKeyAsync(key: SqliteApiKeyRecord): Promise<void> {
    this.insertApiKey(key);
  }

  async getApiKeyAsync(keyId: string): Promise<SqliteApiKeyRecord | null> {
    return this.getApiKey(keyId);
  }

  async findApiKeyByHashAsync(keyHash: string): Promise<SqliteApiKeyRecord | null> {
    return this.findApiKeyByHash(keyHash);
  }

  async listApiKeysAsync(ownerId: string): Promise<SqliteApiKeyRecord[]> {
    return this.listApiKeys(ownerId);
  }

  async revokeApiKeyAsync(keyId: string, revokedAt = nowIso()): Promise<boolean> {
    return this.revokeApiKey(keyId, revokedAt);
  }

  async deleteApiKeyAsync(keyId: string): Promise<boolean> {
    return this.deleteApiKey(keyId);
  }

  async upsertDomainAsync(domain: SqliteDomainRecord): Promise<void> {
    this.upsertDomain(domain);
  }

  async getDomainAsync(domainId: string): Promise<SqliteDomainRecord | null> {
    return this.getDomain(domainId);
  }

  async getDomainByNameAsync(ownerId: string, domain: string): Promise<SqliteDomainRecord | null> {
    return this.getDomainByName(ownerId, domain);
  }

  async listDomainsAsync(ownerId: string): Promise<SqliteDomainRecord[]> {
    return this.listDomains(ownerId);
  }

  async deleteDomainAsync(domainId: string): Promise<boolean> {
    return this.deleteDomain(domainId);
  }

  async upsertWebhookAsync(webhook: SqliteWebhookRecord): Promise<void> {
    this.upsertWebhook(webhook);
  }

  async getWebhookAsync(webhookId: string): Promise<SqliteWebhookRecord | null> {
    return this.getWebhook(webhookId);
  }

  async listWebhooksAsync(ownerId: string): Promise<SqliteWebhookRecord[]> {
    return this.listWebhooks(ownerId);
  }

  async deleteWebhookAsync(webhookId: string): Promise<boolean> {
    return this.deleteWebhook(webhookId);
  }

  async insertWebhookDeliveryAsync(delivery: SqliteWebhookDeliveryRecord): Promise<void> {
    this.insertWebhookDelivery(delivery);
  }

  async listWebhookDeliveriesAsync(webhookId: string, limit = 100): Promise<SqliteWebhookDeliveryRecord[]> {
    return this.listWebhookDeliveries(webhookId, limit);
  }

  async addSuppressionAsync(input: SqliteSuppressionInput): Promise<SqliteSuppressionRecord> {
    return this.addSuppression(input);
  }

  async getSuppressionAsync(ownerId: string, email: string): Promise<SqliteSuppressionRecord | null> {
    return this.getSuppression(ownerId, email);
  }

  async isSuppressedAsync(ownerId: string, email: string): Promise<boolean> {
    return this.isSuppressed(ownerId, email);
  }

  async listSuppressionsAsync(ownerId: string): Promise<SqliteSuppressionRecord[]> {
    return this.listSuppressions(ownerId);
  }

  async removeSuppressionAsync(ownerId: string, email: string): Promise<boolean> {
    return this.removeSuppression(ownerId, email);
  }

  async insertEmailLogAsync(log: SqliteEmailLogRecord): Promise<void> {
    this.insertEmailLog(log);
  }

  async listEmailLogsAsync(filters: {
    ownerId: string;
    accountId?: string;
    direction?: string;
    limit?: number;
  }): Promise<SqliteEmailLogRecord[]> {
    return this.listEmailLogs(filters);
  }

  async addUnsubscribeAsync(input: SqliteUnsubscribeInput): Promise<SqliteUnsubscribeRecord> {
    return this.addUnsubscribe(input);
  }

  async isUnsubscribedAsync(ownerId: string, email: string): Promise<boolean> {
    return this.isUnsubscribed(ownerId, email);
  }

  async listUnsubscribesAsync(ownerId: string): Promise<SqliteUnsubscribeRecord[]> {
    return this.listUnsubscribes(ownerId);
  }

  async removeUnsubscribeAsync(ownerId: string, email: string): Promise<boolean> {
    return this.removeUnsubscribe(ownerId, email);
  }

  async createUserAsync(user: SqliteUserInput): Promise<SqliteUserRecord> {
    return this.createUser(user);
  }

  async getUserByIdAsync(id: string): Promise<SqliteUserRecord | null> {
    return this.getUserById(id);
  }

  async getUserByEmailAsync(email: string): Promise<SqliteUserRecord | null> {
    return this.getUserByEmail(email);
  }

  async getUserByHandleAsync(handle: string): Promise<SqliteUserRecord | null> {
    return this.getUserByHandle(handle);
  }

  async isHandleAvailableAsync(handle: string): Promise<boolean> {
    return this.isHandleAvailable(handle);
  }

  async createVerificationAsync(email: string, code: string, expiresAt: string | Date): Promise<string> {
    return this.createVerification(email, code, expiresAt);
  }

  async verifyCodeAsync(email: string, code: string): Promise<string | null> {
    return this.verifyCode(email, code);
  }

  async consumeVerificationTokenAsync(token: string): Promise<string | null> {
    return this.consumeVerificationToken(token);
  }
}

function definedPatch(patch: SqliteThreadPatch): Partial<SqliteThreadRecord> {
  const result: Partial<SqliteThreadRecord> = {};
  if (patch.folder !== undefined) result.folder = patch.folder;
  if (patch.previousFolder !== undefined) result.previousFolder = patch.previousFolder;
  if (patch.category !== undefined) result.category = patch.category;
  if (patch.focus !== undefined) result.focus = patch.focus;
  if (patch.unread !== undefined) result.unread = patch.unread;
  if (patch.flagged !== undefined) result.flagged = patch.flagged;
  if (patch.snoozedUntil !== undefined) result.snoozedUntil = patch.snoozedUntil;
  if (patch.highestPhishingRisk !== undefined) result.highestPhishingRisk = patch.highestPhishingRisk;
  if (patch.phishingVerdict !== undefined) result.phishingVerdict = patch.phishingVerdict;
  if (patch.snippet !== undefined) result.snippet = patch.snippet;
  if (patch.messageCount !== undefined) result.messageCount = patch.messageCount;
  if (patch.lastMessageAt !== undefined) result.lastMessageAt = patch.lastMessageAt;
  if (patch.updatedAt !== undefined) result.updatedAt = patch.updatedAt;
  return result;
}

// ---------------------------------------------------------------------------
// row mappers
// ---------------------------------------------------------------------------

function rowToAccount(row: Row): SqliteAccountRecord {
  return {
    accountId: toText(row.account_id),
    ownerId: toText(row.owner_id),
    provider: toText(row.provider),
    email: toText(row.email),
    displayName: toText(row.display_name),
    encryptedCredentials: parseJson<unknown>(row.encrypted_credentials_json, {}),
    aliases: parseJson<unknown>(row.aliases_json, []),
    status: toText(row.status),
    syncCursor: parseJson<unknown>(row.sync_cursor_json, {}),
    createdAt: toText(row.created_at),
    updatedAt: toText(row.updated_at),
  };
}

function rowToThread(row: Row): SqliteThreadRecord {
  return {
    threadId: toText(row.thread_id),
    ownerId: toText(row.owner_id),
    accountIds: parseJson<string[]>(row.account_ids_json, []),
    subject: toText(row.subject),
    snippet: toText(row.snippet),
    participants: parseJson<string[]>(row.participants_json, []),
    primarySender: toText(row.primary_sender),
    folder: toText(row.folder),
    previousFolder: toOptionalText(row.previous_folder),
    category: toText(row.category),
    focus: toText(row.focus),
    unread: toBoolean(row.unread),
    flagged: toBoolean(row.flagged),
    snoozedUntil: toOptionalText(row.snoozed_until),
    highestPhishingRisk: toNumber(row.highest_phishing_risk),
    phishingVerdict: toText(row.phishing_verdict),
    messageCount: toNumber(row.message_count),
    lastMessageAt: toText(row.last_message_at),
    createdAt: toText(row.created_at),
    updatedAt: toText(row.updated_at),
    labels: normalizeLabels(parseJson<unknown>(row.labels_json, [])),
    pinned: toBoolean(row.pinned),
    importance: toOptionalText(row.importance),
    ...(row.has_attachments !== undefined ? { hasAttachments: toBoolean(row.has_attachments) } : {}),
  };
}

function rowToMessage(row: Row): SqliteMessageRecord {
  return {
    id: toText(row.id),
    threadId: toText(row.thread_id),
    ownerId: toText(row.owner_id),
    accountId: toText(row.account_id),
    messageId: toText(row.rfc_message_id),
    inReplyTo: toOptionalText(row.in_reply_to),
    references: parseJson<string[]>(row.references_json, []),
    from: toText(row.from_address),
    fromName: toOptionalText(row.from_name),
    to: parseJson<string[]>(row.to_addresses_json, []),
    cc: parseJson<string[]>(row.cc_addresses_json, []),
    replyTo: parseJson<string[]>(row.reply_to_json, []),
    subject: toText(row.subject),
    body: toText(row.body_text),
    htmlBody: toOptionalText(row.body_html),
    attachments: parseJson<unknown>(row.attachments_json, []),
    phishingSignals: parseJson<unknown>(row.phishing_signals_json, []),
    phishing: parseJson<unknown>(row.phishing_json, undefined),
    classification: parseJson<unknown>(row.classification_json, undefined),
    providerMessageId: toOptionalText(row.provider_message_id),
    removedAt: toOptionalText(row.removed_at),
    folder: toText(row.folder),
    category: toText(row.category),
    focus: toText(row.focus),
    unread: toBoolean(row.unread),
    sentAt: toText(row.sent_at),
    createdAt: toText(row.created_at),
    updatedAt: toText(row.updated_at),
  };
}

function rowToDraft(row: Row): SqliteDraftRecord {
  return {
    draftId: toText(row.draft_id),
    ownerId: toText(row.owner_id),
    accountId: toText(row.account_id),
    from: toText(row.from_address),
    to: parseJson<string[]>(row.to_addresses_json, []),
    cc: parseJson<string[]>(row.cc_addresses_json, []),
    bcc: parseJson<string[]>(row.bcc_addresses_json, []),
    subject: toText(row.subject),
    body: toText(row.body_text),
    htmlBody: toOptionalText(row.body_html),
    inReplyTo: toOptionalText(row.in_reply_to),
    references: parseJson<string[]>(row.references_json, []),
    threadId: toOptionalText(row.thread_id),
    attachments: parseJson<unknown>(row.attachments_json, []),
    createdAt: toText(row.created_at),
    updatedAt: toText(row.updated_at),
  };
}

function rowToScheduledSend(row: Row): SqliteScheduledSendRecord {
  const status = toText(row.status);
  return {
    jobId: toText(row.job_id),
    ownerId: toText(row.owner_id),
    accountId: toText(row.account_id),
    from: toText(row.from_address),
    to: parseJson<string[]>(row.to_addresses_json, []),
    cc: parseJson<string[]>(row.cc_addresses_json, []),
    bcc: parseJson<string[]>(row.bcc_addresses_json, []),
    subject: toText(row.subject),
    body: toText(row.body_text),
    htmlBody: toOptionalText(row.body_html),
    inReplyTo: toOptionalText(row.in_reply_to),
    references: parseJson<string[]>(row.references_json, []),
    draftId: toOptionalText(row.draft_id),
    approvalGrantId: toOptionalText(row.approval_grant_id),
    attachments: parseJson<unknown>(row.attachments_json, []),
    scheduledAt: toText(row.scheduled_at),
    status: (['SCHEDULED', 'SENT', 'CANCELLED', 'FAILED'] as const).includes(
      status as SqliteScheduledSendStatus,
    )
      ? (status as SqliteScheduledSendStatus)
      : 'SCHEDULED',
    createdAt: toText(row.created_at),
    executedAt: toOptionalText(row.executed_at),
    messageId: toOptionalText(row.message_id),
    error: toOptionalText(row.error),
  };
}

function rowToSenderOverride(row: Row): SqliteSenderCategoryOverrideRecord {
  return {
    ownerId: toText(row.owner_id),
    senderEmail: toText(row.sender_email),
    category: toText(row.category),
    source: toText(row.source),
    updatedAt: toText(row.updated_at),
  };
}

function rowToApiKey(row: Row): SqliteApiKeyRecord {
  return {
    keyId: toText(row.key_id),
    ownerId: toText(row.owner_id),
    name: toText(row.name),
    keyPrefix: toText(row.key_prefix),
    keyHash: toText(row.key_hash),
    scopes: parseJson<string[]>(row.scopes_json, []),
    createdAt: toText(row.created_at),
    expiresAt: toOptionalText(row.expires_at),
    lastUsedAt: toOptionalText(row.last_used_at),
    revokedAt: toOptionalText(row.revoked_at),
  };
}

function rowToDomain(row: Row): SqliteDomainRecord {
  return {
    domainId: toText(row.domain_id),
    ownerId: toText(row.owner_id),
    domain: toText(row.domain),
    dkimSelector: toText(row.dkim_selector),
    dnsStatus: toText(row.dns_status),
    dnsScore: toNumber(row.dns_score),
    dnsGrade: toText(row.dns_grade),
    dnsReport: parseJson<unknown>(row.dns_report_json, {}),
    createdAt: toText(row.created_at),
    updatedAt: toText(row.updated_at),
  };
}

function rowToWebhook(row: Row): SqliteWebhookRecord {
  return {
    webhookId: toText(row.webhook_id),
    ownerId: toText(row.owner_id),
    accountId: toOptionalText(row.account_id),
    url: toText(row.url),
    secret: toText(row.secret),
    events: parseJson<string[]>(row.events_json, []),
    enabled: toBoolean(row.enabled),
    failureCount: toNumber(row.failure_count),
    createdAt: toText(row.created_at),
    updatedAt: toText(row.updated_at),
    lastTriggeredAt: toOptionalText(row.last_triggered_at),
  };
}

function rowToWebhookDelivery(row: Row): SqliteWebhookDeliveryRecord {
  return {
    deliveryId: toText(row.delivery_id),
    webhookId: toText(row.webhook_id),
    event: toText(row.event),
    status: toText(row.status),
    attempt: toNumber(row.attempt, 1),
    requestBody: toText(row.request_body),
    responseStatus: row.response_status === null || row.response_status === undefined ? null : toNumber(row.response_status),
    responseBody: toOptionalText(row.response_body),
    error: toOptionalText(row.error),
    createdAt: toText(row.created_at),
    deliveredAt: toOptionalText(row.delivered_at),
  };
}

function rowToSuppression(row: Row): SqliteSuppressionRecord {
  return {
    ownerId: toText(row.owner_id),
    email: toText(row.email),
    reason: toText(row.reason),
    source: toText(row.source),
    createdAt: toText(row.created_at),
  };
}

function rowToEmailLog(row: Row): SqliteEmailLogRecord {
  return {
    logId: toText(row.log_id),
    ownerId: toText(row.owner_id),
    accountId: toOptionalText(row.account_id),
    direction: toText(row.direction),
    messageId: toOptionalText(row.message_id),
    from: toText(row.from_address),
    to: parseJson<string[]>(row.to_addresses_json, []),
    subject: toText(row.subject),
    status: toText(row.status),
    provider: toOptionalText(row.provider),
    error: toOptionalText(row.error),
    metadata: parseJson<unknown>(row.metadata_json, {}),
    createdAt: toText(row.created_at),
  };
}

function rowToUnsubscribe(row: Row): SqliteUnsubscribeRecord {
  return {
    ownerId: toText(row.owner_id),
    email: toText(row.email),
    reason: toText(row.reason),
    source: toText(row.source),
    createdAt: toText(row.created_at),
  };
}

function rowToUser(row: Row): SqliteUserRecord {
  const record: SqliteUserRecord = {
    id: toText(row.id),
    email: toText(row.email),
    handle: toText(row.handle),
    passwordHash: toText(row.password_hash),
    displayName: toText(row.display_name),
    avatarUrl: toOptionalText(row.avatar_url),
    createdAt: toText(row.created_at),
    updatedAt: toText(row.updated_at),
  };
  Object.defineProperty(record, 'password_hash', {
    enumerable: false,
    configurable: true,
    get: () => record.passwordHash,
  });
  Object.defineProperty(record, 'display_name', {
    enumerable: false,
    configurable: true,
    get: () => record.displayName,
  });
  Object.defineProperty(record, 'avatar_url', {
    enumerable: false,
    configurable: true,
    get: () => record.avatarUrl,
  });
  return record;
}

function rowToAuthVerification(row: Row): SqliteAuthVerificationRecord {
  return {
    id: toText(row.id),
    email: toText(row.email),
    code: toText(row.code),
    verificationToken: toOptionalText(row.verification_token),
    expiresAt: toText(row.expires_at),
    used: toNumber(row.used),
    createdAt: toText(row.created_at),
  };
}

// `stringArray` is retained for callers constructing typed JSON columns.
export function coerceStringArray(value: unknown): string[] {
  return stringArray(value);
}
