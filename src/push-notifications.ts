/**
 * QuantMail Push Notifications
 *
 * Real push pipeline for new-mail alerts:
 *  - `PushTokenStore` persists device push tokens per account in SQLite (WAL, busy_timeout).
 *  - `notifyNewMail` / `createPushNotifier` dispatch privacy-respecting notifications through
 *    Expo's Push API (ExponentPushToken/ExpoPushToken) and/or legacy FCM for Android device tokens.
 *  - `handlePushRequest` implements the authenticated `/v1/push/register` route for server.ts.
 *
 * Tokens are never written to logs or returned in API responses.
 */

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { configureSqliteConnection } from './sqlite-pragmas.js';

// ---------------------------------------------------------------------------
// Token store
// ---------------------------------------------------------------------------

export type PushPlatform = 'ios' | 'android' | 'web';

export interface PushTokenRecord {
  id: string;
  accountId: string;
  token: string;
  platform: PushPlatform;
  deviceLabel: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RegisterPushTokenInput {
  accountId: string;
  token: string;
  platform: PushPlatform;
  deviceLabel?: string | null;
}

export type PushTokenErrorCode =
  | 'INVALID_ACCOUNT'
  | 'INVALID_TOKEN'
  | 'INVALID_PLATFORM'
  | 'INVALID_DEVICE_LABEL';

export class PushTokenError extends Error {
  readonly code: PushTokenErrorCode;
  readonly status = 400;

