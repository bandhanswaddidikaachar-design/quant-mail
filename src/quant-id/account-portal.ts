/**
 * QuantID centralized account portal (`/account`) plus avatar storage and activity helpers.
 *
 * Server-rendered, CSP-clean HTML (inline CSS only, no inline or external scripts, plain
 * HTML forms). Tabs: profile, security, devices, apps. All state-changing POSTs require a
 * per-account CSRF token and reject cross-origin Origin headers.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { configureSqliteConnection } from '../sqlite-pragmas.js';

import type { TotpStore } from './totp.js';

// ---------------------------------------------------------------------------
// Public contracts
// ---------------------------------------------------------------------------

export type AccountPortalTab = 'profile' | 'security' | 'devices' | 'apps';

export interface PortalAccount {
  id: string;
  email: string;
  handle: string;
  displayName: string;
}

export interface PortalPasskey {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt?: number | null;
}

export interface PortalSession {
  id: string;
  label: string;
  createdAt: number;
  lastSeenAt?: number | null;
  kind: 'browser' | 'app';
  current: boolean;
}

export interface PortalGrant {
  clientId: string;
  clientName: string;
  scopes: string[];
  resourceScopes?: string[];
  grantedAt?: number | null;
}

export interface PortalActivity {
  at: number;
  event: string;
  ip?: string | null;
  userAgent?: string | null;
}

export interface AccountPortalDeps {
  issuerOrigin?: string;
  csrfSecret: string;
  dataDir: string;
  totp: import('./totp.js').TotpStore;
  resolveAccount(req: IncomingMessage): PortalAccount | null;
  signInUrl(req: IncomingMessage): string;
  updateDisplayName(accountId: string, displayName: string): { ok: boolean; message?: string };
  changePassword(
    accountId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<{ ok: boolean; message?: string }>;
  listPasskeys(accountId: string): PortalPasskey[];
  renamePasskey(accountId: string, credentialId: string, name: string): boolean;
  deletePasskey(accountId: string, credentialId: string): boolean;
  listActivity(accountId: string): PortalActivity[];
  listSessions(accountId: string): PortalSession[];
  revokeSession(accountId: string, sessionId: string): boolean;
  signOutEverywhere(accountId: string): Promise<{ revoked: number }>;
  listGrants(accountId: string): PortalGrant[];
  revokeGrant(accountId: string, clientId: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Constants and small helpers
// ---------------------------------------------------------------------------

const SUB_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const AVATAR_DIR_NAME = 'avatars';
const PORTAL_DB_NAME = 'quantid-portal.sqlite';
const MAX_AVATAR_BYTES = 1024 * 1024;
const MAX_FORM_BYTES = 64 * 1024;
const MAX_MULTIPART_BYTES = MAX_AVATAR_BYTES + 128 * 1024;
const ACTIVITY_LIMIT = 20;
const ACTIVITY_EVENT_MAX = 160;
const ACTIVITY_UA_MAX = 300;
const ACTIVITY_IP_MAX = 64;

type AvatarContentType = 'image/png' | 'image/jpeg' | 'image/webp';

const AVATAR_EXTENSIONS: Record<AvatarContentType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

const PORTAL_TABS: readonly AccountPortalTab[] = ['profile', 'security', 'devices', 'apps'];

const TAB_TITLES: Record<AccountPortalTab, string> = {
  profile: 'Profile',
  security: 'Security',
  devices: 'Devices & Sessions',
  apps: 'Connected Apps',
};

const NOTICE_MESSAGES: Record<string, string> = {
  profile_saved: 'Profile updated.',
  avatar_saved: 'Profile photo updated.',
  avatar_removed: 'Profile photo removed.',
  password_changed: 'Password changed.',
  totp_disabled: 'Authenticator two-factor authentication disabled.',
  totp_enabled: 'Authenticator two-factor authentication enabled.',
  recovery_codes_regenerated: 'New recovery codes generated.',
  passkey_renamed: 'Passkey renamed.',
  passkey_deleted: 'Passkey removed.',
  session_revoked: 'Session revoked.',
  signed_out_everywhere: 'Signed out of all sessions.',
  grant_revoked: 'App access revoked.',
};

const ERROR_MESSAGES: Record<string, string> = {
  csrf: 'Your request could not be verified. Reload the page and try again.',
  display_name: 'Enter a display name between 1 and 80 characters.',
  recovery_email: 'Enter a valid recovery email address.',
  avatar_too_large: 'Profile photo must be 1 MB or smaller.',
  avatar_invalid: 'Profile photo must be a PNG, JPEG or WebP image.',
  avatar_failed: 'Profile photo could not be saved. Try again.',
  password_mismatch: 'New passwords do not match.',
  password_invalid: 'Enter your current password and a new password.',
  password_failed: 'Password could not be changed. Check your current password.',
  totp_already_enabled: 'Authenticator two-factor authentication is already enabled.',
  totp_not_enabled: 'Authenticator two-factor authentication is not enabled.',
  totp_invalid: 'Enter a valid authenticator or recovery code.',
  passkey_name: 'Enter a passkey name between 1 and 64 characters.',
  passkey_not_found: 'That passkey could not be found.',
  session_not_found: 'That session could not be found.',
  grant_not_found: 'That app connection could not be found.',
};

const escapeHtml = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function headerValue(req: IncomingMessage, name: string): string | null {
  const raw = req.headers[name.toLowerCase()];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw[0] ?? null;
  return null;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function portalCsrfToken(csrfSecret: string, accountId: string): string {
  return createHmac('sha256', csrfSecret).update(`csrf:${accountId}`, 'utf8').digest('base64url');
}

/**
 * The auth-security store keeps timestamps in unix seconds. The portal renders milliseconds, so
 * callers convert at the boundary with this helper. Passing seconds straight through renders
 * every date as 1970-01-21.
 */
export function unixSecondsToMs(seconds: number): number {
  return Number.isFinite(seconds) ? Math.trunc(seconds) * 1000 : 0;
}

function formatTimestamp(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function initialsFor(name: string, email: string): string {
  const source = (name || email || '').trim();
  if (!source) return '?';
  const words = source.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]?.[0] ?? ''}${words[words.length - 1]?.[0] ?? ''}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

class PortalHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'PortalHttpError';
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Avatar storage
// ---------------------------------------------------------------------------

function detectImageType(bytes: Buffer): AvatarContentType | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function avatarDir(dataDir: string): string {
  return join(dataDir, AVATAR_DIR_NAME);
}

function avatarDataPath(dataDir: string, sub: string, type: AvatarContentType): string {
  return join(avatarDir(dataDir), `${sub}.${AVATAR_EXTENSIONS[type]}`);
}

function avatarMetaPath(dataDir: string, sub: string): string {
  return join(avatarDir(dataDir), `${sub}.json`);
}

interface AvatarMeta {
  contentType: AvatarContentType;
  rev: number;
}

