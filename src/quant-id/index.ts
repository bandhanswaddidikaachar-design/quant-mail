/**
 * QuantID entry point, loaded lazily by server.ts on the first /oidc or /account request so
 * oidc-provider (and Koa) are never loaded while the feature flag is off.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import type Provider from 'oidc-provider';

import {
  handleAccountPortalRequest,
  readAvatar,
  recordPortalActivity,
  type AccountPortalDeps,
  type PortalActivity,
  type PortalGrant,
  type PortalPasskey,
  type PortalSession,
} from './account-portal.js';
import { openQuantIdDatabase, revokeAccountEverywhere, revokeGrantEverywhere } from './adapter.js';
import {
  markAccountSignedOut,
  readAccountsCookie,
  readSignedOutCookie,
  upsertRememberedAccount,
  writeSignedOutCookie,
  writeAccountsCookie,
  type RememberedAccount,
} from './chooser.js';
import type {
  QuantIdAccount,
  QuantIdAccountPort,
  QuantIdAvatarInfo,
  QuantIdCodeExchangeInput,
  QuantIdCodeExchangeResult,
  QuantIdHandler,
  QuantIdResolvedConfig,
} from './config.js';
import { isQuantIdAssetPath, QUANT_ID_MOUNT, QUANTMAIL_API_RESOURCE, QUANTY_MAIL_CLIENT_ID } from './config.js';
import { sendQuantIdAsset } from './icons.js';
import {
  appendSetCookie,
  clearPendingTotp,
  escapeHtml,
  handleInteractionRequest,
  markRememberedSignedOutCookie,
  sendInteractionScript,
  sendPasskeyScript,
  sendStandaloneQuantIdPage,
  setRememberedAccountCookie,
  type QuantIdInteractionDeps,
  type QuantIdPendingTotp,
  type QuantIdPendingTotpMap,
} from './interactions.js';
import { loadOrCreateSigningKeys, type QuantIdPrivateJwk } from './keystore.js';
import { createQuantIdProviderFactory } from './provider.js';
import { clientIp, createLoginThrottle } from './rate-limit.js';
import { TotpStore } from './totp.js';

const INTERACTION_PREFIX = `${QUANT_ID_MOUNT}/interaction/`;
const PASSKEY_SCRIPT_PATH = `${QUANT_ID_MOUNT}/passkey.js`;
const INTERACTION_SCRIPT_PATH = `${QUANT_ID_MOUNT}/interaction.js`;
const HOST_PATTERN = /^(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;
const MAX_DERIVED_ISSUERS = 16;
const SSO_COOKIE_NAME = 'qid_sso';
const SSO_MAX_AGE_SECONDS = 14 * 24 * 60 * 60;
const SESSION_TTL_SECONDS = 14 * 24 * 60 * 60;
const SESSION_COOKIE_NAME = '_session';
const SESSION_COOKIE_SIG_NAME = '_session.sig';
const STANDALONE_PENDING_TTL_MS = 5 * 60 * 1000;
const STANDALONE_MAX_FAILURES = 5;
const MAX_FORM_BYTES = 16 * 1024;
const DAY_SECONDS = 24 * 60 * 60;

type ProviderCallback = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

interface ProviderEntry {
  provider: Provider;
  callback: ProviderCallback;
}

const CLOCK_SKEW_SECONDS = 60;

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function parseJsonBase64Url(segment: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function verifyQuantIdToken(
  idToken: string,
  expected: { issuer: string; clientId: string; nonce: string; nowSeconds?: number },
  keys: readonly QuantIdPrivateJwk[],
): { ok: true; sub: string } | { ok: false; reason: string } {
  const parts = idToken.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed_jwt' };
  const [headerPart, payloadPart, sigPart] = parts as [string, string, string];
  if (!headerPart || !payloadPart || !sigPart) return { ok: false, reason: 'malformed_jwt' };

  const header = parseJsonBase64Url(headerPart);
  if (!header || header['alg'] !== 'ES256' || typeof header['kid'] !== 'string') {
    return { ok: false, reason: 'invalid_header' };
  }

  const signingKey = keys.find((k) => k.kid === header['kid']);
  if (!signingKey) return { ok: false, reason: 'unknown_kid' };

  const publicKey = createPublicKey({
    key: { kty: signingKey.kty, crv: signingKey.crv, x: signingKey.x, y: signingKey.y },
    format: 'jwk',
  });
  const sigOk = verify(
    'sha256',
    Buffer.from(`${headerPart}.${payloadPart}`, 'ascii'),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(sigPart, 'base64url'),
  );
  if (!sigOk) return { ok: false, reason: 'invalid_signature' };

  const payload = parseJsonBase64Url(payloadPart);
  if (!payload) return { ok: false, reason: 'invalid_payload' };

  if (payload['iss'] !== expected.issuer) return { ok: false, reason: 'iss_mismatch' };

  const aud = payload['aud'];
  const audList = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud : [];
  if (!audList.includes(expected.clientId)) return { ok: false, reason: 'aud_mismatch' };
  if (payload['azp'] !== undefined && payload['azp'] !== expected.clientId) {
    return { ok: false, reason: 'azp_mismatch' };
  }
  if (audList.length > 1 && payload['azp'] !== expected.clientId) {
    return { ok: false, reason: 'missing_azp' };
  }

  const nowSec = expected.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (typeof payload['exp'] !== 'number' || payload['exp'] <= nowSec - CLOCK_SKEW_SECONDS) {
    return { ok: false, reason: 'token_expired' };
  }
  if (typeof payload['iat'] !== 'number' || payload['iat'] > nowSec + CLOCK_SKEW_SECONDS) {
    return { ok: false, reason: 'token_iat_future' };
  }

  if (typeof payload['nonce'] !== 'string' || !timingSafeStringEqual(payload['nonce'], expected.nonce)) {
    return { ok: false, reason: 'nonce_mismatch' };
  }

  const sub = payload['sub'];
  if (typeof sub !== 'string' || sub.length === 0) return { ok: false, reason: 'missing_sub' };
  return { ok: true, sub };
}

/**
 * Invoke the oidc-provider token endpoint in-process so mobile session redemption never
 * hairpins through Caddy or triggers external per-IP throttles on the VM's own address.
 */
async function invokeInProcessTokenEndpoint(
  callback: ProviderCallback,
  issuer: string,
  trustProxy: boolean,
  formBody: string,
): Promise<{ status: number; body: string }> {
  const parsedIssuer = new URL(issuer);
  const bodyBuf = Buffer.from(formBody, 'utf8');
  const isHttps = parsedIssuer.protocol === 'https:';

  const reqStream = Readable.from([bodyBuf]);
  const syntheticReq = Object.assign(reqStream, {
    method: 'POST',
    url: '/token',
    originalUrl: `${QUANT_ID_MOUNT}/token`,
    httpVersion: '1.1',
    httpVersionMajor: 1,
    httpVersionMinor: 1,
    headers: {
      host: parsedIssuer.host,
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': String(bodyBuf.length),
      accept: 'application/json',
      ...(trustProxy && isHttps ? { 'x-forwarded-proto': 'https', 'x-forwarded-host': parsedIssuer.host } : {}),
    },
    socket: {
      remoteAddress: '127.0.0.1',
      encrypted: isHttps,
    },
    connection: {
      remoteAddress: '127.0.0.1',
      encrypted: isHttps,
    },
  }) as unknown as IncomingMessage;

  const responseHeaders = new Map<string, number | string | readonly string[]>();
  const chunks: Buffer[] = [];
  let statusCode = 200;
  let headersSent = false;
  let finished = false;
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  const emit = (event: string, ...args: unknown[]) => {
    const handlers = listeners.get(event);
    if (!handlers) return;
    for (const fn of [...handlers]) fn(...args);
  };

  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const syntheticRes = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    statusMessage: '',
    get headersSent() {
      return headersSent;
    },
    get writableEnded() {
      return finished;
    },
    get writableFinished() {
      return finished;
    },
    setHeader(name: string, value: number | string | readonly string[]) {
      responseHeaders.set(name.toLowerCase(), value);
      return syntheticRes;
    },
    getHeader(name: string) {
      return responseHeaders.get(name.toLowerCase());
    },
    getHeaders() {
      return Object.fromEntries(responseHeaders.entries());
    },
    hasHeader(name: string) {
      return responseHeaders.has(name.toLowerCase());
    },
    removeHeader(name: string) {
      responseHeaders.delete(name.toLowerCase());
    },
    writeHead(code: number, reasonOrHeaders?: unknown, maybeHeaders?: unknown) {
      statusCode = code;
      const hdrs = (typeof reasonOrHeaders === 'object' && reasonOrHeaders !== null
        ? reasonOrHeaders
        : maybeHeaders) as Record<string, number | string | readonly string[]> | undefined;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          responseHeaders.set(k.toLowerCase(), v);
        }
      }
      headersSent = true;
      return syntheticRes;
    },
    flushHeaders() {
      headersSent = true;
    },
    write(chunk: string | Buffer | Uint8Array, encoding?: BufferEncoding) {
      headersSent = true;
      if (typeof chunk === 'string') {
        chunks.push(Buffer.from(chunk, encoding ?? 'utf8'));
      } else {
        chunks.push(Buffer.from(chunk));
      }
      return true;
    },
    end(chunk?: string | Buffer | Uint8Array, encoding?: BufferEncoding) {
      if (chunk !== undefined) {
        if (typeof chunk === 'string') {
          chunks.push(Buffer.from(chunk, encoding ?? 'utf8'));
        } else {
          chunks.push(Buffer.from(chunk));
        }
      }
      headersSent = true;
      if (!finished) {
        finished = true;
        emit('finish');
        emit('close');
        resolveDone();
      }
      return syntheticRes;
    },
    on(event: string, fn: (...args: unknown[]) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
      return syntheticRes;
    },
    once(event: string, fn: (...args: unknown[]) => void) {
      const wrapper = (...args: unknown[]) => {
        syntheticRes.off(event, wrapper);
        fn(...args);
      };
      return syntheticRes.on(event, wrapper);
    },
    off(event: string, fn: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(fn);
      return syntheticRes;
    },
    removeListener(event: string, fn: (...args: unknown[]) => void) {
      return syntheticRes.off(event, fn);
    },
    emit,
  } as unknown as ServerResponse;

  await callback(syntheticReq, syntheticRes);
  await donePromise;
  return { status: statusCode, body: Buffer.concat(chunks).toString('utf8') };
}