  constructor(code: PushTokenErrorCode, message: string) {
    super(message);
    this.name = 'PushTokenError';
    this.code = code;
  }
}

export interface PushTokenStoreOptions {
  /** SQLite file path. Omit (or pass ':memory:') for an in-memory database. */
  dbPath?: string;
  /** Reuse an existing DatabaseSync connection instead of opening a new one. */
  db?: DatabaseSync;
  /** Clock override (epoch ms), mainly for tests. */
  now?: () => number;
  /** Maximum tokens retained per account; oldest-updated tokens are pruned. Default 10. */
  maxTokensPerAccount?: number;
}

export const DEFAULT_MAX_TOKENS_PER_ACCOUNT = 10;
export const MAX_PUSH_TOKEN_LENGTH = 4096;
export const MAX_PUSH_DEVICE_LABEL_LENGTH = 120;

const PUSH_TOKEN_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS push_tokens (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  token TEXT NOT NULL,
  platform TEXT NOT NULL CHECK(platform IN ('ios','android','web')),
  device_label TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(account_id, token)
);
CREATE INDEX IF NOT EXISTS push_tokens_account_id ON push_tokens (account_id);
`;

type Row = Record<string, unknown>;

function normalizeAccountId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new PushTokenError('INVALID_ACCOUNT', 'accountId must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new PushTokenError('INVALID_ACCOUNT', 'accountId is required');
  }
  if (trimmed.length > 256) {
    throw new PushTokenError('INVALID_ACCOUNT', 'accountId is too long');
  }
  return trimmed;
}

/** Validates a device push token without imposing a provider-specific format. */
export function isValidPushToken(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PUSH_TOKEN_LENGTH) return false;
  // Push tokens never contain whitespace or control characters.
  return !/[\s\u0000-\u001f\u007f]/.test(trimmed);
}

function normalizeToken(value: unknown): string {
  if (!isValidPushToken(value)) {
    throw new PushTokenError(
      'INVALID_TOKEN',
      `token must be a non-empty string of at most ${MAX_PUSH_TOKEN_LENGTH} characters without whitespace`,
    );
  }
  return value.trim();
}

function normalizePlatform(value: unknown): PushPlatform {
  if (typeof value !== 'string') {
    throw new PushTokenError('INVALID_PLATFORM', "platform must be 'ios', 'android' or 'web'");
  }
  const platform = value.trim().toLowerCase();
  if (platform !== 'ios' && platform !== 'android' && platform !== 'web') {
    throw new PushTokenError('INVALID_PLATFORM', "platform must be 'ios', 'android' or 'web'");
  }
  return platform;
}

function normalizeDeviceLabel(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new PushTokenError('INVALID_DEVICE_LABEL', 'deviceLabel must be a string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_PUSH_DEVICE_LABEL_LENGTH) {
    throw new PushTokenError(
      'INVALID_DEVICE_LABEL',
      `deviceLabel must be at most ${MAX_PUSH_DEVICE_LABEL_LENGTH} characters`,
    );
  }
  return trimmed;
}

function toRecord(row: Row | undefined): PushTokenRecord | null {
  if (!row) return null;
  return {
    id: String(row['id']),
    accountId: String(row['account_id']),
    token: String(row['token']),
    platform: String(row['platform']) as PushPlatform,
    deviceLabel: row['device_label'] === null || row['device_label'] === undefined ? null : String(row['device_label']),
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at']),
  };
}

export class PushTokenStore {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly now: () => number;
  private readonly maxTokensPerAccount: number;
  private closed = false;

  constructor(options: string | PushTokenStoreOptions = {}) {
    const opts: PushTokenStoreOptions = typeof options === 'string' ? { dbPath: options } : options;
    if (opts.db) {
      this.db = opts.db;
      this.ownsDb = false;
    } else {
      this.db = new DatabaseSync(opts.dbPath ?? ':memory:');
      this.ownsDb = true;
    }
    this.now = opts.now ?? (() => Date.now());
    const cap = opts.maxTokensPerAccount ?? DEFAULT_MAX_TOKENS_PER_ACCOUNT;
    this.maxTokensPerAccount =
      Number.isFinite(cap) && cap >= 1 ? Math.min(100, Math.floor(cap)) : DEFAULT_MAX_TOKENS_PER_ACCOUNT;

    if (this.ownsDb) {
      configureSqliteConnection(this.db, opts.dbPath, { walOptional: true });
    } else {
      // A shared connection belongs to its owner; leave its synchronous setting alone.
      this.db.exec('PRAGMA busy_timeout = 5000;');
      try {
        this.db.exec('PRAGMA journal_mode = WAL;');
      } catch {
        // In-memory or read-only filesystems may not support WAL; the store still works.
      }
    }
    this.db.exec(PUSH_TOKEN_SCHEMA_SQL);
  }

  /** Upserts a token for an account, rotates updated_at and prunes old tokens over the cap. */
  register(input: RegisterPushTokenInput): PushTokenRecord {
    if (!input || typeof input !== 'object') {
      throw new PushTokenError('INVALID_TOKEN', 'push token input must be an object');
    }
    const accountId = normalizeAccountId(input.accountId);
    const token = normalizeToken(input.token);
    const platform = normalizePlatform(input.platform);
    const deviceLabel = normalizeDeviceLabel(input.deviceLabel);
    const now = this.now();

    this.db
      .prepare(
        `INSERT INTO push_tokens (id, account_id, token, platform, device_label, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (account_id, token) DO UPDATE SET
           platform = excluded.platform,
           device_label = excluded.device_label,
           updated_at = excluded.updated_at`,
      )
      .run(`pt_${randomUUID()}`, accountId, token, platform, deviceLabel, now, now);

    const row = this.db
      .prepare('SELECT * FROM push_tokens WHERE account_id = ? AND token = ?')
      .get(accountId, token) as Row | undefined;
    const record = toRecord(row);
    if (!record) {
      throw new Error('Push token registration failed');
    }

    this.enforceCap(accountId);
    const current = toRecord(
      this.db.prepare('SELECT * FROM push_tokens WHERE id = ?').get(record.id) as Row | undefined,
    );
    return current ?? record;
  }

  private enforceCap(accountId: string): void {
    this.db
      .prepare(
        `DELETE FROM push_tokens
         WHERE account_id = ?
           AND id NOT IN (
             SELECT id FROM push_tokens
             WHERE account_id = ?
             ORDER BY updated_at DESC, created_at DESC, rowid DESC
             LIMIT ?
           )`,
      )
      .run(accountId, accountId, this.maxTokensPerAccount);
  }

  /** Removes a token only when it belongs to the given account. */
  unregister(accountId: string, token: string): boolean {
    const owner = normalizeAccountId(accountId);
    if (!isValidPushToken(token)) return false;
    const result = this.db
      .prepare('DELETE FROM push_tokens WHERE account_id = ? AND token = ?')
      .run(owner, token.trim());
    return Number(result.changes) > 0;
  }

  listForAccount(accountId: string): PushTokenRecord[] {
    const owner = normalizeAccountId(accountId);
    const rows = this.db
      .prepare('SELECT * FROM push_tokens WHERE account_id = ? ORDER BY updated_at DESC, created_at DESC, rowid DESC')
      .all(owner) as Row[];
    return rows.map((row) => toRecord(row)).filter((record): record is PushTokenRecord => record !== null);
  }

  countForAccount(accountId: string): number {
    const owner = normalizeAccountId(accountId);
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM push_tokens WHERE account_id = ?').get(owner) as
      | Row
      | undefined;
    return Number(row?.['count'] ?? 0);
  }

  deleteAllForAccount(accountId: string): number {
    const owner = normalizeAccountId(accountId);
    const result = this.db.prepare('DELETE FROM push_tokens WHERE account_id = ?').run(owner);
    return Number(result.changes);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsDb) {
      this.db.close();
    }
  }
}

// ---------------------------------------------------------------------------
// Notification dispatch
// ---------------------------------------------------------------------------

export type PushSkipReason = 'no_tokens' | 'not_configured';

export interface PushDispatchResult {
  ok: boolean;
  sent: number;
  failed?: number;
  status?: number;
  skipped?: PushSkipReason;
}

export interface PushMailSummary {
  threadId: string;
  sender: string;
  subject: string;
}

/** Minimal structured logger. Tokens must never be passed in fields. */
export interface PushLogger {
  info?(event: string, fields?: Record<string, unknown>): void;
  warn?(event: string, fields?: Record<string, unknown>): void;
  error?(event: string, fields?: Record<string, unknown>): void;
}

export interface PushNotifierOptions {
  fetchImpl?: typeof fetch;
  expoPushUrl?: string;
  fcmServerKey?: string | null;
  fcmEndpoint?: string;
  logger?: PushLogger;
  timeoutMs?: number;
  /** Overrides QUANTMAIL_PUSH_INCLUDE_PREVIEW when provided. */
  includePreview?: boolean;
  /** Environment map override (defaults to process.env), mainly for tests. */
  env?: Record<string, string | undefined>;
}

export interface PushNotifier {
  notifyNewMail(
    store: PushTokenStore,
    accountId: string,
    mail: PushMailSummary,
    options?: PushNotifierOptions,
  ): Promise<PushDispatchResult>;
}

const DEFAULT_EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const DEFAULT_FCM_ENDPOINT = 'https://fcm.googleapis.com/fcm/send';
const DEFAULT_TIMEOUT_MS = 10_000;
const EXPO_BATCH_SIZE = 100;
const FCM_BATCH_SIZE = 500;
const EXPO_TOKEN_PATTERN = /^(?:ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/;

type LogLevel = 'info' | 'warn' | 'error';

function emitLog(logger: PushLogger | undefined, level: LogLevel, event: string, fields: Record<string, unknown>): void {
  const method = logger?.[level];
  if (method) {
    try {
      method.call(logger, event, fields);
      return;
    } catch {
      // Logging must never break dispatch.
    }
  }
  const line = JSON.stringify({ component: 'push-notifications', level, event, ...fields });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.info(line);
}

function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const value = env[name];
  return typeof value === 'string' ? value : undefined;
}

function isDisabledFlag(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'no';
}

function isEnabledFlag(value: string | undefined, fallbackWhenUnset: boolean): boolean {
  if (value === undefined) return fallbackWhenUnset;
  const normalized = value.trim().toLowerCase();
  if (normalized === '') return fallbackWhenUnset;
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'no') return false;
  return true;
}

function truncateText(value: string, maxLength: number): string {
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

function newMailTitleAndBody(
  mail: PushMailSummary,
  includePreview: boolean,
): { title: string; body: string } {
  if (!includePreview) {
    return { title: 'QuantMail', body: 'You have a new email' };
  }
  const sender = truncateText(typeof mail.sender === 'string' ? mail.sender : '', 80);
  const subject = truncateText(typeof mail.subject === 'string' ? mail.subject : '', 160);
  return {
    title: truncateText(sender ? `New mail from ${sender}` : 'New mail', 100),
    body: subject || 'You have a new email',
  };
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

interface HttpResult {
  ok: boolean;
  status?: number;
  json?: unknown;
  error?: string;
}

async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<HttpResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    let parsed: unknown;
    try {
      if (typeof (response as unknown as { json?: unknown }).json === 'function') {
        parsed = await response.json();
      } else if (typeof (response as unknown as { text?: unknown }).text === 'function') {
        const text = await (response as unknown as { text: () => Promise<string> }).text();
        parsed = text ? JSON.parse(text) : undefined;
      }
    } catch {
      parsed = undefined;
    }
    if (!response.ok) {
      return { ok: false, status: response.status, error: `http_${response.status}`, json: parsed };
    }
    return { ok: true, status: response.status, json: parsed };
  } catch (error) {
    const aborted =
      typeof error === 'object' &&
      error !== null &&
      ((error as { name?: unknown }).name === 'AbortError' ||
        /abort|timeout/i.test(String((error as { message?: unknown }).message ?? '')));
    return { ok: false, error: aborted ? 'timeout' : 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

function expoTicketErrors(json: unknown): number {
  if (!json || typeof json !== 'object') return 0;
  const data = Array.isArray(json) ? json : (json as { data?: unknown }).data;
  const tickets = Array.isArray(data) ? data : data && typeof data === 'object' ? [data] : [];
  let errors = 0;
  for (const ticket of tickets) {
    if (ticket && typeof ticket === 'object' && String((ticket as { status?: unknown }).status).toLowerCase() === 'error') {
      errors += 1;
    }
  }
  return errors;
}

function mergeNotifierOptions(base: PushNotifierOptions, override?: PushNotifierOptions): PushNotifierOptions {
  if (!override) return { ...base };
  const merged: PushNotifierOptions = { ...base };
  for (const key of Object.keys(override) as Array<keyof PushNotifierOptions>) {
    const value = override[key];
    if (value !== undefined) {
      (merged as unknown as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}

/**
 * Dispatches a new-mail push alert to every configured token of the account.
 * Never throws on provider errors and never logs raw tokens.
 */
export async function notifyNewMail(
  store: PushTokenStore,
  accountId: string,
  mail: PushMailSummary,
  options: PushNotifierOptions = {},
): Promise<PushDispatchResult> {
  const env = options.env ?? process.env;
  const logger = options.logger;

  let tokens: PushTokenRecord[];
  try {
    tokens = store.listForAccount(accountId);
  } catch (error) {
    emitLog(logger, 'error', 'dispatch_failed', {
      reason: 'token_store_error',
      error: error instanceof Error ? error.message : 'unknown',
    });
    return { ok: false, sent: 0, failed: 0 };
  }

  if (tokens.length === 0) {
    emitLog(logger, 'info', 'dispatch_skipped', { reason: 'no_tokens' });
    return { ok: true, sent: 0, skipped: 'no_tokens' };
  }

  if (isDisabledFlag(envValue(env, 'QUANTMAIL_PUSH_ENABLED'))) {
    emitLog(logger, 'info', 'dispatch_skipped', { reason: 'push_disabled', tokens: tokens.length });
    return { ok: true, sent: 0, skipped: 'not_configured' };
  }

  const expoEnabled =
    !isDisabledFlag(envValue(env, 'QUANTMAIL_PUSH_EXPO_OPT_IN')) &&
    !isDisabledFlag(envValue(env, 'EXPO_PUSH_ENABLED'));
  const fcmKey =
    options.fcmServerKey !== undefined
      ? options.fcmServerKey?.trim() || null
      : envValue(env, 'FCM_SERVER_KEY')?.trim() || envValue(env, 'QUANTMAIL_FCM_SERVER_KEY')?.trim() || null;

  const expoTokens: string[] = [];
  const fcmTokens: string[] = [];
  for (const record of tokens) {
    if (EXPO_TOKEN_PATTERN.test(record.token)) {
      if (expoEnabled) expoTokens.push(record.token);
    } else if (record.platform === 'android' && fcmKey) {
      fcmTokens.push(record.token);
    }
  }

  if (expoTokens.length === 0 && fcmTokens.length === 0) {
    const reason = expoEnabled ? 'fcm_not_configured' : 'push_not_configured';
    emitLog(logger, 'info', 'dispatch_skipped', {
      reason,
      tokens: tokens.length,
      expo: expoEnabled,
      fcm: Boolean(fcmKey),
    });
    return { ok: true, sent: 0, skipped: 'not_configured' };
  }

  const includePreview =
    options.includePreview !== undefined
      ? options.includePreview
      : isEnabledFlag(envValue(env, 'QUANTMAIL_PUSH_INCLUDE_PREVIEW'), false);
  const { title, body } = newMailTitleAndBody(mail, includePreview);
  const threadId = typeof mail.threadId === 'string' ? mail.threadId : '';

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    emitLog(logger, 'error', 'dispatch_failed', { reason: 'fetch_unavailable' });
    return { ok: false, sent: 0, failed: tokens.length };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const expoUrl = options.expoPushUrl ?? DEFAULT_EXPO_PUSH_URL;
  const fcmEndpoint = options.fcmEndpoint ?? DEFAULT_FCM_ENDPOINT;

  let sent = 0;
  let failed = 0;
  let failureStatus: number | undefined;
  let ok = true;

  if (expoTokens.length > 0) {
    const accessToken = envValue(env, 'EXPO_ACCESS_TOKEN')?.trim();
    const headers: Record<string, string> = accessToken ? { authorization: `Bearer ${accessToken}` } : {};
    for (const batch of chunkArray(expoTokens, EXPO_BATCH_SIZE)) {
      const messages = batch.map((token) => ({
        to: token,
        title,
        body,
        sound: 'default',
        priority: 'high',
        data: { threadId },
      }));
      const payload = messages.length === 1 ? messages[0] : messages;
      const result = await postJson(fetchImpl, expoUrl, payload, headers, timeoutMs);
      if (!result.ok) {
        ok = false;
        failed += batch.length;
        if (result.status !== undefined) failureStatus ??= result.status;
        emitLog(logger, 'warn', 'expo_send_failed', {
          provider: 'expo',
          count: batch.length,
          status: result.status ?? null,
          error: result.error ?? 'unknown',
        });
        continue;
      }
      const ticketErrors = Math.min(batch.length, expoTicketErrors(result.json));
      if (ticketErrors > 0) {
        ok = false;
        failed += ticketErrors;
        sent += batch.length - ticketErrors;
        emitLog(logger, 'warn', 'expo_ticket_errors', {
          provider: 'expo',
          count: batch.length,
          ticketErrors,
        });
      } else {
        sent += batch.length;
      }
    }
  }

  if (fcmTokens.length > 0 && fcmKey) {
    const headers: Record<string, string> = { authorization: `key=${fcmKey}` };
    for (const batch of chunkArray(fcmTokens, FCM_BATCH_SIZE)) {
      const payload = {
        registration_ids: batch,
        priority: 'high',
        notification: { title, body, sound: 'default' },
        data: { threadId },
      };
      const result = await postJson(fetchImpl, fcmEndpoint, payload, headers, timeoutMs);
      if (!result.ok) {
        ok = false;
        failed += batch.length;
        if (result.status !== undefined) failureStatus ??= result.status;
        emitLog(logger, 'warn', 'fcm_send_failed', {
          provider: 'fcm',
          count: batch.length,
          status: result.status ?? null,
          error: result.error ?? 'unknown',
        });
        continue;
      }
      const bodyJson = result.json && typeof result.json === 'object' ? (result.json as Record<string, unknown>) : null;
      const rawSuccess = bodyJson?.['success'];
      const rawFailure = bodyJson?.['failure'];
      const success = typeof rawSuccess === 'number' ? Math.max(0, rawSuccess) : null;
      const failure = typeof rawFailure === 'number' ? Math.max(0, rawFailure) : null;
      if (success !== null || failure !== null) {
        const batchSuccess = Math.min(batch.length, success ?? Math.max(0, batch.length - (failure ?? 0)));
        const batchFailure = Math.min(batch.length - batchSuccess, failure ?? 0);
        sent += batchSuccess;
        failed += batchFailure;
        if (batchFailure > 0) {
          ok = false;
          emitLog(logger, 'warn', 'fcm_ticket_errors', {
            provider: 'fcm',
            count: batch.length,
            failures: batchFailure,
          });
        }
      } else {
        sent += batch.length;
      }
    }
  }

  emitLog(logger, ok ? 'info' : 'warn', 'dispatch_complete', {
    ok,
    sent,
    failed,
    status: failureStatus ?? null,
    expo: expoTokens.length,
    fcm: fcmTokens.length,
    preview: includePreview,
  });

  const result: PushDispatchResult = { ok, sent, failed };
  if (failureStatus !== undefined) result.status = failureStatus;
  return result;
}

/** Builds a reusable notifier with shared transport/credential options. */
export function createPushNotifier(baseOptions: PushNotifierOptions = {}): PushNotifier {
  return {
    notifyNewMail(store, accountId, mail, options) {
      return notifyNewMail(store, accountId, mail, mergeNotifierOptions(baseOptions, options));
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP route handler: POST/DELETE /v1/push/register
// ---------------------------------------------------------------------------

export interface PushRouteContext {
  ownerId: string | null;
  store: PushTokenStore;
  logger?: PushLogger;
}

const MAX_PUSH_BODY_BYTES = 16 * 1024;

class PushBodyError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'PushBodyError';
    this.status = status;
    this.code = code;
  }
}

function pushJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function isJsonContentType(req: IncomingMessage): boolean {
  const raw = req.headers['content-type'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return false;
  return value.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

function readLimitedJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      reject(
        new PushBodyError(
          413,
          'PAYLOAD_TOO_LARGE',
          `Request body exceeds ${Math.round(maxBytes / 1024)} KiB limit`,
        ),
      );
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let overflowed = false;
    let settled = false;
    const drainCap = maxBytes * 4;

    const cleanup = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    const fail = (error: PushBodyError): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (overflowed) {
        if (total > drainCap) {
          req.off('data', onData);
          req.destroy();
        }
        return;
      }
      if (total > maxBytes) {
        overflowed = true;
        chunks.length = 0;
        fail(
          new PushBodyError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Request body exceeds ${Math.round(maxBytes / 1024)} KiB limit`,
          ),
        );
        return;
      }
      chunks.push(buf);
    };
    const onEnd = (): void => {
      cleanup();
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new PushBodyError(400, 'INVALID_JSON', 'Request body must be valid JSON');
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new PushBodyError(400, 'INVALID_BODY', 'Request body must be a JSON object');
        }
        resolve(parsed as Record<string, unknown>);
      } catch (error) {
        reject(
          error instanceof PushBodyError
            ? error
            : new PushBodyError(400, 'INVALID_BODY', 'Could not read request body'),
        );
      }
    };
    const onError = (): void => {
      cleanup();
      fail(new PushBodyError(400, 'INVALID_BODY', 'Could not read request body'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function normalizePushSubPath(subPath: string): string {
  let path = (subPath || '').split('?')[0] ?? '';
  if (!path.startsWith('/')) path = `/${path}`;
  if (path.length > 1) path = path.replace(/\/+$/, '');
  return path;
}

/**
 * Handles `/v1/push/register` (POST register, DELETE unregister).
 * `subPath` may be the full pathname (`/v1/push/register`) or the suffix (`/register`).
 * Returns true when this handler owns the response; false otherwise.
 */
export async function handlePushRequest(
  req: IncomingMessage,
  res: ServerResponse,
  subPath: string,
  ctx: PushRouteContext,
): Promise<boolean> {
  const path = normalizePushSubPath(subPath);
  if (path !== '/register' && path !== '/v1/push/register') return false;

  const logger = ctx.logger;
  try {
    const ownerId = typeof ctx.ownerId === 'string' ? ctx.ownerId.trim() : '';
    if (!ownerId) {
      pushJson(res, 401, {
        error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
      });
      return true;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'POST' && method !== 'DELETE') {
      pushJson(
        res,
        405,
        { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' } },
        { allow: 'POST, DELETE' },
      );
      return true;
    }

    if (!isJsonContentType(req)) {
      pushJson(res, 415, {
        error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json' },
      });
      return true;
    }

    const body = await readLimitedJsonBody(req, MAX_PUSH_BODY_BYTES);

    if (method === 'POST') {
      const record = ctx.store.register({
        accountId: ownerId,
        token: body['token'] as string,
        platform: body['platform'] as PushPlatform,
        deviceLabel: body['deviceLabel'] as string | null | undefined,
      });
      emitLog(logger, 'info', 'token_registered', {
        accountId: ownerId,
        platform: record.platform,
        tokens: ctx.store.countForAccount(ownerId),
      });
      pushJson(res, 200, { ok: true, id: record.id });
      return true;
    }

    const token = body['token'];
    if (!isValidPushToken(token)) {
      pushJson(res, 400, {
        error: {
          code: 'INVALID_TOKEN',
          message: `token must be a non-empty string of at most ${MAX_PUSH_TOKEN_LENGTH} characters without whitespace`,
        },
      });
      return true;
    }
    const removed = ctx.store.unregister(ownerId, token);
    emitLog(logger, 'info', 'token_unregistered', { accountId: ownerId, removed });
    pushJson(res, 200, { ok: true, removed });
    return true;
  } catch (error) {
    if (error instanceof PushBodyError) {
      pushJson(res, error.status, { error: { code: error.code, message: error.message } });
      return true;
    }
    if (error instanceof PushTokenError) {
      pushJson(res, error.status, { error: { code: error.code, message: error.message } });
      return true;
    }
    emitLog(logger, 'error', 'push_route_failed', {
      error: error instanceof Error ? error.message : 'unknown',
    });
    pushJson(res, 500, {
      error: { code: 'INTERNAL_SERVER_ERROR', message: 'Could not process push request' },
    });
    return true;
  }
}