function readAvatarMeta(dataDir: string, sub: string): AvatarMeta | null {
  try {
    const raw = readFileSync(avatarMetaPath(dataDir, sub), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const contentType = record['contentType'];
    const rev = record['rev'];
    if (contentType !== 'image/png' && contentType !== 'image/jpeg' && contentType !== 'image/webp') return null;
    if (typeof rev !== 'number' || !Number.isFinite(rev)) return null;
    return { contentType, rev };
  } catch {
    return null;
  }
}

export function readAvatar(
  dataDir: string,
  sub: string,
): { bytes: Buffer; contentType: 'image/png' | 'image/jpeg' | 'image/webp'; rev: number } | null {
  if (typeof dataDir !== 'string' || !dataDir || typeof sub !== 'string' || !SUB_PATTERN.test(sub)) return null;
  const meta = readAvatarMeta(dataDir, sub);
  if (!meta) return null;
  try {
    const bytes = readFileSync(avatarDataPath(dataDir, sub, meta.contentType));
    if (bytes.length === 0 || bytes.length > MAX_AVATAR_BYTES) return null;
    return { bytes, contentType: meta.contentType, rev: meta.rev };
  } catch {
    return null;
  }
}

function writeFileAtomic(target: string, data: Buffer | string): void {
  const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, data);
  try {
    renameSync(temp, target);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

export function saveAvatar(
  dataDir: string,
  sub: string,
  bytes: Buffer,
  declaredType?: string,
): { ok: true; rev: number } | { ok: false; status: number; error: string } {
  // Magic-byte validation only; declaredType is advisory and never trusted.
  void declaredType;
  if (typeof dataDir !== 'string' || !dataDir) return { ok: false, status: 400, error: 'Storage is unavailable' };
  if (typeof sub !== 'string' || !SUB_PATTERN.test(sub)) return { ok: false, status: 400, error: 'Invalid account id' };
  if (!bytes || !Buffer.isBuffer(bytes) || bytes.length === 0) {
    return { ok: false, status: 400, error: 'Avatar image is empty' };
  }
  if (bytes.length > MAX_AVATAR_BYTES) {
    return { ok: false, status: 413, error: 'Avatar image must be 1 MB or smaller' };
  }
  const contentType = detectImageType(bytes);
  if (!contentType) {
    return { ok: false, status: 400, error: 'Avatar must be a PNG, JPEG or WebP image' };
  }
  try {
    mkdirSync(avatarDir(dataDir), { recursive: true });
    const previous = readAvatarMeta(dataDir, sub);
    const rev = Math.max(Date.now(), (previous?.rev ?? 0) + 1);
    const target = avatarDataPath(dataDir, sub, contentType);
    writeFileAtomic(target, bytes);
    const meta: AvatarMeta = { contentType, rev };
    writeFileAtomic(avatarMetaPath(dataDir, sub), JSON.stringify(meta));
    if (previous && previous.contentType !== contentType) {
      try {
        unlinkSync(avatarDataPath(dataDir, sub, previous.contentType));
      } catch {
        // old format file already gone
      }
    }
    return { ok: true, rev };
  } catch {
    return { ok: false, status: 500, error: 'Avatar image could not be saved' };
  }
}

function removeAvatar(dataDir: string, sub: string): boolean {
  if (typeof dataDir !== 'string' || !dataDir || typeof sub !== 'string' || !SUB_PATTERN.test(sub)) return false;
  let removed = false;
  const meta = readAvatarMeta(dataDir, sub);
  if (meta) {
    try {
      unlinkSync(avatarDataPath(dataDir, sub, meta.contentType));
      removed = true;
    } catch {
      // ignore missing file
    }
  }
  for (const type of Object.keys(AVATAR_EXTENSIONS) as AvatarContentType[]) {
    const path = avatarDataPath(dataDir, sub, type);
    if (!existsSync(path)) continue;
    try {
      unlinkSync(path);
      removed = true;
    } catch {
      // ignore
    }
  }
  try {
    unlinkSync(avatarMetaPath(dataDir, sub));
    removed = true;
  } catch {
    // ignore missing metadata
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Portal SQLite: recovery email and activity log
// ---------------------------------------------------------------------------

const PORTAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS quantid_portal_recovery_emails (
  account_id TEXT PRIMARY KEY,
  email TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS quantid_portal_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_portal_activity_account ON quantid_portal_activity (account_id, at DESC, id DESC);
`;

function openPortalDb(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, PORTAL_DB_NAME);
  const db = new DatabaseSync(path);
  configureSqliteConnection(db, path);
  db.exec(PORTAL_SCHEMA);
  return db;
}

export function getPortalRecoveryEmail(dataDir: string, accountId: string): string | null {
  if (typeof dataDir !== 'string' || !dataDir || typeof accountId !== 'string' || !accountId) return null;
  let db: DatabaseSync | null = null;
  try {
    db = openPortalDb(dataDir);
    const row = db.prepare('SELECT email FROM quantid_portal_recovery_emails WHERE account_id = ?').get(accountId) as
      | Record<string, unknown>
      | undefined;
    const email = row?.['email'];
    return typeof email === 'string' && email.length > 0 ? email : null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close failure
    }
  }
}

export function setPortalRecoveryEmail(dataDir: string, accountId: string, email: string | null): void {
  if (typeof dataDir !== 'string' || !dataDir || typeof accountId !== 'string' || !accountId) return;
  const db = openPortalDb(dataDir);
  try {
    const trimmed = typeof email === 'string' ? email.trim() : '';
    if (!trimmed) {
      db.prepare('DELETE FROM quantid_portal_recovery_emails WHERE account_id = ?').run(accountId);
      return;
    }
    db.prepare(
      `INSERT INTO quantid_portal_recovery_emails (account_id, email, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET email = excluded.email, updated_at = excluded.updated_at`,
    ).run(accountId, trimmed, Date.now());
  } finally {
    db.close();
  }
}

function requestIp(req?: IncomingMessage): string | null {
  if (!req) return null;
  const forwarded = req.headers['x-forwarded-for'];
  const rawForwarded = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
  const forwardedIp = rawForwarded?.split(',').map((part) => part.trim()).filter(Boolean).pop();
  const candidate = forwardedIp || req.socket?.remoteAddress || '';
  const cleaned = candidate.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, ACTIVITY_IP_MAX);
  return cleaned || null;
}

export function recordPortalActivity(
  dataDir: string,
  accountId: string,
  event: string,
  req?: IncomingMessage,
): void {
  if (typeof dataDir !== 'string' || !dataDir || typeof accountId !== 'string' || !accountId) return;
  const eventText = String(event ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, ACTIVITY_EVENT_MAX);
  if (!eventText) return;
  const ip = requestIp(req);
  const rawUa = req ? headerValue(req, 'user-agent') : null;
  const userAgent = rawUa
    ? rawUa.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, ACTIVITY_UA_MAX) || null
    : null;
  let db: DatabaseSync | null = null;
  try {
    db = openPortalDb(dataDir);
    db.prepare('INSERT INTO quantid_portal_activity (account_id, at, event, ip, user_agent) VALUES (?, ?, ?, ?, ?)').run(
      accountId,
      Date.now(),
      eventText,
      ip,
      userAgent,
    );
  } catch {
    // Activity logging must never break the portal request.
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close failure
    }
  }
}

export function listPortalActivity(dataDir: string, accountId: string, limit = ACTIVITY_LIMIT): PortalActivity[] {
  if (typeof dataDir !== 'string' || !dataDir || typeof accountId !== 'string' || !accountId) return [];
  const requested = Number.isFinite(limit) ? Math.floor(limit) : ACTIVITY_LIMIT;
  const cap = Math.min(ACTIVITY_LIMIT, Math.max(1, requested));
  let db: DatabaseSync | null = null;
  try {
    db = openPortalDb(dataDir);
    const rows = db
      .prepare('SELECT at, event, ip, user_agent FROM quantid_portal_activity WHERE account_id = ? ORDER BY at DESC, id DESC LIMIT ?')
      .all(accountId, cap) as Record<string, unknown>[];
    return rows.map((row) => ({
      at: Number(row['at'] ?? 0),
      event: String(row['event'] ?? ''),
      ip: typeof row['ip'] === 'string' ? row['ip'] : null,
      userAgent: typeof row['user_agent'] === 'string' ? row['user_agent'] : null,
    }));
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close failure
    }
  }
}

// ---------------------------------------------------------------------------
// Request parsing helpers
// ---------------------------------------------------------------------------

function isSameOriginRequest(req: IncomingMessage, deps: AccountPortalDeps): boolean {
  const origin = headerValue(req, 'origin');
  if (origin === null) return true;
  if (!origin || origin === 'null' || !URL.canParse(origin)) return false;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
  if (deps.issuerOrigin && URL.canParse(deps.issuerOrigin)) {
    try {
      if (originUrl.origin === new URL(deps.issuerOrigin).origin) return true;
    } catch {
      // fall through to Host comparison
    }
  }
  const host = headerValue(req, 'host');
  if (host && originUrl.host.toLowerCase() === host.toLowerCase()) return true;
  return false;
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declaredRaw = headerValue(req, 'content-length');
  if (declaredRaw !== null) {
    const declared = Number(declaredRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PortalHttpError(413, 'Request body is too large');
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buffer.length;
    if (total > maxBytes) throw new PortalHttpError(413, 'Request body is too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

interface ParsedFile {
  filename: string;
  contentType: string;
  bytes: Buffer;
}

interface ParsedForm {
  fields: Map<string, string>;
  files: Map<string, ParsedFile>;
}

function parseMultipart(body: Buffer, boundary: string): ParsedForm {
  const fields = new Map<string, string>();
  const files = new Map<string, ParsedFile>();
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  let position = body.indexOf(delimiter);
  if (position === -1) throw new PortalHttpError(400, 'Malformed form submission');
  position += delimiter.length;
  while (position < body.length) {
    if (body[position] === 0x2d && body[position + 1] === 0x2d) break;
    if (body[position] === 0x0d && body[position + 1] === 0x0a) {
      position += 2;
    } else {
      break;
    }
    const next = body.indexOf(delimiter, position);
    if (next === -1) break;
    let part = body.subarray(position, next);
    if (part.length >= 2 && part[part.length - 2] === 0x0d && part[part.length - 1] === 0x0a) {
      part = part.subarray(0, part.length - 2);
    }
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headerText = part.subarray(0, headerEnd).toString('utf8');
      const content = part.subarray(headerEnd + 4);
      const headers = new Map<string, string>();
      for (const line of headerText.split('\r\n')) {
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
      }
      const disposition = headers.get('content-disposition') ?? '';
      const nameMatch = /(?:^|;)\s*name=(?:"([^"]*)"|([^;\s]+))/i.exec(disposition);
      const name = nameMatch ? (nameMatch[1] ?? nameMatch[2] ?? '') : '';
      if (name) {
        const filenameMatch = /(?:^|;)\s*filename=(?:"([^"]*)"|([^;\s]+))/i.exec(disposition);
        if (filenameMatch) {
          const contentType = (headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
          files.set(name, {
            filename: filenameMatch[1] ?? filenameMatch[2] ?? '',
            contentType,
            bytes: Buffer.from(content),
          });
        } else {
          fields.set(name, content.toString('utf8'));
        }
      }
    }
    position = next + delimiter.length;
  }
  return { fields, files };
}

async function parseFormRequest(req: IncomingMessage): Promise<ParsedForm> {
  const contentTypeHeader = headerValue(req, 'content-type') ?? '';
  const [mediaTypeRaw, ...params] = contentTypeHeader.split(';');
  const mediaType = (mediaTypeRaw ?? '').trim().toLowerCase();
  if (mediaType === 'application/x-www-form-urlencoded') {
    const body = await readRequestBody(req, MAX_FORM_BYTES);
    const params2 = new URLSearchParams(body.toString('utf8'));
    const fields = new Map<string, string>();
    for (const [key, value] of params2) fields.set(key, value);
    return { fields, files: new Map() };
  }
  if (mediaType === 'multipart/form-data') {
    let boundary = '';
    for (const param of params) {
      const eq = param.indexOf('=');
      if (eq === -1) continue;
      if (param.slice(0, eq).trim().toLowerCase() !== 'boundary') continue;
      boundary = param.slice(eq + 1).trim().replace(/^"|"$/g, '');
    }
    if (!boundary) throw new PortalHttpError(400, 'Malformed form submission');
    const body = await readRequestBody(req, MAX_MULTIPART_BYTES);
    return parseMultipart(body, boundary);
  }
  throw new PortalHttpError(415, 'Unsupported form submission');
}

function parseRequestQuery(req: IncomingMessage, rawPath: string): URLSearchParams {
  const rawQueryIndex = rawPath.indexOf('?');
  if (rawQueryIndex >= 0) return new URLSearchParams(rawPath.slice(rawQueryIndex + 1));
  const url = req.url ?? '';
  const queryIndex = url.indexOf('?');
  if (queryIndex >= 0) return new URLSearchParams(url.slice(queryIndex + 1));
  return new URLSearchParams();
}

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

function sendHtml(req: IncomingMessage, res: ServerResponse, status: number, html: string): void {
  const body = Buffer.from(html, 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Length', String(body.length));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  if ((req.method ?? 'GET').toUpperCase() === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

function sendText(res: ServerResponse, status: number, message: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(message);
}

function redirectBack(res: ServerResponse, tab: AccountPortalTab, kind: 'notice' | 'error', code: string): void {
  const params = new URLSearchParams();
  params.set('tab', tab);
  params.set(kind, code);
  res.statusCode = 303;
  res.setHeader('Location', `/account?${params.toString()}`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', '0');
  res.end();
}

function redirectSignIn(req: IncomingMessage, res: ServerResponse, deps: AccountPortalDeps): void {
  let location = '/';
  try {
    location = deps.signInUrl(req);
  } catch {
    location = '/';
  }
  res.statusCode = 303;
  res.setHeader('Location', location);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', '0');
  res.end();
}

// ---------------------------------------------------------------------------
// Portal rendering
// ---------------------------------------------------------------------------

const QUANTID_MARK_SVG = `<svg class="qid-mark" width="32" height="32" viewBox="0 0 512 512" fill="none" aria-hidden="true">
<defs><linearGradient id="qid-orbit-mark" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7C5CFF"/><stop offset="0.55" stop-color="#4F8BFF"/><stop offset="1" stop-color="#22D3EE"/></linearGradient></defs>
<rect width="512" height="512" rx="112" fill="#141821"/>
<rect x="10" y="10" width="492" height="492" rx="102" fill="none" stroke="#FFFFFF" stroke-opacity="0.10" stroke-width="6"/>
<circle cx="256" cy="242" r="122" fill="none" stroke="url(#qid-orbit-mark)" stroke-width="54"/>
<path d="M320 312L392 390" fill="none" stroke="url(#qid-orbit-mark)" stroke-width="54" stroke-linecap="round"/>
<circle cx="352" cy="110" r="24" fill="#22D3EE"/>
<circle cx="146" cy="356" r="17" fill="#7C5CFF"/>
<circle cx="256" cy="242" r="26" fill="#F3F4F6"/>
<circle cx="256" cy="242" r="12" fill="#0B0D12"/>
</svg>`;

const PORTAL_CSS = `
*{box-sizing:border-box}
html,body{margin:0;padding:0;min-height:100%}
body{
  font-family:-apple-system,BlinkMacSystemFont,"Inter","Segoe UI",Roboto,sans-serif;
  background:#0B0D12;
  background-image:radial-gradient(ellipse 80% 42% at 50% -10%,rgba(59,130,246,.14),transparent 70%);
  color:#F3F4F6;min-height:100dvh;-webkit-font-smoothing:antialiased;
}
a{color:#93C5FD}
.portal-shell{width:100%;max-width:920px;margin:0 auto;padding:24px 16px 48px;min-width:0}
.portal-topbar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:20px}
.portal-brand{display:flex;align-items:center;gap:10px;min-width:0}
.portal-brand .qid-mark{border-radius:9px;flex-shrink:0}
.portal-brand-name{font-size:17px;font-weight:700;letter-spacing:-0.02em;color:#F9FAFB}
.portal-brand-sub{font-size:12px;color:#9CA3AF}
.portal-account{text-align:right;min-width:0;max-width:100%;font-size:13px;color:#C4CBD6;overflow-wrap:anywhere}
.portal-account strong{display:block;color:#F9FAFB;font-size:14px}
.portal-tabs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:18px;border-bottom:1px solid #232836;padding-bottom:10px}
.portal-tab{
  display:inline-flex;align-items:center;justify-content:center;
  min-height:44px;padding:8px 14px;border-radius:10px;
  border:1px solid transparent;color:#C4CBD6;text-decoration:none;
  font-size:13.5px;font-weight:600;line-height:1.2;
}
.portal-tab:hover{background:#141821;color:#F3F4F6}
.portal-tab[aria-current="page"]{background:#1B202C;border-color:#33415C;color:#F9FAFB}
.portal-tab:focus-visible,.btn:focus-visible,.link-btn:focus-visible,a:focus-visible{outline:2px solid #60A5FA;outline-offset:2px}
.portal-notice,.portal-error{
  margin:0 0 16px;padding:12px 14px;border-radius:10px;font-size:13.5px;line-height:1.45;
  overflow-wrap:anywhere;
}
.portal-notice{background:rgba(34,197,94,.12);border:1px solid rgba(34,197,94,.35);color:#BBF7D0}
.portal-error{background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.38);color:#FCA5A5}
.panel{
  background:#141821;border:1px solid #232836;border-radius:14px;
  padding:20px 18px;margin-bottom:16px;min-width:0;
}
.panel h2{margin:0 0 6px;font-size:19px;font-weight:650;letter-spacing:-0.015em;color:#F9FAFB}
.panel h3{margin:0 0 8px;font-size:15.5px;font-weight:650;color:#F9FAFB}
.panel p{margin:0 0 12px;font-size:13.5px;line-height:1.55;color:#C4CBD6;overflow-wrap:anywhere}
.muted{color:#9CA3AF}
.meta-line{font-size:12.5px;line-height:1.5;color:#9CA3AF;overflow-wrap:anywhere}
.field{display:flex;flex-direction:column;gap:6px;margin-bottom:12px;min-width:0}
.field label{font-size:13px;font-weight:500;color:#D1D5DB}
input:not([type="hidden"]):not([type="file"]),select,textarea{
  width:100%;min-height:48px;padding:11px 13px;border-radius:10px;
  border:1px solid #2A3142;background:#0F131B;color:#F9FAFB;
  font-family:inherit;font-size:16px;line-height:1.35;
}
input[type="file"]{
  width:100%;min-height:44px;padding:9px 10px;border-radius:10px;
  border:1px dashed #33415C;background:#0F131B;color:#E5E7EB;
  font-family:inherit;font-size:13.5px;
}
input:not([type="hidden"]):focus,select:focus,textarea:focus{
  outline:none;border-color:#3B82F6;box-shadow:0 0 0 3px rgba(59,130,246,.22);
}
.btn,.link-btn{
  display:inline-flex;align-items:center;justify-content:center;gap:8px;
  min-height:44px;min-width:44px;padding:10px 16px;border-radius:10px;
  border:1px solid transparent;font-family:inherit;font-size:13.5px;font-weight:600;
  line-height:1.25;cursor:pointer;text-decoration:none;
}
.btn-primary{background:#2563EB;color:#FFFFFF}
.btn-primary:hover{background:#1D4ED8}
.btn-secondary{background:#1B202C;border-color:#2A3142;color:#F3F4F6}
.btn-secondary:hover{background:#232B3A;border-color:#3A465E}
.btn-danger{background:rgba(239,68,68,.14);border-color:rgba(239,68,68,.42);color:#FECACA}
.btn-danger:hover{background:rgba(239,68,68,.22)}
.btn-danger-solid{background:#B91C1C;color:#FFFFFF}
.btn-danger-solid:hover{background:#991B1B}
.btn:disabled{opacity:.6;cursor:not-allowed}
.link-btn{background:transparent;color:#93C5FD;padding:6px 10px;min-height:44px;border-color:transparent}
.link-btn:hover{text-decoration:underline}
.actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.inline-form{display:inline-flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0}
.form-stack{display:flex;flex-direction:column;gap:0}
.list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}
.list-item{
  border:1px solid #232836;border-radius:11px;background:#0F131B;
  padding:12px 13px;min-width:0;
}
.list-item-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.list-item-title{font-size:14px;font-weight:600;color:#F9FAFB;overflow-wrap:anywhere}
.list-item-sub{font-size:12.5px;color:#9CA3AF;overflow-wrap:anywhere;margin-top:2px}
.badge{
  display:inline-flex;align-items:center;padding:3px 8px;border-radius:999px;
  font-size:11.5px;font-weight:600;border:1px solid #2A3142;background:#1B202C;color:#CBD5E1;
  white-space:nowrap;
}
.badge-current{background:rgba(34,197,94,.14);border-color:rgba(34,197,94,.35);color:#86EFAC}
.badge-on{background:rgba(34,197,94,.14);border-color:rgba(34,197,94,.35);color:#86EFAC}
.badge-off{background:#1B202C;border-color:#2A3142;color:#CBD5E1}
.avatar-row{display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin-bottom:14px}
.avatar-img{width:96px;height:96px;border-radius:50%;object-fit:cover;border:1px solid #2A3142;flex-shrink:0;background:#0F131B}
.avatar-fallback{
  width:96px;height:96px;border-radius:50%;flex-shrink:0;
  display:inline-flex;align-items:center;justify-content:center;
  background:#2A3142;
  color:#F9FAFB;font-size:30px;font-weight:700;letter-spacing:.02em;
}
.kv{display:grid;grid-template-columns:minmax(90px,140px) minmax(0,1fr);gap:6px 14px;margin:0 0 14px;font-size:13.5px}
.kv dt{color:#9CA3AF}
.kv dd{margin:0;color:#F3F4F6;overflow-wrap:anywhere}
.qr-wrap{
  display:inline-flex;padding:10px;background:#FFFFFF;border-radius:12px;margin:4px 0 14px;max-width:100%;
}
.qr-wrap svg{display:block;width:min(220px,100%);height:auto}
.setup-secret{font-size:13px;color:#C4CBD6;overflow-wrap:anywhere}
.setup-secret code,.scope-code,.recovery-list code{
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  font-size:13px;background:#0F131B;border:1px solid #232836;border-radius:6px;
  padding:2px 6px;color:#F9FAFB;overflow-wrap:anywhere;
}
.recovery-list{
  list-style:none;margin:0 0 12px;padding:0;
  display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;
}
.recovery-list li{padding:8px 10px;border:1px solid #2A3142;border-radius:8px;background:#0F131B;display:flex}
.recovery-list code{background:transparent;border:0;padding:0;font-size:13.5px}
.scope-list{list-style:none;margin:6px 0 10px;padding:0;display:flex;flex-wrap:wrap;gap:6px}
.scope-list li{min-width:0}
.activity-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.activity-item{border-bottom:1px solid #1E2430;padding:0 0 8px;font-size:13px;line-height:1.5}
.activity-item:last-child{border-bottom:0;padding-bottom:0}
.activity-event{color:#F3F4F6;font-weight:500;overflow-wrap:anywhere}
.activity-meta{color:#9CA3AF;font-size:12px;overflow-wrap:anywhere}
.section-divider{height:1px;background:#232836;margin:16px 0;border:0}
.portal-footer{
  display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:0 6px;
  margin:22px 0 0;text-align:center;font-size:12.5px;line-height:1.5;color:#9CA3AF;
}
.portal-footer a{display:inline-flex;align-items:center;justify-content:center;min-width:44px;min-height:44px;padding:0 6px;font-size:13px;text-decoration:none}
.portal-footer a:hover{text-decoration:underline}
@media (max-width:640px){
  .portal-shell{padding:16px 12px 36px}
  .panel{padding:16px 13px;border-radius:12px}
  .portal-account{text-align:left}
  .kv{grid-template-columns:minmax(0,1fr);gap:2px 0}
  .kv dt{margin-top:8px}
  .actions{align-items:stretch}
  .actions .btn{flex:1 1 auto}
}
@media (max-width:400px){
  .portal-tab{padding:8px 10px;font-size:13px}
  .btn,.link-btn{padding:10px 12px}
}
`;

interface RenderedActivity {
  at: number;
  event: string;
  ip: string | null;
  userAgent: string | null;
}

function mergedActivity(accountId: string, deps: AccountPortalDeps): RenderedActivity[] {
  let fromDeps: PortalActivity[] = [];
  try {
    fromDeps = deps.listActivity(accountId);
  } catch {
    fromDeps = [];
  }
  const fromPortal = listPortalActivity(deps.dataDir, accountId, ACTIVITY_LIMIT);
  const merged: RenderedActivity[] = [];
  for (const item of [...fromDeps, ...fromPortal]) {
    if (!item || typeof item !== 'object') continue;
    const at = Number(item.at);
    if (!Number.isFinite(at)) continue;
    merged.push({
      at,
      event: String(item.event ?? ''),
      ip: typeof item.ip === 'string' && item.ip ? item.ip : null,
      userAgent: typeof item.userAgent === 'string' && item.userAgent ? item.userAgent : null,
    });
  }
  merged.sort((a, b) => b.at - a.at);
  return merged.slice(0, ACTIVITY_LIMIT);
}

function renderActivityList(items: RenderedActivity[]): string {
  if (items.length === 0) return '<p class="muted">No recent security activity.</p>';
  const rows = items
    .map((item) => {
      const date = escapeHtml(formatTimestamp(item.at));
      const iso = new Date(item.at).toISOString();
      const metaParts: string[] = [];
      if (item.ip) metaParts.push(`IP ${item.ip}`);
      if (item.userAgent) metaParts.push(item.userAgent);
      const meta = metaParts.length > 0 ? `<div class="activity-meta">${escapeHtml(metaParts.join(' · '))}</div>` : '';
      return `<li class="activity-item"><span class="activity-event">${escapeHtml(item.event)}</span> <time class="activity-meta" datetime="${escapeHtml(iso)}">${date}</time>${meta}</li>`;
    })
    .join('');
  return `<ol class="activity-list" data-portal="activity">${rows}</ol>`;
}

const BUTTON_CLASS = 'btn';

export function renderAccountPortalPage(input: {
  account: PortalAccount;
  tab: AccountPortalTab;
  deps: AccountPortalDeps;
  csrfToken: string;
  avatarRev: number;
  notice?: string;
  error?: string;
  totpSetup?: { secret: string; otpauthUri: string; qrSvg: string } | null;
  recoveryCodes?: string[] | null;
}): string {
  const { account, tab, deps, csrfToken, avatarRev } = input;
  const csrfHidden = `<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">`;
  const accountIdEncoded = encodeURIComponent(account.id);
  const banner = input.error
    ? `<p class="portal-error" role="alert" data-portal-error>${escapeHtml(input.error)}</p>`
    : input.notice
      ? `<p class="portal-notice" role="status" data-portal-notice>${escapeHtml(input.notice)}</p>`
      : '';

  const tabsHtml = PORTAL_TABS.map((item) => {
    const current = item === tab ? ' aria-current="page"' : '';
    return `<a class="portal-tab" href="/account?tab=${item}"${current} data-portal-tab="${item}">${escapeHtml(TAB_TITLES[item])}</a>`;
  }).join('');

  const panels: string[] = [];

  if (tab === 'profile') {
    const recoveryEmail = getPortalRecoveryEmail(deps.dataDir, account.id);
    const initials = escapeHtml(initialsFor(account.displayName, account.email));
    const avatarPreview =
      avatarRev > 0
        ? `<img class="avatar-img" src="/oidc/avatar/${accountIdEncoded}?v=${encodeURIComponent(String(avatarRev))}" alt="Profile photo" width="96" height="96">`
        : `<span class="avatar-fallback" aria-hidden="true">${initials}</span>`;
    panels.push(`<section class="panel" data-portal-panel="profile">
<h2>Profile</h2>
<p class="muted">Your QuantID identity across Quantrinity apps.</p>
<div class="avatar-row">
${avatarPreview}
<div class="actions">
<form method="post" action="/oidc/account/api/avatar" enctype="multipart/form-data" class="form-stack" data-portal-form="avatar">
${csrfHidden}
<div class="field"><label for="avatar-file">Profile photo</label><input id="avatar-file" type="file" name="avatar" accept="image/png,image/jpeg,image/webp" required><span class="meta-line">PNG, JPEG or WebP, up to 1 MB.</span></div>
<button type="submit" class="${BUTTON_CLASS} btn-primary">Upload photo</button>
</form>
<form method="post" action="/oidc/account/api/avatar/remove" data-portal-form="avatar-remove">
${csrfHidden}
<button type="submit" class="${BUTTON_CLASS} btn-secondary" aria-label="Remove profile photo">Remove photo</button>
</form>
</div>
</div>
<hr class="section-divider">
<h3>Account details</h3>
<dl class="kv">
<dt>Display name</dt><dd>${escapeHtml(account.displayName)}</dd>
<dt>Email</dt><dd>${escapeHtml(account.email)}</dd>
<dt>Handle</dt><dd>@${escapeHtml(account.handle)}</dd>
</dl>
<h3>Display name</h3>
<form method="post" action="/oidc/account/api/profile" class="form-stack" data-portal-form="display-name">
${csrfHidden}
<div class="field"><label for="profile-display-name">Display name</label><input id="profile-display-name" name="displayName" type="text" value="${escapeHtml(account.displayName)}" maxlength="80" autocomplete="name" required></div>
<button type="submit" class="${BUTTON_CLASS} btn-primary">Save display name</button>
</form>
<hr class="section-divider">
<h3>Recovery email</h3>
<p class="muted">Used to recover your account if you lose access to your sign-in methods. Never shown to apps.</p>
<form method="post" action="/oidc/account/api/profile" class="form-stack" data-portal-form="recovery-email">
${csrfHidden}
<div class="field"><label for="profile-recovery-email">Recovery email</label><input id="profile-recovery-email" name="recoveryEmail" type="email" value="${escapeHtml(recoveryEmail ?? '')}" maxlength="254" autocomplete="email" placeholder="you@example.com"></div>
<button type="submit" class="${BUTTON_CLASS} btn-primary">Save recovery email</button>
</form>
</section>`);
  }

  if (tab === 'security') {
    let totpEnabled = false;
    let remaining = 0;
    try {
      totpEnabled = deps.totp.isEnabled(account.id);
      remaining = deps.totp.remainingRecoveryCodes(account.id);
    } catch {
      totpEnabled = false;
      remaining = 0;
    }

    let passkeyList: PortalPasskey[] = [];
    try {
      passkeyList = deps.listPasskeys(account.id);
    } catch {
      passkeyList = [];
    }
    const passkeysHtml =
      passkeyList.length === 0
        ? '<p class="muted">No passkeys registered yet.</p>'
        : `<ul class="list" data-portal="passkeys">${passkeyList
            .map((passkey) => {
              const idEncoded = encodeURIComponent(passkey.id);
              const name = escapeHtml(passkey.name);
              const created = escapeHtml(formatTimestamp(passkey.createdAt));
              const lastUsed = passkey.lastUsedAt ? `Last used ${escapeHtml(formatTimestamp(passkey.lastUsedAt))}` : 'Not used yet';
              return `<li class="list-item" data-passkey-id="${escapeHtml(passkey.id)}">
<div class="list-item-head"><span class="list-item-title">${name}</span><span class="badge">Passkey</span></div>
<div class="list-item-sub">Added ${created} · ${lastUsed}</div>
<div class="actions" style="margin-top:10px">
<form method="post" action="/oidc/account/api/passkeys/${idEncoded}/rename" class="inline-form" data-portal-form="passkey-rename">
${csrfHidden}
<label class="muted" for="passkey-name-${escapeHtml(passkey.id)}">Name</label>
<input id="passkey-name-${escapeHtml(passkey.id)}" name="name" type="text" value="${name}" maxlength="64" required aria-label="Passkey name" style="max-width:200px">
<button type="submit" class="${BUTTON_CLASS} btn-secondary">Rename</button>
</form>
<form method="post" action="/oidc/account/api/passkeys/${idEncoded}/delete" class="inline-form" data-portal-form="passkey-delete">
${csrfHidden}
<button type="submit" class="${BUTTON_CLASS} btn-danger" aria-label="Delete passkey ${name}">Delete</button>
</form>
</div>
</li>`;
            })
            .join('')}</ul>`;

    const recoveryPanel =
      Array.isArray(input.recoveryCodes) && input.recoveryCodes.length > 0
        ? `<div class="panel" data-portal="recovery-codes">
<h2>Save your recovery codes</h2>
<p>These single-use recovery codes are shown <strong>only once</strong>. Store them somewhere safe. Each code can be used one time to sign in or disable two-factor authentication if you lose your authenticator.</p>
<ul class="recovery-list">${input.recoveryCodes.map((code) => `<li><code>${escapeHtml(code)}</code></li>`).join('')}</ul>
<p class="meta-line">They will not be shown again.</p>
</div>`
        : '';

    let totpHtml = '';
    if (totpEnabled) {
      totpHtml = `<p><span class="badge badge-on">Enabled</span> Authenticator app two-factor authentication is on. ${remaining} of 10 recovery codes remaining.</p>
<div class="actions">
<form method="post" action="/oidc/account/api/totp/recovery-codes" data-portal-form="totp-recovery-codes">
${csrfHidden}
<button type="submit" class="${BUTTON_CLASS} btn-secondary">Regenerate recovery codes</button>
</form>
</div>
<hr class="section-divider">
<h3>Disable authenticator</h3>
<p class="muted">Enter a current 6-digit authenticator code or an unused recovery code to turn off two-factor authentication.</p>
<form method="post" action="/oidc/account/api/totp/disable" class="form-stack" data-portal-form="totp-disable">
${csrfHidden}
<div class="field"><label for="totp-disable-code">Authenticator or recovery code</label><input id="totp-disable-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="32" required></div>
<button type="submit" class="${BUTTON_CLASS} btn-danger">Disable authenticator</button>
</form>`;
    } else {
      const setupPanel = input.totpSetup
        ? `<div class="list-item" data-portal="totp-setup">
<h3>Set up authenticator</h3>
<p>Scan this QR code with your authenticator app (Google Authenticator, 1Password, Aegis, etc.), then enter the 6-digit code it shows.</p>
<div class="qr-wrap">${input.totpSetup.qrSvg}</div>
<p class="setup-secret">Can&#39;t scan? Enter this manual setup key: <code data-portal="totp-secret">${escapeHtml(input.totpSetup.secret)}</code></p>
</div>`
        : '';
      totpHtml = `<p><span class="badge badge-off">Off</span> Add a 6-digit code from an authenticator app when you sign in.</p>
${setupPanel}
<div class="actions">
<form method="post" action="/oidc/account/api/totp/begin" data-portal-form="totp-begin">
${csrfHidden}
<button type="submit" class="${BUTTON_CLASS} btn-primary">Set up authenticator</button>
</form>
</div>
<hr class="section-divider">
<h3>Confirm enrollment code</h3>
<form method="post" action="/oidc/account/api/totp/confirm" class="form-stack" data-portal-form="totp-confirm">
${csrfHidden}
<div class="field"><label for="totp-confirm-code">6-digit code from your authenticator app</label><input id="totp-confirm-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,9}" maxlength="16" required></div>
<button type="submit" class="${BUTTON_CLASS} btn-primary">Confirm and enable</button>
</form>`;
    }

    const activity = mergedActivity(account.id, deps);
    panels.push(`${recoveryPanel}<section class="panel" data-portal-panel="security">
<h2>Security</h2>
<p class="muted">Manage how you sign in to QuantID.</p>
<h3>Passkeys</h3>
${passkeysHtml}
<hr class="section-divider">
<h3>Authenticator two-factor authentication</h3>
${totpHtml}
<hr class="section-divider">
<h3>Password</h3>
<form method="post" action="/oidc/account/api/password" class="form-stack" data-portal-form="password">
${csrfHidden}
<div class="field"><label for="password-current">Current password</label><input id="password-current" name="currentPassword" type="password" autocomplete="current-password" required></div>
<div class="field"><label for="password-new">New password</label><input id="password-new" name="newPassword" type="password" autocomplete="new-password" required></div>
<div class="field"><label for="password-confirm">Confirm new password</label><input id="password-confirm" name="confirmPassword" type="password" autocomplete="new-password" required></div>
<button type="submit" class="${BUTTON_CLASS} btn-primary">Change password</button>
</form>
<hr class="section-divider">
<h3>Recent security activity</h3>
${renderActivityList(activity)}
</section>`);
  }

  if (tab === 'devices') {
    let sessions: PortalSession[] = [];
    try {
      sessions = deps.listSessions(account.id);
    } catch {
      sessions = [];
    }
    const sessionsHtml =
      sessions.length === 0
        ? '<p class="muted">No active sessions.</p>'
        : `<ul class="list" data-portal="sessions">${sessions
            .map((session) => {
              const idEncoded = encodeURIComponent(session.id);
              const currentBadge = session.current ? '<span class="badge badge-current">Current device</span>' : '';
              const kindBadge = `<span class="badge">${session.kind === 'app' ? 'App' : 'Browser'}</span>`;
              const seen = session.lastSeenAt ? `Last seen ${escapeHtml(formatTimestamp(session.lastSeenAt))}` : 'Not seen recently';
              return `<li class="list-item" data-session-id="${escapeHtml(session.id)}">
<div class="list-item-head"><span class="list-item-title">${escapeHtml(session.label || 'Session')}</span><span>${currentBadge} ${kindBadge}</span></div>
<div class="list-item-sub">Signed in ${escapeHtml(formatTimestamp(session.createdAt))} · ${seen}</div>
<div class="actions" style="margin-top:10px">
<form method="post" action="/oidc/account/api/sessions/${idEncoded}/revoke" data-portal-form="session-revoke">
${csrfHidden}
<button type="submit" class="${BUTTON_CLASS} btn-secondary" aria-label="Revoke session ${escapeHtml(session.label || session.id)}">Revoke</button>
</form>
</div>
</li>`;
            })
            .join('')}</ul>`;
    panels.push(`<section class="panel" data-portal-panel="devices">
<h2>Devices &amp; Sessions</h2>
<p class="muted">Browsers and apps currently signed in to your QuantID account.</p>
${sessionsHtml}
<hr class="section-divider">
<h3>Sign out everywhere</h3>
<p class="muted">Ends every QuantID session, revokes active sign-in sessions, and signs this browser out too.</p>
<form method="post" action="/oidc/account/api/sessions/sign-out-everywhere" data-portal-form="sign-out-everywhere">
${csrfHidden}
<button type="submit" class="${BUTTON_CLASS} btn-danger-solid">Sign out everywhere</button>
</form>
</section>`);
  }

  if (tab === 'apps') {
    let grants: PortalGrant[] = [];
    try {
      grants = deps.listGrants(account.id);
    } catch {
      grants = [];
    }
    const grantsHtml =
      grants.length === 0
        ? '<p class="muted">No connected apps yet.</p>'
        : `<ul class="list" data-portal="grants">${grants
            .map((grant) => {
              const clientIdEncoded = encodeURIComponent(grant.clientId);
              const scopes = Array.isArray(grant.scopes) ? grant.scopes : [];
              const resourceScopes = Array.isArray(grant.resourceScopes) ? grant.resourceScopes : [];
              const scopeList =
                scopes.length > 0
                  ? `<ul class="scope-list">${scopes.map((scope) => `<li><code class="scope-code">${escapeHtml(scope)}</code></li>`).join('')}</ul>`
                  : '<p class="meta-line">No scopes requested.</p>';
              const resourceList =
                resourceScopes.length > 0
                  ? `<p class="meta-line">Resource scopes: ${resourceScopes.map((scope) => `<code class="scope-code">${escapeHtml(scope)}</code>`).join(' ')}</p>`
                  : '';
              const grantedAt = grant.grantedAt ? `<div class="list-item-sub">Granted ${escapeHtml(formatTimestamp(grant.grantedAt))}</div>` : '';
              return `<li class="list-item" data-grant-client-id="${escapeHtml(grant.clientId)}">
<div class="list-item-head"><span class="list-item-title">${escapeHtml(grant.clientName || grant.clientId)}</span><span class="badge">Connected</span></div>
<div class="list-item-sub">Client ID: <code class="scope-code">${escapeHtml(grant.clientId)}</code></div>
${grantedAt}
<div class="meta-line" style="margin-top:8px">Granted scopes:</div>
${scopeList}
${resourceList}
<div class="actions" style="margin-top:10px">
<form method="post" action="/oidc/account/api/grants/${clientIdEncoded}/revoke" data-portal-form="grant-revoke">
${csrfHidden}
<button type="submit" class="${BUTTON_CLASS} btn-danger" aria-label="Revoke access for ${escapeHtml(grant.clientName || grant.clientId)}">Revoke Access</button>
</form>
</div>
</li>`;
            })
            .join('')}</ul>`;
    panels.push(`<section class="panel" data-portal-panel="apps">
<h2>Connected Apps</h2>
<p class="muted">Apps you have allowed to use your QuantID account. Revoking access removes their tokens and grants.</p>
${grantsHtml}
</section>`);
  }

  const title = `${TAB_TITLES[tab]} · QuantID`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#0B0D12">
<meta name="description" content="Manage your QuantID account profile, security, devices and connected apps.">
<title>${escapeHtml(title)}</title>
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>${PORTAL_CSS}</style>
</head>
<body>
<main class="portal-shell" data-quantid="account-portal" data-portal-tab-active="${escapeHtml(tab)}">
<header class="portal-topbar">
<div class="portal-brand">
${QUANTID_MARK_SVG}
<div><div class="portal-brand-name">QuantID</div><div class="portal-brand-sub">Account</div></div>
</div>
<div class="portal-account"><strong>${escapeHtml(account.displayName)}</strong>${escapeHtml(account.email)} · @${escapeHtml(account.handle)}</div>
</header>
<nav class="portal-tabs" aria-label="Account settings">${tabsHtml}</nav>
${banner}
${panels.join('\n')}
<footer class="portal-footer" aria-label="Legal and help">
<span>Protected by QuantID SSO (PKCE)</span>
<span aria-hidden="true">&middot;</span>
<a href="mailto:support@quantmail.in">Help</a>
<span aria-hidden="true">&middot;</span>
<a href="https://quantmail.in/privacy">Privacy</a>
<span aria-hidden="true">&middot;</span>
<a href="https://quantmail.in/terms">Terms</a>
</footer>
</main>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Request handling
// ---------------------------------------------------------------------------

const API_PREFIX = '/oidc/account/api/';
const AVATAR_PREFIX = '/oidc/avatar/';

export async function handleAccountPortalRequest(
  req: IncomingMessage,
  res: ServerResponse,
  rawPath: string,
  deps: AccountPortalDeps,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const queryPart = rawPath.indexOf('?');
  let path = queryPart >= 0 ? rawPath.slice(0, queryPart) : rawPath;
  if (!path) {
    try {
      path = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      path = '/';
    }
  }
  const query = parseRequestQuery(req, rawPath);

  try {
    // ---- GET /account and /account/ -------------------------------------
    if (path === '/account' || path === '/account/') {
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        sendText(res, 405, 'Method not allowed');
        return true;
      }
      const account = deps.resolveAccount(req);
      if (!account) {
        redirectSignIn(req, res, deps);
        return true;
      }
      const tabParam = query.get('tab') ?? '';
      const tab: AccountPortalTab = (PORTAL_TABS as readonly string[]).includes(tabParam)
        ? (tabParam as AccountPortalTab)
        : 'profile';
      const noticeCode = query.get('notice');
      const errorCode = query.get('error');
      const notice = noticeCode ? NOTICE_MESSAGES[noticeCode] : undefined;
      const error = errorCode ? ERROR_MESSAGES[errorCode] : undefined;
      const csrfToken = portalCsrfToken(deps.csrfSecret, account.id);
      const avatarRev = readAvatar(deps.dataDir, account.id)?.rev ?? 0;
      const html = renderAccountPortalPage({
        account,
        tab,
        deps,
        csrfToken,
        avatarRev,
        ...(notice ? { notice } : {}),
        ...(error ? { error } : {}),
      });
      sendHtml(req, res, 200, html);
      return true;
    }

    // ---- GET|HEAD /oidc/avatar/<sub> ------------------------------------
    if (path.startsWith(AVATAR_PREFIX)) {
      const subRaw = path.slice(AVATAR_PREFIX.length);
      if (!subRaw || subRaw.includes('/')) {
        sendText(res, 404, 'Not found');
        return true;
      }
      const sub = safeDecode(subRaw);
      if (!sub || !SUB_PATTERN.test(sub)) {
        sendText(res, 404, 'Not found');
        return true;
      }
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        sendText(res, 405, 'Method not allowed');
        return true;
      }
      const avatar = readAvatar(deps.dataDir, sub);
      if (!avatar) {
        res.setHeader('Cache-Control', 'no-store');
        sendText(res, 404, 'Not found');
        return true;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', avatar.contentType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Content-Length', String(avatar.bytes.length));
      if (method === 'HEAD') {
        res.end();
        return true;
      }
      res.end(avatar.bytes);
      return true;
    }

    // ---- POST /oidc/account/api/... -------------------------------------
    if (path.startsWith(API_PREFIX)) {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendText(res, 405, 'Method not allowed');
        return true;
      }
      const account = deps.resolveAccount(req);
      if (!account) {
        redirectSignIn(req, res, deps);
        return true;
      }
      if (!isSameOriginRequest(req, deps)) {
        sendText(res, 403, 'Forbidden');
        return true;
      }
      const action = path.slice(API_PREFIX.length);
      const form = await parseFormRequest(req);
      const expectedCsrf = portalCsrfToken(deps.csrfSecret, account.id);
      const headerCsrf = headerValue(req, 'x-quantid-csrf');
      const providedCsrf = headerCsrf !== null && headerCsrf !== '' ? headerCsrf : (form.fields.get('csrf') ?? '');
      if (!providedCsrf || !timingSafeStringEqual(providedCsrf, expectedCsrf)) {
        sendText(res, 403, 'Forbidden');
        return true;
      }

      const renderPage = (
        tab: AccountPortalTab,
        status: number,
        extras: {
          notice?: string;
          error?: string;
          totpSetup?: { secret: string; otpauthUri: string; qrSvg: string } | null;
          recoveryCodes?: string[] | null;
        } = {},
      ): void => {
        const csrfToken = portalCsrfToken(deps.csrfSecret, account.id);
        const avatarRev = readAvatar(deps.dataDir, account.id)?.rev ?? 0;
        const html = renderAccountPortalPage({
          account,
          tab,
          deps,
          csrfToken,
          avatarRev,
          ...extras,
        });
        sendHtml(req, res, status, html);
      };

      // ---- Profile updates ----------------------------------------------
      if (action === 'profile') {
        let errorCode: string | null = null;
        if (form.fields.has('displayName')) {
          const displayName = (form.fields.get('displayName') ?? '').trim();
          if (displayName.length === 0 || displayName.length > 80) {
            errorCode = 'display_name';
          } else {
            const result = deps.updateDisplayName(account.id, displayName);
            if (!result.ok) errorCode = 'display_name';
          }
        }
        if (!errorCode && form.fields.has('recoveryEmail')) {
          const rawEmail = (form.fields.get('recoveryEmail') ?? '').trim();
          if (rawEmail === '') {
            setPortalRecoveryEmail(deps.dataDir, account.id, null);
          } else if (rawEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
            errorCode = 'recovery_email';
          } else {
            setPortalRecoveryEmail(deps.dataDir, account.id, rawEmail);
          }
        }
        if (errorCode) {
          redirectBack(res, 'profile', 'error', errorCode);
          return true;
        }
        recordPortalActivity(deps.dataDir, account.id, 'Profile updated', req);
        redirectBack(res, 'profile', 'notice', 'profile_saved');
        return true;
      }

      if (action === 'avatar') {
        const file = form.files.get('avatar');
        if (!file || file.bytes.length === 0) {
          redirectBack(res, 'profile', 'error', 'avatar_invalid');
          return true;
        }
        const saved = saveAvatar(deps.dataDir, account.id, file.bytes, file.contentType);
        if (!saved.ok) {
          const code = saved.status === 413 ? 'avatar_too_large' : saved.status >= 500 ? 'avatar_failed' : 'avatar_invalid';
          redirectBack(res, 'profile', 'error', code);
          return true;
        }
        recordPortalActivity(deps.dataDir, account.id, 'Profile photo updated', req);
        redirectBack(res, 'profile', 'notice', 'avatar_saved');
        return true;
      }

      if (action === 'avatar/remove') {
        removeAvatar(deps.dataDir, account.id);
        recordPortalActivity(deps.dataDir, account.id, 'Profile photo removed', req);
        redirectBack(res, 'profile', 'notice', 'avatar_removed');
        return true;
      }

      // ---- Authenticator 2FA --------------------------------------------
      if (action === 'totp/begin') {
        let enabled = false;
        try {
          enabled = deps.totp.isEnabled(account.id);
        } catch {
          enabled = false;
        }
        if (enabled) {
          redirectBack(res, 'security', 'error', 'totp_already_enabled');
          return true;
        }
        const setup = deps.totp.beginEnrollment(account.id, account.email);
        recordPortalActivity(deps.dataDir, account.id, 'Authenticator enrollment started', req);
        renderPage('security', 200, { totpSetup: setup });
        return true;
      }

      if (action === 'totp/confirm') {
        const code = (form.fields.get('code') ?? '').trim();
        const errorText = 'That code was not valid. Enter a new 6-digit code from your authenticator app, or restart setup.';
        if (!code) {
          renderPage('security', 400, {
            error: 'Enter the 6-digit code shown by your authenticator app.',
          });
          return true;
        }
        const result = deps.totp.confirmEnrollment(account.id, code);
        if (!result.ok) {
          const missingPending = /no pending/i.test(result.error);
          if (missingPending) {
            renderPage('security', 400, {
              error: 'Authenticator setup has not been started. Start setup to get a new QR code.',
            });
          } else {
            renderPage('security', 401, { error: errorText });
          }
          return true;
        }
        recordPortalActivity(deps.dataDir, account.id, 'Authenticator enabled', req);
        renderPage('security', 200, {
          notice: NOTICE_MESSAGES['totp_enabled'] ?? 'Authenticator two-factor authentication enabled.',
          recoveryCodes: result.recoveryCodes,
        });
        return true;
      }

      if (action === 'totp/disable') {
        const code = (form.fields.get('code') ?? '').trim();
        let valid = false;
        if (code) {
          try {
            valid = deps.totp.verifyCode(account.id, code) || deps.totp.verifyRecoveryCode(account.id, code);
          } catch {
            valid = false;
          }
        }
        if (!valid) {
          redirectBack(res, 'security', 'error', 'totp_invalid');
          return true;
        }
        deps.totp.disable(account.id);
        recordPortalActivity(deps.dataDir, account.id, 'Authenticator disabled', req);
        redirectBack(res, 'security', 'notice', 'totp_disabled');
        return true;
      }

      if (action === 'totp/recovery-codes') {
        let enabled = false;
        try {
          enabled = deps.totp.isEnabled(account.id);
        } catch {
          enabled = false;
        }
        if (!enabled) {
          redirectBack(res, 'security', 'error', 'totp_not_enabled');
          return true;
        }
        const codes = deps.totp.regenerateRecoveryCodes(account.id);
        if (!codes || codes.length === 0) {
          redirectBack(res, 'security', 'error', 'totp_not_enabled');
          return true;
        }
        recordPortalActivity(deps.dataDir, account.id, 'Recovery codes regenerated', req);
        renderPage('security', 200, {
          notice: NOTICE_MESSAGES['recovery_codes_regenerated'],
          recoveryCodes: codes,
        });
        return true;
      }

      // ---- Password -----------------------------------------------------
      if (action === 'password') {
        const currentPassword = form.fields.get('currentPassword') ?? '';
        const newPassword = form.fields.get('newPassword') ?? '';
        const confirmPassword = form.fields.get('confirmPassword') ?? '';
        if (!currentPassword || !newPassword) {
          redirectBack(res, 'security', 'error', 'password_invalid');
          return true;
        }
        if (newPassword !== confirmPassword) {
          redirectBack(res, 'security', 'error', 'password_mismatch');
          return true;
        }
        const result = await deps.changePassword(account.id, currentPassword, newPassword);
        if (!result.ok) {
          redirectBack(res, 'security', 'error', 'password_failed');
          return true;
        }
        recordPortalActivity(deps.dataDir, account.id, 'Password changed', req);
        redirectBack(res, 'security', 'notice', 'password_changed');
        return true;
      }

      // ---- Passkeys -----------------------------------------------------
      const passkeyRename = /^passkeys\/([^/]+)\/rename$/.exec(action);
      if (passkeyRename) {
        const credentialId = safeDecode(passkeyRename[1] ?? '');
        if (!credentialId) {
          sendText(res, 400, 'Invalid passkey id');
          return true;
        }
        const name = (form.fields.get('name') ?? '').trim();
        if (!name || name.length > 64) {
          redirectBack(res, 'security', 'error', 'passkey_name');
          return true;
        }
        if (!deps.renamePasskey(account.id, credentialId, name)) {
          redirectBack(res, 'security', 'error', 'passkey_not_found');
          return true;
        }
        recordPortalActivity(deps.dataDir, account.id, 'Passkey renamed', req);
        redirectBack(res, 'security', 'notice', 'passkey_renamed');
        return true;
      }

      const passkeyDelete = /^passkeys\/([^/]+)\/delete$/.exec(action);
      if (passkeyDelete) {
        const credentialId = safeDecode(passkeyDelete[1] ?? '');
        if (!credentialId) {
          sendText(res, 400, 'Invalid passkey id');
          return true;
        }
        if (!deps.deletePasskey(account.id, credentialId)) {
          redirectBack(res, 'security', 'error', 'passkey_not_found');
          return true;
        }
        recordPortalActivity(deps.dataDir, account.id, 'Passkey removed', req);
        redirectBack(res, 'security', 'notice', 'passkey_deleted');
        return true;
      }

      // ---- Sessions -----------------------------------------------------
      if (action === 'sessions/sign-out-everywhere') {
        const result = await deps.signOutEverywhere(account.id);
        const revoked = Number.isFinite(result?.revoked) ? Math.max(0, Math.floor(result.revoked)) : 0;
        recordPortalActivity(
          deps.dataDir,
          account.id,
          `Signed out everywhere (${revoked} ${revoked === 1 ? 'session' : 'sessions'} revoked)`,
          req,
        );
        redirectBack(res, 'devices', 'notice', 'signed_out_everywhere');
        return true;
      }

      const sessionRevoke = /^sessions\/([^/]+)\/revoke$/.exec(action);
      if (sessionRevoke) {
        const sessionId = safeDecode(sessionRevoke[1] ?? '');
        if (!sessionId) {
          sendText(res, 400, 'Invalid session id');
          return true;
        }
        if (!deps.revokeSession(account.id, sessionId)) {
          redirectBack(res, 'devices', 'error', 'session_not_found');
          return true;
        }
        recordPortalActivity(deps.dataDir, account.id, 'Session revoked', req);
        redirectBack(res, 'devices', 'notice', 'session_revoked');
        return true;
      }

      // ---- Connected apps ------------------------------------------------
      const grantRevoke = /^grants\/([^/]+)\/revoke$/.exec(action);
      if (grantRevoke) {
        const clientId = safeDecode(grantRevoke[1] ?? '');
        if (!clientId) {
          sendText(res, 400, 'Invalid client id');
          return true;
        }
        const revoked = await deps.revokeGrant(account.id, clientId);
        if (!revoked) {
          redirectBack(res, 'apps', 'error', 'grant_not_found');
          return true;
        }
        recordPortalActivity(deps.dataDir, account.id, `App access revoked: ${clientId}`, req);
        redirectBack(res, 'apps', 'notice', 'grant_revoked');
        return true;
      }

      sendText(res, 404, 'Not found');
      return true;
    }

    return false;
  } catch (error) {
    if (res.headersSent) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
      return true;
    }
    if (error instanceof PortalHttpError) {
      if (error.status === 405) res.setHeader('Allow', 'POST');
      sendText(res, error.status, error.message);
      return true;
    }
    console.error('[quant-id] account portal request failed', error);
    sendText(res, 500, 'Something went wrong');
    return true;
  }
}