function sendText(res: ServerResponse, status: number, message: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(message);
}

interface QuantIdProviderClient {
  backchannelLogoutUri?: string;
  backchannelLogout?: (sub: string, sid?: string) => Promise<void>;
}

interface QuantIdSessionModel {
  id: string;
  accountId?: string;
  loginAccount(details: {
    accountId: string;
    loginTs?: number;
    amr?: string[];
    acr?: string;
    transient?: boolean;
  }): void;
  save(ttl: number): Promise<unknown>;
}

interface QuantIdSessionModelStatic {
  new (payload?: Record<string, unknown>): QuantIdSessionModel;
  find(id: string): Promise<QuantIdSessionModel | undefined>;
}

interface QuantIdProviderModels {
  Session: QuantIdSessionModelStatic;
  Client: { find(clientId: string): Promise<QuantIdProviderClient | undefined> };
}

interface SsoPayload {
  accountId: string;
  iat: number;
  exp: number;
}

type SsoValidation = { ok: true; payload: SsoPayload } | { ok: false; reason: string };

export interface QuantIdSsoCookieOptions {
  cookieKeys?: string[];
  ssoDomain?: string;
  now?: () => number;
  /** Minimum iat (Unix seconds); used to enforce per-account revocation. */
  validAfter?: number;
  /** Override the request Host used to decide whether Domain is attached. */
  host?: string;
}

function parseCookieHeader(header: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (typeof header !== 'string' || header.length === 0) return map;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!map.has(name)) map.set(name, value);
  }
  return map;
}

function signKeygripCookieValue(name: string, value: string, key: string): string {
  return createHmac('sha1', key)
    .update(`${name}=${value}`, 'utf8')
    .digest('base64')
    .replace(/[+/=]/g, (ch) => (ch === '+' ? '-' : ch === '/' ? '_' : ''));
}

function buildCookieHeader(
  name: string,
  value: string,
  options: { maxAge: number; domain?: string; secure?: boolean; httpOnly?: boolean; sameSite?: string; path?: string },
): string {
  let header = `${name}=${value}; Path=${options.path ?? '/'}`;
  if (options.httpOnly !== false) header += '; HttpOnly';
  header += `; SameSite=${options.sameSite ?? 'Lax'}`;
  header += `; Max-Age=${Math.max(0, Math.floor(options.maxAge))}`;
  if (options.secure) header += '; Secure';
  if (options.domain) header += `; Domain=${options.domain}`;
  if (options.maxAge <= 0) header += '; Expires=Thu, 01 Jan 1970 00:00:00 GMT';
  return header;
}

function isSecureRequest(req: IncomingMessage, config: QuantIdResolvedConfig): boolean {
  if (config.issuer?.startsWith('https:') === true) return true;
  if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted === true) return true;
  const forwarded = req.headers['x-forwarded-proto'];
  const proto = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https';
}

function ssoDomainForHost(host: string | undefined, ssoDomain: string): string | undefined {
  if (typeof host !== 'string' || !host) return undefined;
  const normalizedHost = host.trim().toLowerCase().replace(/:\d+$/, '');
  const domain = ssoDomain.trim().toLowerCase();
  if (!normalizedHost || !domain) return undefined;
  if (normalizedHost === domain || normalizedHost.endsWith(`.${domain}`)) return domain;
  return undefined;
}

function requestHost(req: IncomingMessage): string | undefined {
  const raw = req.headers.host;
  return typeof raw === 'string' && raw ? raw : undefined;
}

function ssoSigningKey(options: QuantIdSsoCookieOptions): string {
  const keys =
    options.cookieKeys ??
    (process.env['QUANTID_COOKIE_KEYS'] ?? '')
      .split(',')
      .map((key) => key.trim())
      .filter(Boolean);
  const key = keys[0];
  if (!key) throw new Error('QuantID SSO cookie signing key is not configured');
  return key;
}

/** Set the signed cross-subdomain `qid_sso` cookie on this response. */
export function establishQuantIdSsoSession(
  accountId: string,
  req: IncomingMessage,
  res: ServerResponse,
  options: QuantIdSsoCookieOptions = {},
): void {
  if (
    typeof accountId !== 'string' ||
    accountId.length === 0 ||
    accountId.length > 128 ||
    /[\u0000-\u001f\u007f]/.test(accountId)
  ) {
    return;
  }
  const key = ssoSigningKey(options);
  const nowSec = Math.floor((options.now ?? Date.now)() / 1000);
  const iat = Math.max(nowSec, Math.floor(options.validAfter ?? 0));
  const exp = iat + SSO_MAX_AGE_SECONDS;
  const payloadPart = Buffer.from(JSON.stringify({ accountId, iat, exp } satisfies SsoPayload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', key).update(payloadPart, 'utf8').digest('base64url');
  const domain = ssoDomainForHost(
    options.host ?? requestHost(req),
    options.ssoDomain ?? process.env['QUANTID_SSO_COOKIE_DOMAIN'] ?? 'quantmail.in',
  );
  appendSetCookie(
    res,
    buildCookieHeader(SSO_COOKIE_NAME, `${payloadPart}.${signature}`, {
      maxAge: SSO_MAX_AGE_SECONDS,
      secure: true,
      ...(domain ? { domain } : {}),
    }),
  );
}

/** Expire the cross-subdomain `qid_sso` cookie on this response. */
export function clearQuantIdSsoCookie(
  req: IncomingMessage,
  res: ServerResponse,
  options: Pick<QuantIdSsoCookieOptions, 'ssoDomain' | 'host'> = {},
): void {
  const domain = ssoDomainForHost(
    options.host ?? requestHost(req),
    options.ssoDomain ?? process.env['QUANTID_SSO_COOKIE_DOMAIN'] ?? 'quantmail.in',
  );
  appendSetCookie(
    res,
    buildCookieHeader(SSO_COOKIE_NAME, '', {
      maxAge: 0,
      secure: true,
      ...(domain ? { domain } : {}),
    }),
  );
}

export function parseAndValidateSsoValue(raw: string, key: string, nowSec: number): SsoValidation {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) return { ok: false, reason: 'malformed' };
  const parts = raw.split('.');
  if (parts.length !== 2) return { ok: false, reason: 'malformed' };
  const [payloadPart, signaturePart] = parts as [string, string];
  if (!payloadPart || !signaturePart) return { ok: false, reason: 'malformed' };
  if (!/^[A-Za-z0-9_-]+$/.test(payloadPart) || !/^[A-Za-z0-9_-]+$/.test(signaturePart)) {
    return { ok: false, reason: 'malformed' };
  }
  const expected = createHmac('sha256', key).update(payloadPart, 'utf8').digest('base64url');
  if (expected.length !== signaturePart.length || !timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(signaturePart, 'utf8'))) {
    return { ok: false, reason: 'bad_signature' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'malformed' };
  const record = parsed as Record<string, unknown>;
  const accountId = record['accountId'];
  const iat = record['iat'];
  const exp = record['exp'];
  if (
    typeof accountId !== 'string' ||
    accountId.length === 0 ||
    accountId.length > 128 ||
    /[\u0000-\u001f\u007f]/.test(accountId)
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (
    typeof iat !== 'number' ||
    typeof exp !== 'number' ||
    !Number.isFinite(iat) ||
    !Number.isFinite(exp)
  ) {
    return { ok: false, reason: 'malformed' };
  }
  const iatInt = Math.floor(iat);
  const expInt = Math.floor(exp);
  if (expInt <= nowSec) return { ok: false, reason: 'expired' };
  if (iatInt > nowSec + 60) return { ok: false, reason: 'iat_future' };
  if (expInt <= iatInt || expInt - iatInt > SSO_MAX_AGE_SECONDS + 60) return { ok: false, reason: 'expiry_out_of_range' };
  return { ok: true, payload: { accountId, iat: iatInt, exp: expInt } };
}

function appendProviderSessionCookies(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  config: QuantIdResolvedConfig,
): void {
  const key = config.cookieKeys[0] ?? '';
  if (!key) return;
  const secure = isSecureRequest(req, config);
  const sig = signKeygripCookieValue(SESSION_COOKIE_NAME, sessionId, key);
  appendSetCookie(res, buildCookieHeader(SESSION_COOKIE_NAME, sessionId, { maxAge: SESSION_TTL_SECONDS, secure }));
  appendSetCookie(res, buildCookieHeader(SESSION_COOKIE_SIG_NAME, sig, { maxAge: SESSION_TTL_SECONDS, secure }));
}

function appendProviderSessionClears(req: IncomingMessage, res: ServerResponse, config: QuantIdResolvedConfig): void {
  const secure = isSecureRequest(req, config);
  appendSetCookie(res, buildCookieHeader(SESSION_COOKIE_NAME, '', { maxAge: 0, secure }));
  appendSetCookie(res, buildCookieHeader(SESSION_COOKIE_SIG_NAME, '', { maxAge: 0, secure }));
}

function mergeProviderSessionIntoRequest(req: IncomingMessage, sessionId: string, config: QuantIdResolvedConfig): void {
  const key = config.cookieKeys[0] ?? '';
  if (!key) return;
  const existing = typeof req.headers.cookie === 'string' ? req.headers.cookie : '';
  const kept = existing
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => {
      const eq = part.indexOf('=');
      const name = (eq === -1 ? part : part.slice(0, eq)).trim();
      return name !== SESSION_COOKIE_NAME && name !== SESSION_COOKIE_SIG_NAME;
    });
  const sig = signKeygripCookieValue(SESSION_COOKIE_NAME, sessionId, key);
  kept.push(`${SESSION_COOKIE_NAME}=${sessionId}`, `${SESSION_COOKIE_SIG_NAME}=${sig}`);
  req.headers.cookie = kept.join('; ');
}

function verifyProviderSessionCookieSignature(cookieHeader: string | undefined, config: QuantIdResolvedConfig): string | null {
  const cookies = parseCookieHeader(cookieHeader);
  const sessionId = cookies.get(SESSION_COOKIE_NAME);
  const sig = cookies.get(SESSION_COOKIE_SIG_NAME);
  if (!sessionId || !sig) return null;
  for (const key of config.cookieKeys) {
    if (!key) continue;
    const expected = signKeygripCookieValue(SESSION_COOKIE_NAME, sessionId, key);
    if (expected.length === sig.length && timingSafeStringEqual(expected, sig)) return sessionId;
  }
  return null;
}

function hasValidProviderSessionCookie(
  req: IncomingMessage,
  db: DatabaseSync,
  nowMsValue: number,
  config: QuantIdResolvedConfig,
): boolean {
  return accountIdFromProviderSession(req, db, nowMsValue, config) !== null;
}

function accountIdFromProviderSession(
  req: IncomingMessage,
  db: DatabaseSync,
  nowMsValue: number,
  config: QuantIdResolvedConfig,
): string | null {
  const sessionId = verifyProviderSessionCookieSignature(req.headers.cookie, config);
  if (!sessionId) return null;
  const row = db
    .prepare("SELECT payload, expires_at FROM oidc_models WHERE model = 'Session' AND id = ?")
    .get(sessionId) as { payload?: unknown; expires_at?: unknown } | undefined;
  if (!row) return null;
  if (row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) <= nowMsValue) return null;
  try {
    const payload = JSON.parse(String(row.payload ?? '{}')) as Record<string, unknown>;
    if (typeof payload['exp'] === 'number' && payload['exp'] * 1000 <= nowMsValue) return null;
    const accountId = payload['accountId'];
    return typeof accountId === 'string' && accountId.length > 0 ? accountId : null;
  } catch {
    return null;
  }
}

async function findOrCreateProviderSession(
  provider: Provider,
  accountId: string,
  db: DatabaseSync,
  nowMsValue: number,
): Promise<string | null> {
  const models = provider as unknown as QuantIdProviderModels;
  const rows = db
    .prepare(
      `SELECT id FROM oidc_models
       WHERE model = 'Session'
         AND json_extract(payload, '$.accountId') = ?
         AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY expires_at DESC`,
    )
    .all(accountId, nowMsValue) as Array<{ id?: unknown }>;
  for (const row of rows) {
    const id = typeof row.id === 'string' ? row.id : '';
    if (!id) continue;
    try {
      const existing = await models.Session.find(id);
      if (existing && existing.accountId === accountId && existing.id) return existing.id;
    } catch {
      // try the next row
    }
  }
  if (!models.Session) return null;
  const session = new models.Session();
  if (typeof session.loginAccount !== 'function' || typeof session.save !== 'function') return null;
  session.loginAccount({
    accountId,
    loginTs: Math.floor(nowMsValue / 1000),
    amr: ['pwd'],
    transient: false,
  });
  await session.save(SESSION_TTL_SECONDS);
  return session.id || null;
}

function withAccountDefaults(port: QuantIdAccountPort, dataDir: string): QuantIdAccountPort {
  const defaultAvatar = (accountId: string): QuantIdAvatarInfo | null => {
    try {
      const stored = readAvatar(dataDir, accountId);
      return stored ? { rev: stored.rev, hasAvatar: true } : null;
    } catch {
      return null;
    }
  };
  const effective: QuantIdAccountPort = {
    authenticate: (identifier, password) => port.authenticate(identifier, password),
    accountIdFor: (identifier) => port.accountIdFor(identifier),
    findAccount: (id) => port.findAccount(id),
    groupsForAccount: (accountId) => port.groupsForAccount?.(accountId) ?? [],
    avatarInfo: (accountId) => (port.avatarInfo ? port.avatarInfo(accountId) : defaultAvatar(accountId)),
    updatedAtForAccount: (accountId) => port.updatedAtForAccount?.(accountId),
    updateDisplayName: (accountId, displayName) =>
      port.updateDisplayName?.(accountId, displayName) ?? { ok: false, message: 'Profile updates are unavailable' },
    changePassword: async (accountId, currentPassword, newPassword) =>
      port.changePassword
        ? port.changePassword(accountId, currentPassword, newPassword)
        : { ok: false, message: 'Password change is unavailable' },
    listPasskeys: (accountId) => port.listPasskeys?.(accountId) ?? [],
    renamePasskey: (accountId, credentialId, name) => port.renamePasskey?.(accountId, credentialId, name) ?? false,
    deletePasskey: (accountId, credentialId) => port.deletePasskey?.(accountId, credentialId) ?? false,
    listPortalActivity: (accountId) => port.listPortalActivity?.(accountId) ?? [],
    listBrowserSessions: (accountId) => port.listBrowserSessions?.(accountId) ?? [],
    revokeBrowserSession: (accountId, sessionId) => port.revokeBrowserSession?.(accountId, sessionId) ?? false,
  };
  if (port.createPasskeyLoginOptions) {
    effective.createPasskeyLoginOptions = (req, issuerOrigin) => port.createPasskeyLoginOptions!(req, issuerOrigin);
  }
  if (port.verifyPasskeyLogin) {
    effective.verifyPasskeyLogin = (req, challengeId, credential, issuerOrigin) =>
      port.verifyPasskeyLogin!(req, challengeId, credential, issuerOrigin);
  }
  if (port.revokeAllAuthSessions) {
    effective.revokeAllAuthSessions = (accountId) => port.revokeAllAuthSessions!(accountId);
  }
  return effective;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sanitizeReturnTo(value: string | null | undefined, issuerOrigin: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return '/account';
  if (value.startsWith('//') || value.includes('\\') || /[\r\n]/.test(value)) return '/account';
  try {
    const base = new URL(issuerOrigin);
    const target = new URL(value, base);
    if (target.origin !== base.origin) return '/account';
    if (!target.pathname.startsWith('/')) return '/account';
    const path = `${target.pathname}${target.search}`;
    if (path.startsWith(`${QUANT_ID_MOUNT}/login`)) return '/account';
    return path;
  } catch {
    return '/account';
  }
}

function isSameOriginPost(req: IncomingMessage, issuer: string): boolean {
  let expected: string;
  try {
    expected = new URL(issuer).origin;
  } catch {
    return false;
  }
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== 'null') return origin === expected;
  const referer = req.headers.referer;
  if (typeof referer === 'string' && URL.canParse(referer)) return new URL(referer).origin === expected;
  return false;
}

async function readUrlEncodedForm(req: IncomingMessage): Promise<URLSearchParams> {
  const contentType = String(req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'application/x-www-form-urlencoded') {
    throw new Error('Expected a form submission');
  }
  const declared = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(declared) && declared > MAX_FORM_BYTES) {
    throw new Error('Request body is too large');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > MAX_FORM_BYTES) throw new Error('Request body is too large');
    chunks.push(buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

interface PendingStandaloneLogin {
  accountId: string;
  expiresAt: number;
  failures: number;
  returnTo: string;
}

function renderStandaloneLogin(
  req: IncomingMessage,
  res: ServerResponse,
  issuer: string,
  options: { status?: number; error?: string; identifier?: string; returnTo?: string } = {},
): void {
  const issuerOrigin = new URL(issuer).origin;
  const returnTo = sanitizeReturnTo(options.returnTo ?? '/account', issuerOrigin);
  const errorBox = options.error
    ? `<p class="error" role="alert" data-quantid="login-error">${escapeHtml(options.error)}</p>`
    : '<p class="error" role="alert" data-quantid="login-error" hidden></p>';
  const body = `<p class="qid-lead">Sign in with your QuantID account.</p>
${errorBox}
<form method="post" action="${QUANT_ID_MOUNT}/login" data-quantid="login-form" data-standalone="1">
<input type="hidden" name="return_to" value="${escapeHtml(returnTo)}">
<div class="qid-field">
<label for="identifier">Email or handle</label>
<input id="identifier" name="identifier" autocomplete="username" placeholder="you@quantmail.in"${options.identifier ? ` value="${escapeHtml(options.identifier)}"` : ''} required autofocus>
</div>
<div class="qid-field">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" placeholder="Enter your password" required>
</div>
<button type="submit" class="qid-btn qid-btn-primary">Sign in</button>
</form>
<p class="qid-links"><a href="https://quantmail.in/?auth=forgot">Forgot password?</a><a href="https://quantmail.in/?auth=signup">Create a QuantID</a></p>`;
  void req;
  sendStandaloneQuantIdPage(res, options.status ?? 200, 'Sign in', body);
}

function renderStandaloneTotp(
  res: ServerResponse,
  options: { pending: string; error?: string; status?: number },
): void {
  const pending = escapeHtml(options.pending);
  const errorBox = options.error
    ? `<p class="error" role="alert" data-quantid="totp-error">${escapeHtml(options.error)}</p>`
    : '<p class="error" role="alert" data-quantid="totp-error" hidden></p>';
  const body = `<p class="qid-lead">Enter the 6-digit code from your authenticator app.</p>
${errorBox}
<form method="post" action="${QUANT_ID_MOUNT}/login/totp" data-quantid="totp-form">
<input type="hidden" name="pending" value="${pending}">
<div class="qid-field">
<label for="totp-code">Authenticator code</label>
<input id="totp-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,9}" maxlength="16" placeholder="123456" required autofocus>
</div>
<button type="submit" class="qid-btn qid-btn-primary">Verify code</button>
</form>
<form method="post" action="${QUANT_ID_MOUNT}/login/totp" data-quantid="recovery-form">
<input type="hidden" name="pending" value="${pending}">
<input type="hidden" name="mode" value="recovery">
<div class="qid-field">
<label for="recovery-code">Use a recovery code</label>
<input id="recovery-code" name="recovery" type="text" autocomplete="one-time-code" maxlength="32">
</div>
<button type="submit" class="qid-btn qid-btn-ghost">Use a recovery code</button>
</form>`;
  sendStandaloneQuantIdPage(res, options.status ?? 200, 'Two-factor verification', body);
}

export interface QuantIdHandlerOptions {
  now?: () => number;
  ssoCookieDomain?: string;
}

export function createQuantIdHandler(
  config: QuantIdResolvedConfig,
  accounts: QuantIdAccountPort,
  options: QuantIdHandlerOptions = {},
): QuantIdHandler {
  const now = options.now ?? Date.now;
  const db = openQuantIdDatabase(config.dbPath);
  if (config.keySecret === null) {
    console.warn('[quant-id] QUANTID_KEY_SECRET is not set; using an ephemeral signing key that changes on restart');
  }
  const totp = new TotpStore({ db, keySecret: config.keySecret ?? undefined, now });
  const keys = loadOrCreateSigningKeys(db, config.keySecret);
  const effectiveAccounts = withAccountDefaults(accounts, config.dataDir);
  const factory = createQuantIdProviderFactory({
    config,
    db,
    keys,
    accounts: effectiveAccounts,
    now,
    sessionsValidAfter: (accountId) => getSessionsValidAfter(accountId),
    browserAccountId: (req) => ssoSignInFromRequest(req)?.account.id ?? null,
    isTotpEnabled: (accountId) => totp.isEnabled(accountId),
  });
  const providers = new Map<string, ProviderEntry>();
  const throttle = createLoginThrottle(config.loginLimits, now);
  const pendingTotp: QuantIdPendingTotpMap = new Map();
  const pendingStandaloneLogins = new Map<string, PendingStandaloneLogin>();
  const ssoCookieDomain = (options.ssoCookieDomain ?? config.ssoCookieDomain).toLowerCase();
  const cookieSigningSecret = config.cookieKeys[0] ?? '';
  const fixedIssuerOrigin = config.issuer ? new URL(config.issuer).origin : undefined;
  const portalContext = new AsyncLocalStorage<{ req: IncomingMessage; res: ServerResponse }>();

  db.exec(`
    CREATE TABLE IF NOT EXISTS quantid_sso_state (
      account_id TEXT PRIMARY KEY,
      sessions_valid_after INTEGER NOT NULL
    );
  `);
  const validAfterGet = db.prepare('SELECT sessions_valid_after FROM quantid_sso_state WHERE account_id = ?');
  const validAfterUpsert = db.prepare(`
    INSERT INTO quantid_sso_state (account_id, sessions_valid_after) VALUES (?, ?)
    ON CONFLICT(account_id) DO UPDATE SET sessions_valid_after = MAX(sessions_valid_after, excluded.sessions_valid_after)
  `);

  const getSessionsValidAfter = (accountId: string): number => {
    const row = validAfterGet.get(accountId) as { sessions_valid_after?: unknown } | undefined;
    const value = Number(row?.sessions_valid_after ?? 0);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  };
  const bumpSessionsValidAfter = (accountId: string): number => {
    const value = Math.floor(now() / 1000) + 1;
    validAfterUpsert.run(accountId, value);
    return Math.max(value, getSessionsValidAfter(accountId));
  };

  let closed = false;

  const entryFor = (issuer: string): ProviderEntry => {
    let entry = providers.get(issuer);
    if (!entry) {
      const provider = factory.create(issuer);
      entry = { provider, callback: provider.callback() as ProviderCallback };
      providers.set(issuer, entry);
    }
    return entry;
  };

  const resolveIssuer = (req: IncomingMessage): string | null => {
    if (config.issuer) return config.issuer;
    // Dev mode only (config.ts requires QUANTID_ISSUER otherwise).
    const host = req.headers.host;
    if (typeof host !== 'string' || !HOST_PATTERN.test(host)) return null;
    const issuer = `http://${host.toLowerCase()}${QUANT_ID_MOUNT}`;
    if (!providers.has(issuer) && providers.size >= MAX_DERIVED_ISSUERS) return null;
    return issuer;
  };

  const interactionDeps: QuantIdInteractionDeps = {
    accounts: effectiveAccounts,
    throttle,
    trustProxy: config.trustProxy,
    clientName: (clientId) => factory.clients.get(clientId)?.clientName ?? clientId,
    totp,
    accountsCookieSecret: cookieSigningSecret,
    pendingTotp,
    now,
    sessionsValidAfter: getSessionsValidAfter,
    browserAccount: (req) => ssoSignInFromRequest(req),
    signedOut: (req) => signedOutIds(req),
    signOutBrowserAccount: (req, res, accountId) => signOutBrowser(accountId, req, res),
    async releaseProviderSession(provider, req, res, uid) {
      const interaction = await provider.Interaction.find(uid);
      const previous = interaction?.session as { uid?: string } | undefined;
      if (!interaction || !previous?.uid) return;
      await (await provider.Session.findByUid(previous.uid))?.destroy();
      delete interaction.session;
      await interaction.save(interaction.exp - Math.floor(Date.now() / 1000));
    },
    webOrigin: config.webOrigin,
    mailDomain: ssoCookieDomain,
    resourceScopes(clientId, resource) {
      const client = factory.clients.get(clientId);
      const server = config.resourceServers.get(resource);
      if (!client || !server || !client.resources.includes(resource)) return [];
      const offered = server.scope.split(/\s+/).filter(Boolean);
      return client.scopes === null ? offered : offered.filter((scope) => client.scopes?.includes(scope));
    },
    async onLoginSuccess({ account, method, req, res }) {
      recordPortalActivity(config.dataDir, account.id, 'sign_in', req);
      // Picking a remembered account is not a new sign-in: it must not extend that account's window.
      if (method === 'chooser') return;
      try {
        setSignedOut(account.id, false, req, res);
        establishQuantIdSsoSession(account.id, req, res, {
          cookieKeys: config.cookieKeys,
          ssoDomain: ssoCookieDomain,
          now,
          validAfter: getSessionsValidAfter(account.id),
        });
      } catch (error) {
        console.error('[quant-id] failed to establish SSO cookie', error instanceof Error ? error.name : 'unknown');
      }
    },
  };

  const collectGrantClientIds = (accountId: string): string[] => {
    const rows = db
      .prepare("SELECT payload FROM oidc_models WHERE model = 'Grant' AND json_extract(payload, '$.accountId') = ?")
      .all(accountId) as Array<{ payload?: unknown }>;
    const ids = new Set<string>();
    for (const row of rows) {
      try {
        const payload = JSON.parse(String(row.payload ?? '{}')) as Record<string, unknown>;
        const clientId = payload['clientId'];
        if (typeof clientId === 'string' && clientId) ids.add(clientId);
      } catch {
        // ignore malformed rows
      }
    }
    return [...ids];
  };

  const collectSessionSids = (accountId: string): Map<string, string | undefined> => {
    const sids = new Map<string, string | undefined>();
    const rows = db
      .prepare("SELECT payload FROM oidc_models WHERE model = 'Session' AND json_extract(payload, '$.accountId') = ?")
      .all(accountId) as Array<{ payload?: unknown }>;
    for (const row of rows) {
      try {
        const payload = JSON.parse(String(row.payload ?? '{}')) as Record<string, unknown>;
        const authorizations = payload['authorizations'];
        if (!authorizations || typeof authorizations !== 'object' || Array.isArray(authorizations)) continue;
        for (const [clientId, value] of Object.entries(authorizations as Record<string, unknown>)) {
          if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
          const sid = (value as Record<string, unknown>)['sid'];
          if (typeof sid === 'string' && sid && !sids.has(clientId)) sids.set(clientId, sid);
        }
      } catch {
        // ignore malformed rows
      }
    }
    return sids;
  };

  const notifyBackchannelInternal = async (
    accountId: string,
    clientIds: string[],
    sids: Map<string, string | undefined>,
  ): Promise<void> => {
    if (closed || clientIds.length === 0) return;
    const providerEntries = [...providers.values()];
    if (providerEntries.length === 0 && config.issuer) {
      try {
        providerEntries.push(entryFor(config.issuer));
      } catch {
        // provider construction failed; nothing to notify through
      }
    }
    for (const clientId of clientIds) {
      const resolved = factory.clients.get(clientId);
      if (!resolved?.backchannelLogoutUri) continue;
      for (const entry of providerEntries) {
        let client: QuantIdProviderClient | undefined;
        try {
          client = await (entry.provider as unknown as QuantIdProviderModels).Client.find(clientId);
        } catch {
          client = undefined;
        }
        if (!client || typeof client.backchannelLogout !== 'function') continue;
        try {
          await withTimeout(client.backchannelLogout(accountId, sids.get(clientId)), 5000);
        } catch (error) {
          console.error(
            '[quant-id] backchannel logout notification failed',
            JSON.stringify({ clientId, error: error instanceof Error ? error.name : 'unknown' }),
          );
        }
        break;
      }
    }
  };

  const signedOutIds = (req: IncomingMessage): string[] => readSignedOutCookie(req.headers.cookie, cookieSigningSecret);

  const setSignedOut = (accountId: string, signedOut: boolean, req: IncomingMessage, res: ServerResponse): void => {
    if (!cookieSigningSecret) return;
    const current = signedOutIds(req);
    if (current.includes(accountId) === signedOut) return;
    const next = signedOut ? [accountId, ...current] : current.filter((id) => id !== accountId);
    appendSetCookie(res, writeSignedOutCookie(next, cookieSigningSecret, ssoDomainForHost(requestHost(req), ssoCookieDomain)));
  };

  const signOutBrowser = (accountId: string, req: IncomingMessage, res: ServerResponse): void => {
    setSignedOut(accountId, true, req, res);
    if (ssoSignInFromRequest(req)?.account.id === accountId) {
      clearQuantIdSsoCookie(req, res, { ssoDomain: ssoCookieDomain });
    }
  };

  const validateSsoCookieForBridge = (req: IncomingMessage, res: ServerResponse): QuantIdAccount | null => {
    const raw = parseCookieHeader(req.headers.cookie).get(SSO_COOKIE_NAME);
    if (!raw) return null;
    const key = config.cookieKeys[0] ?? '';
    if (!key) return null;
    const parsed = parseAndValidateSsoValue(raw, key, Math.floor(now() / 1000));
    if (!parsed.ok) {
      appendSetCookie(res, clearSsoCookieHeader(req));
      return null;
    }
    const { accountId, iat } = parsed.payload;
    if (iat < getSessionsValidAfter(accountId) || signedOutIds(req).includes(accountId)) {
      appendSetCookie(res, clearSsoCookieHeader(req));
      return null;
    }
    const account = effectiveAccounts.findAccount(accountId);
    if (!account) {
      appendSetCookie(res, clearSsoCookieHeader(req));
      return null;
    }
    return account;
  };

  const clearSsoCookieHeader = (req: IncomingMessage): string => {
    const domain = ssoDomainForHost(requestHost(req), ssoCookieDomain);
    return buildCookieHeader(SSO_COOKIE_NAME, '', {
      maxAge: 0,
      secure: true,
      ...(domain ? { domain } : {}),
    });
  };

  const ssoSignInFromRequest = (req: IncomingMessage): { account: QuantIdAccount; authenticatedAt: number } | null => {
    const raw = parseCookieHeader(req.headers.cookie).get(SSO_COOKIE_NAME);
    if (!raw || !cookieSigningSecret) return null;
    const parsed = parseAndValidateSsoValue(raw, cookieSigningSecret, Math.floor(now() / 1000));
    if (!parsed.ok) return null;
    const { accountId, iat } = parsed.payload;
    if (iat < getSessionsValidAfter(accountId) || signedOutIds(req).includes(accountId)) return null;
    const account = effectiveAccounts.findAccount(accountId);
    return account ? { account, authenticatedAt: iat * 1000 } : null;
  };

  const listGrants = (accountId: string): PortalGrant[] => {
    const rows = db
      .prepare("SELECT payload FROM oidc_models WHERE model = 'Grant' AND json_extract(payload, '$.accountId') = ?")
      .all(accountId) as Array<{ payload?: unknown }>;
    const grants: PortalGrant[] = [];
    for (const row of rows) {
      try {
        const payload = JSON.parse(String(row.payload ?? '{}')) as Record<string, unknown>;
        const clientId = typeof payload['clientId'] === 'string' ? payload['clientId'] : '';
        if (!clientId) continue;
        const openid = payload['openid'] as { scope?: unknown } | undefined;
        const scopes = typeof openid?.scope === 'string' ? openid.scope.split(/\s+/).filter(Boolean) : [];
        const resources = payload['resources'] as Record<string, unknown> | undefined;
        const resourceScopes: string[] = [];
        if (resources && typeof resources === 'object' && !Array.isArray(resources)) {
          for (const value of Object.values(resources)) {
            if (typeof value !== 'string') continue;
            for (const scope of value.split(/\s+/).filter(Boolean)) {
              if (!resourceScopes.includes(scope)) resourceScopes.push(scope);
            }
          }
        }
        const iat = payload['iat'];
        const grantedAt = typeof iat === 'number' && Number.isFinite(iat) ? iat * 1000 : null;
        grants.push({
          clientId,
          clientName: factory.clients.get(clientId)?.clientName ?? clientId,
          scopes,
          ...(resourceScopes.length > 0 ? { resourceScopes } : {}),
          grantedAt,
        });
      } catch {
        // skip malformed grant rows
      }
    }
    return grants;
  };

  const revokeAccountState = async (accountId: string, options: { backchannel: boolean }): Promise<number> => {
    const clientIds = collectGrantClientIds(accountId);
    const sids = collectSessionSids(accountId);
    if (options.backchannel) await notifyBackchannelInternal(accountId, clientIds, sids);
    bumpSessionsValidAfter(accountId);
    clearPendingTotp(pendingTotp, accountId);
    for (const [token, state] of pendingStandaloneLogins) {
      if (state.accountId === accountId) pendingStandaloneLogins.delete(token);
    }
    const removed = revokeAccountEverywhere(db, accountId);
    try {
      await effectiveAccounts.revokeAllAuthSessions?.(accountId);
    } catch (error) {
      console.error('[quant-id] revokeAllAuthSessions failed', error instanceof Error ? error.name : 'unknown');
    }
    return removed;
  };

  const portalDeps: AccountPortalDeps = {
    ...(fixedIssuerOrigin ? { issuerOrigin: fixedIssuerOrigin } : {}),
    csrfSecret: cookieSigningSecret,
    dataDir: config.dataDir,
    totp,
    resolveAccount(req) {
      const sessionAccountId = accountIdFromProviderSession(req, db, now(), config);
      if (sessionAccountId && !signedOutIds(req).includes(sessionAccountId)) {
        const account = effectiveAccounts.findAccount(sessionAccountId);
        if (account) return account;
      }
      return ssoSignInFromRequest(req)?.account ?? null;
    },
    signInUrl(req) {
      let origin = fixedIssuerOrigin;
      if (!origin) {
        const issuer = resolveIssuer(req);
        if (issuer) {
          try {
            origin = new URL(issuer).origin;
          } catch {
            origin = undefined;
          }
        }
      }
      if (!origin) {
        const host = requestHost(req) ?? 'localhost';
        origin = `http://${host}`;
      }
      return `${origin}${QUANT_ID_MOUNT}/login`;
    },
    updateDisplayName: (accountId, displayName) =>
      effectiveAccounts.updateDisplayName?.(accountId, displayName) ?? { ok: false, message: 'Profile updates are unavailable' },
    async changePassword(accountId, currentPassword, newPassword) {
      if (!effectiveAccounts.changePassword) {
        return { ok: false, message: 'Password change is unavailable' };
      }
      const result = await effectiveAccounts.changePassword(accountId, currentPassword, newPassword);
      if (!result.ok) return result;
      await revokeAccountState(accountId, { backchannel: true });
      const ctx = portalContext.getStore();
      if (ctx) {
        if (cookieSigningSecret) markRememberedSignedOutCookie(ctx.req, ctx.res, cookieSigningSecret, accountId);
        clearQuantIdSsoCookie(ctx.req, ctx.res, { ssoDomain: ssoCookieDomain });
        appendProviderSessionClears(ctx.req, ctx.res, config);
      }
      return result;
    },
    listPasskeys: (accountId) => effectiveAccounts.listPasskeys?.(accountId) ?? [],
    renamePasskey: (accountId, credentialId, name) =>
      effectiveAccounts.renamePasskey?.(accountId, credentialId, name) ?? false,
    deletePasskey: (accountId, credentialId) => effectiveAccounts.deletePasskey?.(accountId, credentialId) ?? false,
    listActivity: (accountId) => effectiveAccounts.listPortalActivity?.(accountId) ?? [],
    listSessions: (accountId) => effectiveAccounts.listBrowserSessions?.(accountId) ?? [],
    revokeSession: (accountId, sessionId) => effectiveAccounts.revokeBrowserSession?.(accountId, sessionId) ?? false,
    async signOutEverywhere(accountId) {
      const removed = await revokeAccountState(accountId, { backchannel: true });
      const ctx = portalContext.getStore();
      if (ctx) {
        if (cookieSigningSecret) markRememberedSignedOutCookie(ctx.req, ctx.res, cookieSigningSecret, accountId);
        clearQuantIdSsoCookie(ctx.req, ctx.res, { ssoDomain: ssoCookieDomain });
        appendProviderSessionClears(ctx.req, ctx.res, config);
        recordPortalActivity(config.dataDir, accountId, 'sign_out', ctx.req);
      }
      return { revoked: removed };
    },
    listGrants,
    async revokeGrant(accountId, clientId) {
      const rows = db
        .prepare("SELECT id, payload FROM oidc_models WHERE model = 'Grant' AND json_extract(payload, '$.accountId') = ?")
        .all(accountId) as Array<{ id?: unknown; payload?: unknown }>;
      const matches = rows.filter((row) => {
        try {
          const payload = JSON.parse(String(row.payload ?? '{}')) as Record<string, unknown>;
          return payload['clientId'] === clientId;
        } catch {
          return false;
        }
      });
      if (matches.length === 0) return false;
      await notifyBackchannelInternal(accountId, [clientId], collectSessionSids(accountId));
      for (const row of matches) {
        const grantId = typeof row.id === 'string' ? row.id : '';
        if (grantId) revokeGrantEverywhere(db, grantId);
      }
      return true;
    },
  };

  const prunePendingStandalone = (): void => {
    const t = now();
    for (const [token, state] of pendingStandaloneLogins) {
      if (state.expiresAt <= t) pendingStandaloneLogins.delete(token);
    }
    while (pendingStandaloneLogins.size > 2000) {
      const first = pendingStandaloneLogins.keys().next().value;
      if (typeof first !== 'string') break;
      pendingStandaloneLogins.delete(first);
    }
  };

  const completeStandaloneLogin = async (
    provider: Provider,
    account: QuantIdAccount,
    req: IncomingMessage,
    res: ServerResponse,
    returnTo: string,
  ): Promise<void> => {
    const sessionId = await findOrCreateProviderSession(provider, account.id, db, now());
    if (sessionId) appendProviderSessionCookies(req, res, sessionId, config);
    setSignedOut(account.id, false, req, res);
    establishQuantIdSsoSession(account.id, req, res, {
      cookieKeys: config.cookieKeys,
      ssoDomain: ssoCookieDomain,
      now,
      validAfter: getSessionsValidAfter(account.id),
    });
    if (cookieSigningSecret) {
      setRememberedAccountCookie(
        req,
        res,
        cookieSigningSecret,
        account,
        effectiveAccounts.avatarInfo?.(account.id) ?? null,
        ssoCookieDomain,
      );
    }
    recordPortalActivity(config.dataDir, account.id, 'sign_in', req);
    res.statusCode = 303;
    res.setHeader('Location', returnTo);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', '0');
    res.end();
  };

  // --- Standalone /oidc/login -----------------------------------------------------------------

  const handleStandaloneLogin = async (
    entry: ProviderEntry,
    issuer: string,
    req: IncomingMessage,
    res: ServerResponse,
    rawPathOnly: string,
    url: URL,
  ): Promise<boolean> => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (rawPathOnly === `${QUANT_ID_MOUNT}/login`) {
      if (method === 'GET' || method === 'HEAD') {
        const returnTo = url.searchParams.get('return_to') ?? '/account';
        renderStandaloneLogin(req, res, issuer, { returnTo });
        return true;
      }
      if (method !== 'POST') {
        res.setHeader('Allow', 'GET, HEAD, POST');
        sendText(res, 405, 'Method not allowed');
        return true;
      }
      if (!isSameOriginPost(req, issuer)) {
        sendText(res, 403, 'Forbidden');
        return true;
      }
      let form: URLSearchParams;
      try {
        form = await readUrlEncodedForm(req);
      } catch {
        sendText(res, 400, 'Invalid request');
        return true;
      }
      const identifier = (form.get('identifier') ?? '').trim();
      const password = form.get('password') ?? '';
      const issuerOrigin = new URL(issuer).origin;
      const returnTo = sanitizeReturnTo(form.get('return_to'), issuerOrigin);
      if (!identifier || !password) {
        renderStandaloneLogin(req, res, issuer, {
          status: 400,
          error: 'Enter your email/handle and password',
          identifier,
          returnTo,
        });
        return true;
      }
      const accountKey = effectiveAccounts.accountIdFor(identifier) ?? `unknown:${identifier.toLowerCase()}`;
      const retryAfter = throttle.check(clientIp(req, config.trustProxy), accountKey);
      if (retryAfter > 0) {
        res.setHeader('Retry-After', String(retryAfter));
        renderStandaloneLogin(req, res, issuer, {
          status: 429,
          error: 'Too many sign-in attempts. Wait a few minutes and try again.',
          identifier,
          returnTo,
        });
        return true;
      }
      const account = await effectiveAccounts.authenticate(identifier, password);
      if (!account) {
        renderStandaloneLogin(req, res, issuer, {
          status: 401,
          error: 'Invalid email/handle or password',
          identifier,
          returnTo,
        });
        return true;
      }
      let totpEnabled = false;
      try {
        totpEnabled = totp.isEnabled(account.id);
      } catch {
        renderStandaloneLogin(req, res, issuer, {
          status: 503,
          error: 'Two-factor verification is temporarily unavailable. Try again.',
          identifier,
          returnTo,
        });
        return true;
      }
      if (totpEnabled) {
        prunePendingStandalone();
        const token = randomBytes(24).toString('base64url');
        pendingStandaloneLogins.set(token, {
          accountId: account.id,
          expiresAt: now() + STANDALONE_PENDING_TTL_MS,
          failures: 0,
          returnTo,
        });
        renderStandaloneTotp(res, { pending: token });
        return true;
      }
      await completeStandaloneLogin(entry.provider, account, req, res, returnTo);
      return true;
    }

    if (rawPathOnly === `${QUANT_ID_MOUNT}/login/totp`) {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendText(res, 405, 'Method not allowed');
        return true;
      }
      if (!isSameOriginPost(req, issuer)) {
        sendText(res, 403, 'Forbidden');
        return true;
      }
      let form: URLSearchParams;
      try {
        form = await readUrlEncodedForm(req);
      } catch {
        sendText(res, 400, 'Invalid request');
        return true;
      }
      const token = (form.get('pending') ?? '').trim();
      const state = token ? pendingStandaloneLogins.get(token) : undefined;
      if (!token || !state || state.expiresAt <= now()) {
        if (token) pendingStandaloneLogins.delete(token);
        renderStandaloneLogin(req, res, issuer, {
          status: 401,
          error: 'Your verification session expired. Sign in again.',
        });
        return true;
      }
      if (state.failures >= STANDALONE_MAX_FAILURES) {
        pendingStandaloneLogins.delete(token);
        res.setHeader('Retry-After', '60');
        renderStandaloneLogin(req, res, issuer, {
          status: 429,
          error: 'Too many verification attempts. Wait a minute and sign in again.',
        });
        return true;
      }
      const account = effectiveAccounts.findAccount(state.accountId);
      if (!account) {
        pendingStandaloneLogins.delete(token);
        renderStandaloneLogin(req, res, issuer, {
          status: 401,
          error: 'Your verification session expired. Sign in again.',
        });
        return true;
      }
      const mode = (form.get('mode') ?? '').trim().toLowerCase();
      const recoveryInput = (form.get('recovery') ?? '').trim();
      const codeInput = (form.get('code') ?? '').trim();
      const useRecovery = mode === 'recovery' || recoveryInput.length > 0;
      let verified = false;
      try {
        if (!totp.isEnabled(account.id)) {
          verified = true;
        } else {
          verified = useRecovery
            ? totp.verifyRecoveryCode(account.id, recoveryInput || codeInput)
            : totp.verifyCode(account.id, codeInput);
        }
      } catch {
        verified = false;
      }
      if (!verified) {
        state.failures += 1;
        if (state.failures >= STANDALONE_MAX_FAILURES) {
          pendingStandaloneLogins.delete(token);
          res.setHeader('Retry-After', '60');
          renderStandaloneLogin(req, res, issuer, {
            status: 429,
            error: 'Too many verification attempts. Wait a minute and sign in again.',
          });
          return true;
        }
        renderStandaloneTotp(res, {
          pending: token,
          status: 401,
          error: useRecovery ? "That recovery code wasn't valid. Try again." : "That code wasn't valid. Try again.",
        });
        return true;
      }
      pendingStandaloneLogins.delete(token);
      await completeStandaloneLogin(entry.provider, account, req, res, state.returnTo);
      return true;
    }

    return false;
  };

  return {
    async handle(req, res, rawPath) {
      if (closed) return sendText(res, 503, 'QuantID is shutting down');
      if (rawPath === PASSKEY_SCRIPT_PATH) {
        sendPasskeyScript(req, res);
        return;
      }
      if (rawPath === INTERACTION_SCRIPT_PATH) {
        sendInteractionScript(req, res);
        return;
      }
      if (isQuantIdAssetPath(rawPath)) {
        sendQuantIdAsset(req, res, rawPath);
        return;
      }
      const issuer = resolveIssuer(req);
      if (!issuer) return sendText(res, 400, 'Invalid Host header');
      const entry = entryFor(issuer);

      const rawPathOnly = rawPath.includes('?') ? rawPath.slice(0, rawPath.indexOf('?')) : rawPath;
      const requestUrl = new URL(req.url ?? '/', 'http://localhost');

      // Interactive requests go to the chooser, which lists the SSO account itself; creating a
      // session for it there would override the account the person picks.
      const interactive =
        rawPathOnly.startsWith(INTERACTION_PREFIX) ||
        rawPathOnly.startsWith(`${QUANT_ID_MOUNT}/auth/`) ||
        (rawPathOnly === `${QUANT_ID_MOUNT}/auth` && !(requestUrl.searchParams.get('prompt') ?? '').split(' ').includes('none'));

      // Silent cross-subdomain SSO: a valid qid_sso cookie without a provider session establishes
      // (or reuses) a provider Session and presents the signed _session cookie to oidc-provider.
      if (!interactive && !hasValidProviderSessionCookie(req, db, now(), config)) {
        const ssoAccount = validateSsoCookieForBridge(req, res);
        let bridgeAllowed = Boolean(ssoAccount);
        if (ssoAccount && rawPathOnly === `${QUANT_ID_MOUNT}/auth`) {
          // For silent OIDC (prompt=none), fail closed if MFA status cannot be read or TOTP is enabled.
          try {
            if (totp.isEnabled(ssoAccount.id)) bridgeAllowed = false;
          } catch {
            bridgeAllowed = false;
          }
        }
        if (ssoAccount && bridgeAllowed) {
          const sessionId = await findOrCreateProviderSession(entry.provider, ssoAccount.id, db, now());
          if (sessionId) {
            appendProviderSessionCookies(req, res, sessionId, config);
            mergeProviderSessionIntoRequest(req, sessionId, config);
          }
        }
      }

      // QuantID account portal, avatars, and portal API.
      const isPortalPath =
        rawPathOnly === '/account' ||
        rawPathOnly.startsWith('/account/') ||
        rawPathOnly.startsWith(`${QUANT_ID_MOUNT}/account/api/`) ||
        rawPathOnly.startsWith(`${QUANT_ID_MOUNT}/avatar/`);
      if (isPortalPath) {
        const portalPath = `${rawPathOnly}${requestUrl.search}`;
        const handled = await portalContext.run({ req, res }, () =>
          handleAccountPortalRequest(req, res, portalPath, portalDeps),
        );
        if (!handled && !res.headersSent && !res.writableEnded) sendText(res, 404, 'Not found');
        return;
      }

      if (rawPathOnly === `${QUANT_ID_MOUNT}/login` || rawPathOnly === `${QUANT_ID_MOUNT}/login/totp`) {
        await handleStandaloneLogin(entry, issuer, req, res, rawPathOnly, requestUrl);
        return;
      }

      if (rawPathOnly.startsWith(INTERACTION_PREFIX)) {
        const subPath = rawPathOnly.slice(INTERACTION_PREFIX.length);
        const query: URLSearchParams = rawPath.includes('?')
          ? new URLSearchParams(rawPath.slice(rawPath.indexOf('?') + 1))
          : requestUrl.searchParams;
        await handleInteractionRequest(entry.provider, interactionDeps, req, res, subPath, {
          selectAccount: query.get('select_account') === '1',
          recovery: query.get('recovery') === '1',
        });
        return;
      }

      // Normalise absolute-form request targets (http://host/oidc/...) to origin-form.
      const parsed = new URL(req.url ?? '/', 'http://localhost');
      let url = `${parsed.pathname}${parsed.search}`;
      if (!url.startsWith(QUANT_ID_MOUNT)) return sendText(res, 404, 'Not found');
      let stripped = url.slice(QUANT_ID_MOUNT.length);
      if (!stripped.startsWith('/')) stripped = `/${stripped}`;
      // oidc-provider drops offline_access unless the authorization request carries
      // prompt=consent (OIDC Core 11), and it does not support prompt=select_account. Strip
      // select_account (recorded for the interaction page via an internal header) and add
      // consent for offline_access requests that lack it.
      if (stripped === '/auth' || stripped.startsWith('/auth?')) {
        const queryAt = stripped.indexOf('?');
        const params = new URLSearchParams(queryAt === -1 ? '' : stripped.slice(queryAt + 1));
        const scopes = (params.get('scope') ?? '').split(/\s+/).filter(Boolean);
        const prompts = (params.get('prompt') ?? '').split(/\s+/).filter(Boolean);
        const selectAccount = prompts.includes('select_account');
        const remaining = prompts.filter((prompt) => prompt !== 'select_account');
        let changed = selectAccount;
        const client = factory.clients.get(params.get('client_id') ?? '');
        const canRefresh = client?.grantTypes.includes('refresh_token') === true;
        if (canRefresh && scopes.includes('offline_access') && !remaining.includes('consent') && !remaining.includes('none')) {
          remaining.push('consent');
          changed = true;
        }
        if (changed) {
          if (remaining.length > 0) params.set('prompt', remaining.join(' '));
          else params.delete('prompt');
          stripped = `/auth?${params.toString()}`;
        }
        if (selectAccount) {
          req.headers['x-quantid-select-account'] = '1';
        } else {
          delete req.headers['x-quantid-select-account'];
        }
      }
      url = `${QUANT_ID_MOUNT}${stripped}`;
      // oidc-provider derives its mount path from req.originalUrl minus req.url.
      (req as IncomingMessage & { originalUrl?: string }).originalUrl = url;
      req.url = stripped;
      await entry.callback(req, res);
    },
    async exchangeAuthorizationCode(input: QuantIdCodeExchangeInput): Promise<QuantIdCodeExchangeResult> {
      if (closed) {
        return { ok: false, status: 503, code: 'QUANT_ID_UNAVAILABLE', message: 'QuantID is shutting down' };
      }
      const issuer = resolveIssuer(input.req);
      if (!issuer) {
        return { ok: false, status: 400, code: 'INVALID_GRANT', message: 'Invalid Host header' };
      }
      const client = factory.clients.get(input.clientId);
      if (!client || client.authMethod !== 'none' || !client.redirectUris.includes(input.redirectUri)) {
        return { ok: false, status: 401, code: 'INVALID_GRANT', message: 'Invalid QuantID client or redirect URI' };
      }

      const entry = entryFor(issuer);
      const formBody = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: input.clientId,
        code: input.code,
        code_verifier: input.codeVerifier,
        redirect_uri: input.redirectUri,
      }).toString();

      let tokenRes: { status: number; body: string };
      try {
        tokenRes = await invokeInProcessTokenEndpoint(entry.callback, issuer, config.trustProxy, formBody);
      } catch (error) {
        console.error('[quant-id] in-process token exchange error', error);
        return { ok: false, status: 503, code: 'QUANT_ID_UNAVAILABLE', message: 'QuantID token exchange failed' };
      }

      if (tokenRes.status !== 200) {
        return { ok: false, status: 401, code: 'INVALID_GRANT', message: 'Authorization code is invalid or expired' };
      }

      let payload: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(tokenRes.body);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, status: 401, code: 'INVALID_GRANT', message: 'Invalid token response' };
        }
        payload = parsed as Record<string, unknown>;
      } catch {
        return { ok: false, status: 401, code: 'INVALID_GRANT', message: 'Invalid token response' };
      }

      const idToken = payload['id_token'];
      if (typeof idToken !== 'string' || !idToken) {
        return { ok: false, status: 401, code: 'INVALID_GRANT', message: 'Missing ID token in response' };
      }

      const verified = verifyQuantIdToken(
        idToken,
        { issuer, clientId: input.clientId, nonce: input.nonce },
        keys,
      );
      if (!verified.ok) {
        return { ok: false, status: 401, code: 'INVALID_GRANT', message: 'ID token verification failed' };
      }

      return { ok: true, sub: verified.sub, clientId: input.clientId };
    },
    async verifyApiAccessToken(value) {
      if (closed || typeof value !== 'string' || value.length === 0 || value.length > 256) return null;
      const provider = config.issuer ? entryFor(config.issuer).provider : providers.values().next().value?.provider;
      if (!provider) return null;
      const token = await provider.AccessToken.find(value);
      if (!token || token.isExpired || token.clientId !== QUANTY_MAIL_CLIENT_ID || token.aud !== QUANTMAIL_API_RESOURCE) return null;
      const { accountId, grantId } = token;
      if (!accountId || !grantId || !effectiveAccounts.findAccount(accountId)) return null;
      const grant = await provider.Grant.find(grantId);
      if (!grant || grant.accountId !== accountId || grant.clientId !== QUANTY_MAIL_CLIENT_ID) return null;
      return { ownerId: accountId, clientId: QUANTY_MAIL_CLIENT_ID, scopes: (token.scope ?? '').split(' ').filter(Boolean) };
    },
    revokeAccount(accountId) {
      if (closed) throw new Error('QuantID is closed');
      const clientIds = collectGrantClientIds(accountId);
      const sids = collectSessionSids(accountId);
      bumpSessionsValidAfter(accountId);
      clearPendingTotp(pendingTotp, accountId);
      for (const [token, state] of pendingStandaloneLogins) {
        if (state.accountId === accountId) pendingStandaloneLogins.delete(token);
      }
      const removed = revokeAccountEverywhere(db, accountId);
      if (clientIds.length > 0) {
        void notifyBackchannelInternal(accountId, clientIds, sids).catch(() => {});
      }
      return removed;
    },
    isTotpEnabled(accountId) {
      if (closed) throw new Error('QuantID is closed');
      return totp.isEnabled(accountId);
    },
    verifyTotpOrRecovery(accountId, code) {
      if (closed) return false;
      const trimmed = typeof code === 'string' ? code.trim() : '';
      if (!trimmed) return false;
      try {
        return totp.verifyCode(accountId, trimmed) || totp.verifyRecoveryCode(accountId, trimmed);
      } catch {
        return false;
      }
    },
    async establishSsoSession(accountId, req, res) {
      if (closed) return;
      const account = effectiveAccounts.findAccount(accountId);
      if (!account) return;
      setSignedOut(accountId, false, req, res);
      establishQuantIdSsoSession(accountId, req, res, {
        cookieKeys: config.cookieKeys,
        ssoDomain: ssoCookieDomain,
        now,
        validAfter: getSessionsValidAfter(accountId),
      });
    },
    signOutBrowser(accountId, req, res) {
      if (!closed) signOutBrowser(accountId, req, res);
    },
    clearSsoSession(req, res) {
      clearQuantIdSsoCookie(req, res, { ssoDomain: ssoCookieDomain });
    },
    async notifyBackchannelLogout(accountId) {
      if (closed) return;
      const clientIds = collectGrantClientIds(accountId);
      if (clientIds.length === 0) return;
      await notifyBackchannelInternal(accountId, clientIds, collectSessionSids(accountId));
    },
    async close() {
      if (closed) return;
      closed = true;
      pendingTotp.clear();
      pendingStandaloneLogins.clear();
      providers.clear();
      totp.close();
      db.close();
    },
  };
}
