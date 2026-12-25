import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { lookup as dnsLookup, promises as dnsPromises, type LookupAddress } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createConnection, isIP, type LookupFunction, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { hostname } from 'node:os';
import {
  MoxWebApiClient,
  parseEmailAddress,
  parseEmailAddressList,
  parseRawEmail,
  type MoxClientPort,
  type MoxHealthResult,
  type MoxSendRequest,
  type MoxSendResult,
  type MoxSuppressionEntry,
  type ParsedRawEmail,
} from './mox-adapter.js';

export class MultiAccountSyncError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'MultiAccountSyncError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

// ---------------------------------------------------------------------------
// Outbound destination guard (SSRF): user-supplied IMAP/SMTP hosts, Mox base
// URLs and webhook URLs must not reach loopback, private or link-local networks.
// ---------------------------------------------------------------------------

/** QUANTMAIL_ALLOW_PRIVATE_HOSTS=1 allows loopback/private destinations (local development and tests). */
export function privateHostsAllowed(): boolean {
  return process.env['QUANTMAIL_ALLOW_PRIVATE_HOSTS'] === '1';
}

function ipv4ToInt(address: string): number | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [number, number]> = (
  [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ] as const
).map(([base, prefix]) => [ipv4ToInt(base) ?? 0, prefix] as const);

function isBlockedIpv4(value: number): boolean {
  return BLOCKED_IPV4_RANGES.some(([base, prefix]) => value >= base && value < base + 2 ** (32 - prefix));
}

/** Expands an IPv6 literal (optionally with a dotted IPv4 tail or zone id) into eight 16-bit groups. */
function parseIpv6(address: string): number[] | null {
  let text = address.toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4ToInt(tail);
    if (v4 === null) return null;
    text = `${text.slice(0, lastColon + 1)}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const split = (part: string): string[] => (part === '' ? [] : part.split(':'));
  const head = split(halves[0] ?? '');
  const rest = halves.length === 2 ? split(halves[1] ?? '') : [];
  if (halves.length === 2 && head.length + rest.length > 7) return null;
  const groups = halves.length === 2 ? [...head, ...new Array<string>(8 - head.length - rest.length).fill('0'), ...rest] : head;
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    out.push(parseInt(group, 16));
  }
  return out;
}

/** True when an IP literal is loopback, private, link-local, reserved or otherwise not a public unicast address. */
export function isPrivateNetworkAddress(address: string): boolean {
  const bare = address.trim().replace(/^\[(.*)\]$/, '$1');
  const family = isIP(bare.split('%')[0] ?? '');
  if (family === 4) {
    const value = ipv4ToInt(bare);
    return value === null || isBlockedIpv4(value);
  }
  if (family !== 6) return true;
  const h = parseIpv6(bare);
  if (!h) return true;
  const g = (index: number): number => h[index] ?? 0;
  const zeroUpTo = (count: number): boolean => h.slice(0, count).every((group) => group === 0);
  const embedded = (hi: number, lo: number): boolean => isBlockedIpv4(hi * 65536 + lo);
  if (zeroUpTo(6)) return true; // ::, ::1 and IPv4-compatible addresses
  if (zeroUpTo(5) && g(5) === 0xffff) return embedded(g(6), g(7)); // IPv4-mapped
  if (g(0) === 0x64 && g(1) === 0xff9b) return g(2) || g(3) || g(4) || g(5) ? true : embedded(g(6), g(7)); // NAT64
  if (g(0) === 0x2002) return embedded(g(1), g(2)); // 6to4
  if (g(0) === 0x2001 && (g(1) === 0 || g(1) === 0xdb8)) return true; // Teredo, documentation
  if (g(0) === 0x100 && g(1) === 0 && g(2) === 0 && g(3) === 0) return true; // discard prefix
  if ((g(0) & 0xfe00) === 0xfc00) return true; // unique local
  if ((g(0) & 0xffc0) === 0xfe80 || (g(0) & 0xffc0) === 0xfec0) return true; // link-local, site-local
  if ((g(0) & 0xff00) === 0xff00) return true; // multicast
  return false;
}

function hostNotAllowedError(): MultiAccountSyncError {
  return new MultiAccountSyncError('HOST_NOT_ALLOWED', 'Destination host is not allowed', 400);
}

/** Synchronous check for hosts that never need DNS to be rejected: localhost names and private IP literals. */
export function isDisallowedHostLiteral(host: string): boolean {
  if (privateHostsAllowed()) return false;
  const bare = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  if (!bare || bare === 'localhost' || bare.endsWith('.localhost')) return true;
  return isIP(bare.split('%')[0] ?? '') !== 0 && isPrivateNetworkAddress(bare);
}

export function assertAllowedHost(host: string): void {
  if (isDisallowedHostLiteral(host)) throw hostNotAllowedError();
}

/**
 * DNS lookup for sockets that refuses private destinations. Passing it as the socket `lookup`
 * checks the address actually connected to, so DNS rebinding cannot swap in a private address.
 */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true as const }, (err, result) => {
    if (err) {
      callback(err, '');
      return;
    }
    const addresses: LookupAddress[] = Array.isArray(result) ? result : [];
    if (
      !privateHostsAllowed() &&
      (addresses.length === 0 || addresses.some((entry) => isPrivateNetworkAddress(entry.address)))
    ) {
      callback(hostNotAllowedError(), '');
      return;
    }
    if (options.all) {
      callback(null, addresses);
      return;
    }
    const first = addresses[0];
    callback(null, first?.address ?? '', first?.family);
  });
};

/** Resolves a host and rejects it when any address is private. Used where the socket lookup cannot be hooked. */
export async function assertHostResolvesPublic(host: string): Promise<void> {
  if (privateHostsAllowed()) return;
  assertAllowedHost(host);
  const bare = host.trim().replace(/^\[(.*)\]$/, '$1');
  if (isIP(bare.split('%')[0] ?? '') !== 0) return;
  let addresses: LookupAddress[];
  try {
    addresses = await dnsPromises.lookup(bare, { all: true });
  } catch {
    throw new MultiAccountSyncError('PROVIDER_NETWORK_ERROR', 'Provider host could not be resolved', 502);
  }
  if (addresses.length === 0 || addresses.some((entry) => isPrivateNetworkAddress(entry.address))) {
    throw hostNotAllowedError();
  }
}

/** Largest response body the pinned transport will buffer (Mox raw message downloads included). */
const PINNED_FETCH_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

function requestBodyBytes(body: RequestInit['body']): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body));
  throw new MultiAccountSyncError('INVALID_MOX_CONFIG', 'Unsupported request body type', 400);
}

/**
 * Minimal fetch over node:http(s) whose socket lookup is `guardedLookup`. The address that is
 * checked is the address that is connected to, so DNS rebinding between check and connect
 * cannot reach a private network. The URL hostname is kept, so Host and TLS SNI are unchanged.
 * Redirects are never followed: a 3xx is returned to the caller as-is.
 */
export const pinnedFetch = (async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const target = new URL(href);
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    throw new MultiAccountSyncError('INVALID_MOX_CONFIG', 'Mox base URL must use HTTP(S)', 400);
  }
  // IP literals bypass the socket lookup, so they are checked here.
  assertAllowedHost(target.hostname);

  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((value, key) => {
    headers[key] = value;
  });
  const body = requestBodyBytes(init.body);
  if (body) headers['content-length'] = String(body.length);
  const signal = init.signal ?? undefined;

  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(target, { method: init.method ?? 'GET', headers, lookup: guardedLookup }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > PINNED_FETCH_MAX_RESPONSE_BYTES) {
          req.destroy(new MultiAccountSyncError('PROVIDER_RESPONSE_TOO_LARGE', 'Provider response is too large', 502));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        signal?.removeEventListener('abort', onAbort);
        const status = res.statusCode ?? 502;
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(key, item);
        }
        const nullBody = status === 204 || status === 205 || status === 304;
        try {
          resolve(
            new Response(nullBody ? null : new Uint8Array(Buffer.concat(chunks)), {
              status: status >= 200 && status <= 599 ? status : 502,
              statusText: res.statusMessage ?? '',
              headers: responseHeaders,
            }),
          );
        } catch (err) {
          reject(err);
        }
      });
      res.on('error', reject);
    });
    const onAbort = (): void => {
      req.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Request aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(signal?.aborted ? signal.reason : err);
    });
    req.end(body);
  });
}) as typeof fetch;

/**
 * Wraps a fetch implementation so requests to private hosts are refused and redirects are not followed.
 * The default global fetch is replaced by `pinnedFetch` (connect-time address check). An injected
 * fetch (tests, custom transports) keeps the resolve-then-request check.
 */
function guardFetch(fetchImpl: typeof fetch): typeof fetch {
  if (fetchImpl === globalThis.fetch) return pinnedFetch;
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let target: URL;
    try {
      target = new URL(href);
    } catch {
      throw new MultiAccountSyncError('INVALID_MOX_CONFIG', 'Invalid Mox base URL', 400);
    }
    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
      throw new MultiAccountSyncError('INVALID_MOX_CONFIG', 'Mox base URL must use HTTP(S)', 400);
    }
    await assertHostResolvesPublic(target.hostname);
    return fetchImpl(input, { ...init, redirect: 'manual' });
  }) as typeof fetch;
}

export type MailProviderType = 'QUANT_MOX' | 'GMAIL_OAUTH' | 'OUTLOOK_GRAPH' | 'CUSTOM_IMAP';

export interface ProviderMetadata {
  readonly provider: MailProviderType;
  readonly displayName: string;
  readonly badgeColor: string;
  readonly protocol: 'mox-webapi' | 'gmail-rest-oauth2' | 'ms-graph-oauth2' | 'imap-smtp';
  readonly cursorField: 'uidValidity' | 'historyId' | 'deltaToken';
}

export const MAIL_PROVIDER_CATALOG: Readonly<Record<MailProviderType, ProviderMetadata>> = {
  QUANT_MOX: {
    provider: 'QUANT_MOX',
    displayName: 'QuantMail',
    badgeColor: '#FF7A00',
    protocol: 'mox-webapi',
    cursorField: 'uidValidity',
  },
  GMAIL_OAUTH: {
    provider: 'GMAIL_OAUTH',
    displayName: 'Google Gmail (OAuth 2.0)',
    badgeColor: '#EA4335',
    protocol: 'gmail-rest-oauth2',
    cursorField: 'historyId',
  },
  OUTLOOK_GRAPH: {
    provider: 'OUTLOOK_GRAPH',
    displayName: 'Microsoft Outlook (Graph)',
    badgeColor: '#0078D4',
    protocol: 'ms-graph-oauth2',
    cursorField: 'deltaToken',
  },
  CUSTOM_IMAP: {
    provider: 'CUSTOM_IMAP',
    displayName: 'Custom IMAP / SMTP',
    badgeColor: '#6B7280',
    protocol: 'imap-smtp',
    cursorField: 'uidValidity',
  },
} as const;

export interface AccountCredentials {
  /** OAuth 2.0 access token (Gmail / Outlook Graph) */
  accessToken?: string;
  /** OAuth 2.0 refresh token (Gmail / Outlook Graph) */
  refreshToken?: string;
  /** ISO-8601 access token expiry timestamp */
  tokenExpiresAt?: string;
  /** OAuth client identifier / secret if delegated */
  clientId?: string;
  clientSecret?: string;
  /** Microsoft Entra tenant id (defaults to `common`) */
  tenantId?: string;
  /** IMAP / SMTP or Mox WebAPI credentials */
  imapHost?: string;
  imapPort?: number;
  smtpHost?: string;
  smtpPort?: number;
  tls?: boolean;
  username?: string;
  password?: string;
  moxBaseUrl?: string;
  moxApiKey?: string;
}

export interface EncryptedCredentialEnvelope {
  readonly algorithm: 'aes-256-gcm';
  readonly keyId: string;
  /** 12-byte random IV encoded as 24 hex characters */
  readonly ivHex: string;
  /** 16-byte GCM authentication tag encoded as 32 hex characters */
  readonly authTagHex: string;
  /** Base64-encoded AES-256-GCM ciphertext */
  readonly ciphertextB64: string;
  readonly encryptedAt: string;
}

export interface MailAlias {
  email: string;
  displayName?: string;
  isDefault?: boolean;
  verified: boolean;
}

interface ProviderItem {
  id: string;
  unread?: boolean;
}

/** Only IDs and read state, never message content. Apply `end` only once pending is empty. */
interface ProviderPage {
  kind: 'list' | 'history' | 'graph';
  pending: ProviderItem[];
  next?: string;
  end?: string;
}

interface VaultedCursor {
  kind: 'oauth-sync-v1';
  provider: MailProviderType;
  email: string;
  cursor: SyncCursor;
}

/** Per-folder checkpoint. Gmail uses `historyId`; Graph uses `deltaToken`. */
export interface FolderCursor {
  page?: ProviderPage;
  historyId?: string;
  deltaToken?: string;
}

export interface SyncCursor {
  mailbox?: string;
  page?: ProviderPage;
  hasMore?: boolean;
  /** Gmail incremental sync cursor (`users.history.list`) */
  historyId?: string;
  /** Microsoft Graph incremental sync cursor (`/messages/delta`) */
  deltaToken?: string;
  /** IMAP / Mox UIDVALIDITY namespace identifier */
  uidValidity?: number;
  /** Highest synced IMAP UID within current `uidValidity` */
  lastUid?: number;
  /** Optional IMAP CONDSTORE HIGHESTMODSEQ */
  modSeq?: string;
  lastSyncedAt?: string;
  syncedMessageCount: number;
  requiresFullResync: boolean;
  syncState: 'IDLE' | 'SYNCING' | 'ERROR';
  lastError?: string | null;
  /** Checkpoints keyed by folder, at most 32. The top-level `mailbox`/`page`/`historyId`/`deltaToken` mirror the last folder synced. */
  folderCursors?: Record<string, FolderCursor>;
}

export interface RedactedMailAccount {
  accountId: string;
  ownerId: string;
  provider: MailProviderType;
  providerName: string;
  badgeColor: string;
  email: string;
  displayName: string;
  aliases: MailAlias[];
  status: AccountStatus;
  hasCredentials: boolean;
  /** True when the account was restored without credentials and must be reconnected by the user. */
  needsReauth?: boolean;
  credentialVault: {
    algorithm: 'aes-256-gcm';
    keyId: string;
    encryptedAt: string;
    fingerprint: string;
  };
  syncCursor: SyncCursor;
  createdAt: string;
  updatedAt: string;
}

export interface ConnectAccountRequest {
  accountId?: string;
  ownerId: string;
  provider: MailProviderType;
  email: string;
  displayName?: string;
  aliases?: Array<{ email: string; displayName?: string; isDefault?: boolean; verified?: boolean }>;
  credentials: AccountCredentials;
  initialCursor?: Partial<Pick<SyncCursor, 'historyId' | 'deltaToken' | 'uidValidity' | 'lastUid' | 'modSeq'>>;
}

export interface SyncCursorPatch {
  mailbox?: string;
  page?: ProviderPage;
  hasMore?: boolean;
  historyId?: string;
  deltaToken?: string;
  uidValidity?: number;
  lastUid?: number;
  modSeq?: string;
  syncedDeltaCount?: number;
  syncState?: 'IDLE' | 'SYNCING' | 'ERROR';
  lastError?: string | null;
  syncedAt?: string;
}

export interface ResolveSenderRequest {
  ownerId: string;
  accountId?: string;
  requestedFrom?: string;
  /** Raw recipient headers (`To`, `Cc`, `Delivered-To`) from the message being replied to */
  replyToHeaders?: string[];
}

export interface ResolvedSenderIdentity {
  accountId: string;
  provider: MailProviderType;
  badgeColor: string;
  email: string;
  displayName: string;
  formattedFrom: string;
  matchedBy: 'REQUESTED_ALIAS' | 'REPLY_HEADER_MATCH' | 'ACCOUNT_DEFAULT' | 'PRIMARY_ACCOUNT';
}

interface StoredAccountRecord {
  accountId: string;
  ownerId: string;
  provider: MailProviderType;
  email: string;
  displayName: string;
  aliases: MailAlias[];
  status: AccountStatus;
  encryptedCredentials: EncryptedCredentialEnvelope;
  credentialFingerprint: string;
  /** False for accounts restored from persistence without usable credentials. */
  hasCredentials: boolean;
  syncCursor: SyncCursor;
  createdAt: string;
  updatedAt: string;
}

function resolveMasterKey(masterKey?: Buffer | string): Buffer {
  if (!masterKey) {
    return randomBytes(32);
  }
  if (Buffer.isBuffer(masterKey)) {
    if (masterKey.length !== 32) {
      throw new MultiAccountSyncError(
        'INVALID_VAULT_KEY',
        `AES-256-GCM master key must be exactly 32 bytes (received ${masterKey.length})`,
        500,
      );
    }
    return Buffer.from(masterKey);
  }

  const trimmed = masterKey.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const asBase64 = Buffer.from(trimmed, 'base64');
  if (asBase64.length === 32) {
    return asBase64;
  }

  throw new MultiAccountSyncError(
    'INVALID_VAULT_KEY',
    'AES-256-GCM master key string must be 64 hex chars or 32-byte base64',
    500,
  );
}

/**
 * Real AES-256-GCM credential vault binding every ciphertext with a unique
 * random 12-byte IV, 16-byte GCM authentication tag, and AAD strictly bound to
 * `${accountId}:${ownerId}`.
 */
export class CredentialVault {
  private readonly masterKey: Buffer;
  readonly keyId: string;

  constructor(options: { masterKey?: Buffer | string; keyId?: string } = {}) {
    this.masterKey = resolveMasterKey(options.masterKey);
    this.keyId = options.keyId?.trim() || `kv-${createHash('sha256').update(this.masterKey).digest('hex').slice(0, 12)}`;
  }

  private buildAad(accountId: string, ownerId: string): Buffer {
    if (!accountId.trim() || !ownerId.trim()) {
      throw new MultiAccountSyncError('INVALID_AAD_CONTEXT', 'Both accountId and ownerId are required for AAD binding', 400);
    }
    return Buffer.from(`${accountId}:${ownerId}`, 'utf8');
  }

  encrypt(credentials: AccountCredentials | VaultedCursor, accountId: string, ownerId: string): EncryptedCredentialEnvelope {
    const iv = randomBytes(12); // Strict 96-bit NIST-recommended GCM IV
    const aad = this.buildAad(accountId, ownerId);
    const cipher = createCipheriv('aes-256-gcm', this.masterKey, iv, { authTagLength: 16 });
    cipher.setAAD(aad);

    const plaintext = Buffer.from(JSON.stringify(credentials), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return {
      algorithm: 'aes-256-gcm',
      keyId: this.keyId,
      ivHex: iv.toString('hex'),
      authTagHex: authTag.toString('hex'),
      ciphertextB64: encrypted.toString('base64'),
      encryptedAt: new Date().toISOString(),
    };
  }

  decrypt<T extends AccountCredentials | VaultedCursor = AccountCredentials>(
    envelope: EncryptedCredentialEnvelope, accountId: string, ownerId: string,
  ): T {
    if (envelope.algorithm !== 'aes-256-gcm') {
      throw new MultiAccountSyncError('UNSUPPORTED_CIPHER', `Unsupported vault algorithm '${envelope.algorithm}'`, 500);
    }
    if (!/^[0-9a-fA-F]{24}$/.test(envelope.ivHex)) {
      throw new MultiAccountSyncError('INVALID_IV', 'AES-256-GCM IV must be exactly 12 bytes (24 hex chars)', 500);
    }
    if (!/^[0-9a-fA-F]{32}$/.test(envelope.authTagHex)) {
      throw new MultiAccountSyncError('INVALID_AUTH_TAG', 'AES-256-GCM auth tag must be exactly 16 bytes (32 hex chars)', 500);
    }

    const iv = Buffer.from(envelope.ivHex, 'hex');
    const authTag = Buffer.from(envelope.authTagHex, 'hex');
    const ciphertext = Buffer.from(envelope.ciphertextB64, 'base64');
    const aad = this.buildAad(accountId, ownerId);

    try {
      const decipher = createDecipheriv('aes-256-gcm', this.masterKey, iv, { authTagLength: 16 });
      decipher.setAAD(aad);
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      return JSON.parse(decrypted) as T;
    } catch {
      throw new MultiAccountSyncError(
        'CREDENTIAL_DECRYPTION_FAILED',
        'AES-256-GCM credential authentication failed (tampered ciphertext, invalid tag, or mismatched accountId:ownerId AAD)',
        403,
      );
    }
  }
}

function normalizeEmail(input: string): string {
  const parsed = parseEmailAddress(input);
  const email = (parsed?.address ?? input).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new MultiAccountSyncError('INVALID_EMAIL', `Invalid email address '${input}'`, 400);
  }
  return email;
}

function formatFromHeader(displayName: string, email: string): string {
  const cleanName = displayName.replace(/[\r\n"]/g, '').trim();
  if (!cleanName) {
    return email;
  }
  if (/[,;<>]/.test(cleanName)) {
    return `"${cleanName}" <${email}>`;
  }
  return `${cleanName} <${email}>`;
}

function validateProviderCredentials(provider: MailProviderType, credentials: AccountCredentials): void {
  if (!credentials || typeof credentials !== 'object') {
    throw new MultiAccountSyncError('MISSING_CREDENTIALS', 'Account credentials payload is required', 400);
  }

  switch (provider) {
    case 'GMAIL_OAUTH':
    case 'OUTLOOK_GRAPH': {
      if (!credentials.accessToken?.trim() && !credentials.refreshToken?.trim()) {
        throw new MultiAccountSyncError(
          'INVALID_OAUTH_CREDENTIALS',
          `${provider} requires at least an OAuth accessToken or refreshToken`,
          400,
        );
      }
      break;
    }
    case 'CUSTOM_IMAP': {
      if (!credentials.imapHost?.trim() || !credentials.username?.trim() || !credentials.password) {
        throw new MultiAccountSyncError(
          'INVALID_IMAP_CREDENTIALS',
          'CUSTOM_IMAP requires imapHost, username, and password',
          400,
        );
      }
      break;
    }
    case 'QUANT_MOX': {
      if (!credentials.moxApiKey?.trim() && !credentials.password) {
        throw new MultiAccountSyncError(
          'INVALID_MOX_CREDENTIALS',
          'QUANT_MOX requires moxApiKey or password',
          400,
        );
      }
      break;
    }
  }
}

export type AccountStatus = 'CONNECTED' | 'SYNC_ERROR' | 'DISCONNECTED' | 'NEEDS_REAUTH';

/** Persisted account metadata used to re-register an account after a process restart. */
export interface RestoreAccountRequest {
  accountId: string;
  ownerId: string;
  provider: MailProviderType;
  email: string;
  displayName?: string;
  aliases?: MailAlias[];
  /** Only supplied by trusted persistence when an explicit vault key is configured. */
  oauthEnvelope?: unknown;
  syncCursor?: unknown;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
}

// ---------------------------------------------------------------------------
// Live transport: shared contracts
// ---------------------------------------------------------------------------

export interface SyncAttachment {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  contentBase64?: string;
}

/** A single message materialized from a live provider transport. */
export interface SyncMessageEnvelope {
  provider: MailProviderType;
  /** Provider-native identifier (Gmail id, Graph id, IMAP UID as string) */
  providerMessageId: string;
  messageId: string;
  raw: string;
  parsed: ParsedRawEmail;
  unread?: boolean;
  folder: string;
  uid?: number;
  flags: string[];
}

/** A provider message that was deleted or tombstoned. Reported only; the inbox is not updated from it yet. */
export interface RemovedMessageRef {
  providerMessageId: string;
  mailbox: string;
  reason: 'deleted' | 'removed';
}

interface ProviderSyncOutcome {
  messages: SyncMessageEnvelope[];
  patch: SyncCursorPatch;
  requiresFullResync: boolean;
  removed?: RemovedMessageRef[];
}

export interface LiveSyncOptions {
  /** Injectable fetch implementation (native `fetch` by default) */
  fetchImpl?: typeof fetch;
  /** Per-request / per-command timeout in milliseconds */
  timeoutMs?: number;
  /** Maximum messages to materialize in this sync pass (1..500, default 50) */
  maxMessages?: number;
  /** Gmail label id, Graph folder id, or IMAP mailbox name */
  mailbox?: string;
  /** Abort signal composed with the configured timeout */
  signal?: AbortSignal;
  /** Invoked for each message before the cursor advances */
  onMessage?: (message: SyncMessageEnvelope) => void | Promise<void>;
  /** Invoked for each deleted or tombstoned message, before the cursor advances */
  onMessageRemoved?: (ref: RemovedMessageRef) => void | Promise<void>;
  /** IMAP client factory override (tests / custom transports) */
  imapClientFactory?: ImapClientFactory;
  /** Internal resume path for non-OAuth accounts retaining their credentials. */
  resume?: boolean;
  /** Force a full mailbox resync even when a cursor exists */
  forceFullResync?: boolean;
}

export interface LiveSyncResult {
  accountId: string;
  provider: MailProviderType;
  messages: SyncMessageEnvelope[];
  syncedCount: number;
  hasMore: boolean;
  cursor: SyncCursorPatch;
  requiresFullResync: boolean;
  warnings: string[];
  /** Provider IDs reported removed in this pass. */
  removedIds?: string[];
  startedAt: string;
  finishedAt: string;
}

export interface SendAccountMailAttachment {
  filename: string;
  contentType?: string;
  contentBase64: string;
}

export interface SendAccountMailRequest {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body?: string;
  htmlBody?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  headers?: Record<string, string>;
  attachments?: SendAccountMailAttachment[];
}

export interface SendAccountMailResult {
  provider: MailProviderType;
  messageId: string;
  accepted: string[];
  rejected: Array<{ recipient: string; code: string; message: string }>;
  submitId?: string;
}

/** Minimal IMAP client surface so transports are injectable without sockets. */
export interface ImapClientLike {
  connect(): Promise<void>;
  login(): Promise<void>;
  selectMailbox(mailbox: string): Promise<{ exists: number; uidValidity: number }>;
  searchUids(minUid: number): Promise<number[]>;
  fetchMessages(uids: number[]): Promise<ImapFetchResult[]>;
  logout(): Promise<void>;
  close(): Promise<void>;
}

export interface ImapClientFactoryOptions {
  host: string;
  port: number;
  username: string;
  password: string;
  tls: boolean;
  servername?: string;
  rejectUnauthorized?: boolean;
  timeoutMs: number;
}

export type ImapClientFactory = (options: ImapClientFactoryOptions) => ImapClientLike;

export interface SmtpClientFactoryOptions {
  host: string;
  port: number;
  username?: string;
  password?: string;
  tls: boolean;
  servername?: string;
  rejectUnauthorized?: boolean;
  timeoutMs: number;
}

export type SmtpClientFactory = (options: SmtpClientFactoryOptions) => SmtpClientLike;

export interface SmtpClientLike {
  send(request: SmtpOutboundMessage): Promise<SmtpSendResult>;
  /** Optional connection probe (connect, TLS, AUTH, QUIT) that sends no message. */
  verify?(): Promise<void>;
}

export interface TestAccountConnectionRequest {
  credentials: AccountCredentials;
  /** Total budget per probe in milliseconds (default 8000). */
  timeoutMs?: number;
  /** Provider hint. Inferred from the credentials when omitted. */
  provider?: MailProviderType;
}

export interface ConnectionProbeResult {
  ok: boolean;
  /** Stable error code only. Never contains credentials or server text. */
  error?: string;
}

export interface TestAccountConnectionResult {
  imap: ConnectionProbeResult;
  smtp: ConnectionProbeResult;
}

export interface ResumeAccountResult {
  account: RedactedMailAccount;
  sync: LiveSyncResult | null;
  syncError?: string;
}

export type AccountSenderSendResult = MoxSendResult & {
  accountProvider: MailProviderType;
  accepted: string[];
  rejected: Array<{ recipient: string; code: string; message: string }>;
};

/** SmartInboxEngine-compatible sender (`MoxClientPort`) bound to one connected account. */
export interface AccountSender extends MoxClientPort {
  readonly accountId: string;
  readonly provider: Exclude<MailProviderType, 'QUANT_MOX'>;
  sendMessage(request: MoxSendRequest): Promise<AccountSenderSendResult>;
}

const DEFAULT_CONNECTION_TEST_TIMEOUT_MS = 8_000;

export interface MoxInboxPort {
  listInbox(params: {
    cursor?: number;
    maxMessages: number;
  }): Promise<{ messages: Array<{ raw: string; folder?: string }>; nextCursor?: number }>;
}

export interface MultiAccountSyncEngineOptions {
  vault?: CredentialVault;
  masterKey?: Buffer | string;
  /** Default fetch implementation for every live transport call */
  fetchImpl?: typeof fetch;
  /** Injectable clock for deterministic cursors */
  now?: () => Date;
  /** IMAP client factory override */
  imapClientFactory?: ImapClientFactory;
  /** SMTP client factory override */
  smtpClientFactory?: SmtpClientFactory;
  /** Optional Mox inbox reader (falls back to the internal ingest cursor) */
  moxInbox?: MoxInboxPort;
}

// ---------------------------------------------------------------------------
// Low-level protocol helpers
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 20_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, code: string, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new MultiAccountSyncError(code, message, 504));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

function deadlineFor(timeoutMs: number): number {
  return Date.now() + Math.max(1, timeoutMs);
}

/** Incrementally buffered line/byte reader shared by the IMAP and SMTP clients. */
class SocketLineBuffer {
  private buffer = Buffer.alloc(0);
  private failure: Error | null = null;
  private ended = false;
  private wake: (() => void) | null = null;

  attach(socket: Socket): void {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.notify();
    });
    socket.on('error', (err: Error) => {
      this.failure = err;
      this.notify();
    });
    socket.on('close', () => {
      this.ended = true;
      this.notify();
    });
  }

  resetFailure(): void {
    this.failure = null;
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  private async wait(deadline: number, code: string, description: string): Promise<void> {
    if (this.failure) {
      throw new MultiAccountSyncError(code, `${description}: ${this.failure.message}`, 502);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new MultiAccountSyncError(code, `${description}: deadline exceeded`, 504);
    }
    if (this.ended) {
      throw new MultiAccountSyncError(code, `${description}: connection closed`, 502);
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.wake = null;
        reject(new MultiAccountSyncError(code, `${description}: deadline exceeded`, 504));
      }, remaining);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  async readLine(deadline: number, code: string, description: string): Promise<string> {
    for (;;) {
      const idx = this.buffer.indexOf('\r\n');
      if (idx !== -1) {
        const line = this.buffer.subarray(0, idx).toString('latin1');
        this.buffer = this.buffer.subarray(idx + 2);
        return line;
      }
      await this.wait(deadline, code, description);
    }
  }

  async readBytes(count: number, deadline: number, code: string, description: string): Promise<Buffer> {
    while (this.buffer.length < count) {
      await this.wait(deadline, code, description);
    }
    const bytes = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(count);
    return Buffer.from(bytes);
  }

  async discard(count: number, deadline: number, code: string, description: string): Promise<void> {
    if (count <= 0) return;
    await this.readBytes(count, deadline, code, description);
  }
}

function escapeImapQuoted(value: string): string {
  return value.replace(/[\u0000\r\n]+/g, '').replace(/([\\"])/g, '\\$1');
}

/**
 * Header values are single lines. CR/LF (and NUL, other C0 controls, NEL, and the
 * Unicode line/paragraph separators some parsers treat as breaks) would let a value
 * start a new header or end the header block, so they fold to a space.
 */
const HEADER_CONTROL_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g;

function stripCrLf(value: string): string {
  return value.replace(HEADER_CONTROL_RE, ' ').trim();
}

function isPrintableAscii(value: string): boolean {
  return /^[\x20-\x7e]*$/.test(value);
}

function encodeMimeHeader(value: string): string {
  const clean = stripCrLf(value);
  if (isPrintableAscii(clean)) {
    return clean;
  }
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function quoteMimeString(value: string): string {
  return `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/** RFC 5322 quoted display name, or an RFC 2047 encoded-word for non-ASCII names. */
function formatDisplayName(name: string): string {
  const clean = stripCrLf(name);
  if (!clean) return '';
  return isPrintableAscii(clean) ? quoteMimeString(clean) : encodeMimeHeader(clean);
}

function formatMailboxHeader(raw: string): string {
  const parsed = parseEmailAddress(raw);
  if (!parsed) {
    // No address at all: keep the text but never let it split into extra mailboxes.
    return stripCrLf(raw).replace(/[,<>"]/g, ' ').trim();
  }
  const name = parsed.name ? formatDisplayName(parsed.name) : '';
  return name ? `${name} <${parsed.address}>` : parsed.address;
}

/**
 * Headers buildMimeMessage writes itself. A caller-supplied copy would duplicate them
 * (two From/To lines, a second Content-Type that changes how the body parses).
 */
const RESERVED_CUSTOM_HEADERS = new Set([
  'from', 'to', 'cc', 'bcc', 'date', 'subject', 'message-id', 'in-reply-to', 'references',
  'mime-version',
]);

function isReservedCustomHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return RESERVED_CUSTOM_HEADERS.has(lower) || lower.startsWith('content-');
}

function safeAttachmentContentType(value: string | undefined): string {
  const clean = stripCrLf(value ?? '').toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(clean) ? clean : 'application/octet-stream';
}

function attachmentNameParam(filename: string): string {
  return isPrintableAscii(filename)
    ? `name=${quoteMimeString(filename)}`
    : `name="=?UTF-8?B?${Buffer.from(filename, 'utf8').toString('base64')}?="`;
}

function attachmentFilenameParam(filename: string): string {
  if (isPrintableAscii(filename)) return `filename=${quoteMimeString(filename)}`;
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `filename*=UTF-8''${encoded}`;
}

/**
 * SMTP envelope path. A value that is not a parseable address is sent as-is by the old
 * code, so `x> SIZE=1` or whitespace could inject ESMTP parameters; reject it instead.
 */
export function smtpEnvelopeAddress(value: string, code: string): string {
  const address = (parseEmailAddress(value)?.address ?? value).trim();
  if (!address || !address.includes('@') || /[\s<>,;"\u0000-\u001f\u007f\u0085\u2028\u2029]/.test(address)) {
    throw new MultiAccountSyncError(code, `Invalid SMTP envelope address: ${JSON.stringify(stripCrLf(value))}`, 400);
  }
  return address;
}

function formatAddressHeader(values: string[]): string {
  return values.map(formatMailboxHeader).join(', ');
}

function wrapBase64(value: string): string {
  return (value.match(/.{1,76}/g) ?? []).join('\r\n');
}

export interface BuildMimeMessageInput {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text?: string;
  html?: string;
  messageId: string;
  inReplyTo?: string;
  references?: string[];
  headers?: Record<string, string>;
  attachments?: SendAccountMailAttachment[];
}

/**
 * Builds an RFC 5322 / MIME 1.0 message with optional multipart/alternative body
 * and multipart/mixed base64 attachments. Zero dependencies.
 */
export function buildMimeMessage(input: BuildMimeMessageInput): string {
  const lines: string[] = [
    `From: ${formatMailboxHeader(input.from)}`,
    `To: ${formatAddressHeader(input.to)}`,
  ];
  if (input.cc && input.cc.length > 0) lines.push(`Cc: ${formatAddressHeader(input.cc)}`);
  if (input.bcc && input.bcc.length > 0) lines.push(`Bcc: ${formatAddressHeader(input.bcc)}`);
  lines.push(`Date: ${new Date().toUTCString()}`);
  lines.push(`Subject: ${encodeMimeHeader(input.subject)}`);
  lines.push(`Message-ID: ${stripCrLf(input.messageId)}`);
  if (input.inReplyTo) lines.push(`In-Reply-To: ${stripCrLf(input.inReplyTo)}`);
  if (input.references && input.references.length > 0) {
    lines.push(`References: ${input.references.map(stripCrLf).join(' ')}`);
  }
  for (const [key, value] of Object.entries(input.headers ?? {})) {
    const safeKey = key.replace(/[^A-Za-z0-9-]/g, '');
    if (!safeKey || isReservedCustomHeader(safeKey)) continue;
    lines.push(`${safeKey}: ${stripCrLf(String(value ?? ''))}`);
  }
  lines.push('MIME-Version: 1.0');

  const text = input.text ?? '';
  const html = input.html;
  const attachments = input.attachments ?? [];

  const alternative = (): { headers: string[]; body: string } => {
    if (html) {
      const boundary = `quant-alt-${randomUUID()}`;
      const body = [
        `--${boundary}`,
        'Content-Type: text/plain; charset="utf-8"',
        'Content-Transfer-Encoding: base64',
        '',
        wrapBase64(Buffer.from(text, 'utf8').toString('base64')),
        `--${boundary}`,
        'Content-Type: text/html; charset="utf-8"',
        'Content-Transfer-Encoding: base64',
        '',
        wrapBase64(Buffer.from(html, 'utf8').toString('base64')),
        `--${boundary}--`,
        '',
      ].join('\r\n');
      return {
        headers: ['Content-Type: multipart/alternative; boundary="' + boundary + '"'],
        body,
      };
    }
    return {
      headers: [
        'Content-Type: text/plain; charset="utf-8"',
        'Content-Transfer-Encoding: base64',
      ],
      body: wrapBase64(Buffer.from(text, 'utf8').toString('base64')),
    };
  };

  if (attachments.length === 0) {
    const alt = alternative();
    lines.push(...alt.headers, '', alt.body);
    return lines.join('\r\n');
  }

  const mixedBoundary = `quant-mixed-${randomUUID()}`;
  const alt = alternative();
  const parts: string[] = [
    `--${mixedBoundary}`,
    ...alt.headers,
    '',
    alt.body,
  ];

  for (const attachment of attachments) {
    const contentType = safeAttachmentContentType(attachment.contentType);
    const filename = stripCrLf(attachment.filename || '') || 'attachment.bin';
    parts.push(
      `--${mixedBoundary}`,
      `Content-Type: ${contentType}; ${attachmentNameParam(filename)}`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; ${attachmentFilenameParam(filename)}`,
      '',
      wrapBase64(attachment.contentBase64.replace(/\s+/g, '')),
    );
  }
  parts.push(`--${mixedBoundary}--`, '');

  lines.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`, '', ...parts);
  return lines.join('\r\n');
}

// ---------------------------------------------------------------------------
// IMAP4rev1 TLS / STARTTLS client (zero dependencies)
// ---------------------------------------------------------------------------

export interface ImapTlsClientOptions {
  host: string;
  port?: number;
  username: string;
  password: string;
  /** `true` = implicit TLS (993), `false` = cleartext; omitted = STARTTLS on 143 */
  tls?: boolean;
  implicitTls?: boolean;
  starttls?: boolean;
  servername?: string;
  rejectUnauthorized?: boolean;
  timeoutMs?: number;
}

export interface ImapFetchResult {
  uid: number;
  flags: string[];
  raw: string;
}

interface ImapFrame {
  text: string;
  literal?: Buffer;
}

interface ImapCommandResult {
  ok: boolean;
  status: string;
  frames: ImapFrame[];
}

/**
 * Lightweight IMAP4rev1 client supporting implicit TLS and STARTTLS upgrade,
 * `LOGIN`, `SELECT`, `UID SEARCH`, `UID FETCH ... BODY.PEEK[]`, and `LOGOUT`
 * with a hard per-command deadline.
 */
export class ImapTlsClient implements ImapClientLike {
  private readonly host: string;
  private readonly port: number;
  private readonly username: string;
  private readonly password: string;
  private readonly implicitTls: boolean;
  private readonly useStarttls: boolean;
  private readonly servername: string;
  private readonly rejectUnauthorized: boolean;
  private readonly timeoutMs: number;
  private readonly reader = new SocketLineBuffer();
  private socket: Socket | TLSSocket | null = null;
  private tagCounter = 0;

  constructor(options: ImapTlsClientOptions) {
    if (!options.host?.trim()) {
      throw new MultiAccountSyncError('INVALID_IMAP_CONFIG', 'IMAP host is required', 400);
    }
    if (!options.username?.trim() || !options.password) {
      throw new MultiAccountSyncError('INVALID_IMAP_CONFIG', 'IMAP username and password are required', 400);
    }
    const port = options.port ?? (options.tls === true ? 993 : 143);
    this.host = options.host.trim();
    this.port = port;
    this.username = options.username;
    this.password = options.password;
    this.implicitTls = (options.implicitTls ?? (options.tls === true && port !== 143)) || port === 993;
    this.useStarttls =
      options.starttls ?? (!this.implicitTls && options.tls !== false && (port === 143 || options.tls === true));
    this.servername = options.servername ?? this.host;
    this.rejectUnauthorized = options.rejectUnauthorized ?? true;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async connect(): Promise<void> {
    // Literal IPs skip the socket lookup, so they are checked here; hostnames are checked by guardedLookup.
    assertAllowedHost(this.host);
    const implicit = this.implicitTls;
    const socket = implicit
      ? tlsConnect({
          host: this.host,
          port: this.port,
          servername: this.servername,
          rejectUnauthorized: this.rejectUnauthorized,
          lookup: guardedLookup,
        })
      : createConnection({ host: this.host, port: this.port, lookup: guardedLookup });

    socket.setNoDelay(true);
    this.socket = socket;
    this.reader.attach(socket);

    await withTimeout(
      new Promise<void>((resolve, reject) => {
        const event = implicit ? 'secureConnect' : 'connect';
        socket.once(event as 'connect', () => resolve());
        socket.once('error', reject);
      }),
      this.timeoutMs,
      'IMAP_CONNECT_FAILED',
      'Unable to connect to the IMAP server',
    );

    const greeting = await this.readFrame();
    if (!/^\* (?:OK|PREAUTH)\b/i.test(greeting.text)) {
      throw new MultiAccountSyncError(
        'IMAP_GREETING_REJECTED',
        `IMAP server rejected the connection: ${greeting.text}`,
        502,
      );
    }

    if (this.useStarttls) {
      await this.commandOk('CAPABILITY');
      await this.commandOk('STARTTLS');
      const upgraded = tlsConnect({
        socket: socket as TLSSocket,
        servername: this.servername,
        rejectUnauthorized: this.rejectUnauthorized,
      });
      upgraded.setNoDelay(true);
      this.socket = upgraded;
      this.reader.resetFailure();
      this.reader.attach(upgraded);
      await withTimeout(
        new Promise<void>((resolve, reject) => {
          upgraded.once('secureConnect', () => resolve());
          upgraded.once('error', reject);
        }),
        this.timeoutMs,
        'IMAP_STARTTLS_FAILED',
        'IMAP STARTTLS upgrade failed',
      );
    }
  }

  async login(): Promise<void> {
    if (!this.socket) {
      throw new MultiAccountSyncError('IMAP_NOT_CONNECTED', 'IMAP client is not connected', 409);
    }
    const user = escapeImapQuoted(this.username);
    const pass = escapeImapQuoted(this.password);
    await this.commandOk(`LOGIN "${user}" "${pass}"`);
  }

  async selectMailbox(mailbox: string): Promise<{ exists: number; uidValidity: number }> {
    const safeMailbox = escapeImapQuoted(mailbox || 'INBOX');
    const result = await this.commandOk(`SELECT "${safeMailbox}"`);
    let exists = 0;
    let uidValidity = 0;
    for (const frame of result.frames) {
      const existsMatch = /^\* (\d+) EXISTS\b/i.exec(frame.text);
      if (existsMatch?.[1]) {
        exists = Number.parseInt(existsMatch[1], 10);
      }
      const uidMatch = /\[UIDVALIDITY (\d+)\]/i.exec(frame.text);
      if (uidMatch?.[1]) {
        uidValidity = Number.parseInt(uidMatch[1], 10);
      }
    }
    return { exists, uidValidity };
  }

  async searchUids(minUid: number): Promise<number[]> {
    const range = minUid > 1 ? `${minUid}:*` : '1:*';
    const result = await this.commandOk(`UID SEARCH UID ${range}`);
    const uids = new Set<number>();
    for (const frame of result.frames) {
      const match = /^\* SEARCH\b(.*)$/i.exec(frame.text);
      if (!match) continue;
      for (const token of (match[1] ?? '').trim().split(/\s+/)) {
        if (!/^\d+$/.test(token)) continue;
        const uid = Number.parseInt(token, 10);
        if (uid >= minUid) uids.add(uid);
      }
    }
    return [...uids].sort((a, b) => a - b);
  }

  async fetchMessages(uids: number[]): Promise<ImapFetchResult[]> {
    const results: ImapFetchResult[] = [];
    for (const uid of uids) {
      const result = await this.commandOk(`UID FETCH ${uid} (UID FLAGS BODY.PEEK[])`);
      for (const frame of result.frames) {
        if (!/^\* \d+ FETCH\b/i.test(frame.text)) continue;
        const uidMatch = /\bUID (\d+)/i.exec(frame.text);
        const flagsMatch = /\bFLAGS \(([^)]*)\)/i.exec(frame.text);
        const resolvedUid = uidMatch?.[1] ? Number.parseInt(uidMatch[1], 10) : uid;
        results.push({
          uid: resolvedUid,
          flags: (flagsMatch?.[1] ?? '')
            .trim()
            .split(/\s+/)
            .filter(Boolean),
          raw: frame.literal ? frame.literal.toString('utf8') : '',
        });
      }
    }
    return results;
  }

  async logout(): Promise<void> {
    try {
      await this.commandOk('LOGOUT');
    } catch {
      // A dropped socket after LOGOUT is the normal case; never surface it.
    }
    await this.close();
  }

  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (socket && !socket.destroyed) {
      socket.destroy();
    }
    await Promise.resolve();
  }

  private async commandOk(command: string): Promise<ImapCommandResult> {
    const result = await this.command(command);
    if (!result.ok) {
      throw new MultiAccountSyncError(
        'IMAP_COMMAND_FAILED',
        `IMAP ${command.split(' ')[0]} failed: ${result.status}`,
        502,
      );
    }
    return result;
  }

  private async command(command: string): Promise<ImapCommandResult> {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      throw new MultiAccountSyncError('IMAP_NOT_CONNECTED', 'IMAP client is not connected', 409);
    }
    const tag = `Q${++this.tagCounter}`;
    const deadline = deadlineFor(this.timeoutMs);
    socket.write(`${tag} ${command}\r\n`);

    const frames: ImapFrame[] = [];
    for (;;) {
      const frame = await this.readFrame(deadline);
      frames.push(frame);
      if (frame.text.startsWith(`${tag} `)) {
        const status = frame.text.slice(tag.length + 1).trim();
        return { ok: /^OK\b/i.test(status), status, frames };
      }
      if (/^\* BYE\b/i.test(frame.text)) {
        return { ok: false, status: frame.text, frames };
      }
    }
  }

  private async readFrame(deadline = deadlineFor(this.timeoutMs)): Promise<ImapFrame> {
    const line = await this.reader.readLine(deadline, 'IMAP_TIMEOUT', 'Reading IMAP response');
    const literalMatch = /\{(\d+)\}$/.exec(line);
    if (!literalMatch?.[1]) {
      return { text: line };
    }
    const size = Number.parseInt(literalMatch[1], 10);
    const literal = await this.reader.readBytes(size, deadline, 'IMAP_TIMEOUT', 'Reading IMAP literal');
    // RFC 3501 terminates every literal with CRLF before the next response line.
    await this.reader.discard(2, deadline, 'IMAP_TIMEOUT', 'Reading IMAP literal terminator');
    return { text: line, literal };
  }
}

// ---------------------------------------------------------------------------
// SMTP TLS / STARTTLS client (zero dependencies)
// ---------------------------------------------------------------------------

export interface SmtpOutboundMessage {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text?: string;
  html?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  headers?: Record<string, string>;
  attachments?: SendAccountMailAttachment[];
}

export interface SmtpSendResult {
  messageId: string;
  accepted: string[];
  rejected: Array<{ recipient: string; code: string; message: string }>;
  provider: 'smtp';
}

export interface SmtpTlsClientOptions {
  host: string;
  port?: number;
  username?: string;
  password?: string;
  tls?: boolean;
  implicitTls?: boolean;
  servername?: string;
  rejectUnauthorized?: boolean;
  timeoutMs?: number;
  heloName?: string;
}

/**
 * Lightweight SMTP relay supporting `EHLO`, `AUTH PLAIN` / `AUTH LOGIN`,
 * `MAIL FROM`, `RCPT TO`, `DATA`, and `QUIT` over implicit TLS or STARTTLS.
 */
export class SmtpTlsClient implements SmtpClientLike {
  private readonly host: string;
  private readonly port: number;
  private readonly username?: string;
  private readonly password?: string;
  private readonly implicitTls: boolean;
  private readonly useStarttls: boolean;
  private readonly servername: string;
  private readonly rejectUnauthorized: boolean;
  private readonly timeoutMs: number;
  private readonly heloName: string;
  private readonly reader = new SocketLineBuffer();
  private socket: Socket | TLSSocket | null = null;

  constructor(options: SmtpTlsClientOptions) {
    if (!options.host?.trim()) {
      throw new MultiAccountSyncError('INVALID_SMTP_CONFIG', 'SMTP host is required', 400);
    }
    const port = options.port ?? (options.tls === false ? 25 : 587);
    this.host = options.host.trim();
    this.port = port;
    this.username = options.username;
    this.password = options.password;
    this.implicitTls = options.implicitTls ?? port === 465;
    this.useStarttls = !this.implicitTls && options.tls !== false;
    this.servername = options.servername ?? this.host;
    this.rejectUnauthorized = options.rejectUnauthorized ?? true;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.heloName = options.heloName ?? hostname() ?? 'quantmail.local';
  }

  async send(request: SmtpOutboundMessage): Promise<SmtpSendResult> {
    if (!Array.isArray(request.to) || request.to.length === 0) {
      throw new MultiAccountSyncError('INVALID_RECIPIENTS', 'At least one SMTP recipient is required', 400);
    }
    const messageId = request.messageId ?? `<${randomUUID()}@${this.localDomain(request.from)}>`;
    try {
      const ehlo = await this.greetAndSecure();
      if (this.username && this.password) {
        await this.authenticate(ehlo);
      }

      const fromAddress = smtpEnvelopeAddress(request.from, 'INVALID_SENDER');
      await this.expectCode(250, await this.request(`MAIL FROM:<${fromAddress}>`), 'MAIL FROM');

      const recipients = [...request.to, ...(request.cc ?? []), ...(request.bcc ?? [])]
        .filter((value) => typeof value === 'string' && value.trim() !== '')
        .map((value) => smtpEnvelopeAddress(value, 'INVALID_RECIPIENTS'));
      const accepted: string[] = [];
      const rejected: Array<{ recipient: string; code: string; message: string }> = [];
      for (const recipient of recipients) {
        const response = await this.request(`RCPT TO:<${recipient}>`);
        if (response.code === 250 || response.code === 251) {
          accepted.push(recipient);
        } else {
          rejected.push({ recipient, code: String(response.code), message: response.lines.join(' ') });
        }
      }
      if (accepted.length === 0) {
        throw new MultiAccountSyncError(
          'SMTP_ALL_RECIPIENTS_REJECTED',
          `SMTP relay rejected every recipient: ${rejected.map((r) => r.recipient).join(', ')}`,
          422,
        );
      }

      await this.expectCode(354, await this.request('DATA'), 'DATA');
      const mime = buildMimeMessage({
        from: request.from,
        to: request.to,
        cc: request.cc,
        bcc: request.bcc,
        subject: request.subject,
        text: request.text,
        html: request.html,
        messageId,
        inReplyTo: request.inReplyTo,
        references: request.references,
        headers: request.headers,
        attachments: request.attachments,
      });
      const stuffed = mime
        .replace(/\r\n$/, '')
        .split('\r\n')
        .map((line) => (line.startsWith('.') ? `.${line}` : line))
        .join('\r\n');
      await this.expectCode(250, await this.writeAndRead(`${stuffed}\r\n.\r\n`), 'message body');
      await this.quit();

      return { messageId, accepted, rejected, provider: 'smtp' };
    } finally {
      await this.close();
    }
  }

  /**
   * Connection probe: greeting, EHLO, STARTTLS and AUTH (when credentials are set),
   * then QUIT. Sends no message. Auth failures surface as `SMTP_AUTH_FAILED`.
   */
  async verify(): Promise<void> {
    try {
      const ehlo = await this.greetAndSecure();
      if (this.username && this.password) {
        try {
          await this.authenticate(ehlo);
        } catch (err) {
          if (err instanceof MultiAccountSyncError && err.code === 'SMTP_PROTOCOL_ERROR') {
            throw new MultiAccountSyncError('SMTP_AUTH_FAILED', `SMTP authentication failed: ${err.message}`, 401);
          }
          throw err;
        }
      }
      await this.quit();
    } finally {
      await this.close();
    }
  }

  private async greetAndSecure(): Promise<string[]> {
    await this.open();
    await this.expect(220, 'SMTP greeting');
    let ehlo = await this.ehlo();
    if (this.useStarttls) {
      await this.expectCode(220, await this.request('STARTTLS'), 'STARTTLS');
      await this.upgrade();
      ehlo = await this.ehlo();
    }
    return ehlo;
  }

  private localDomain(from: string): string {
    const address = parseEmailAddress(from)?.address ?? from;
    const at = address.lastIndexOf('@');
    return at >= 0 ? address.slice(at + 1) : 'quantmail.local';
  }

  private async open(): Promise<void> {
    // Literal IPs skip the socket lookup, so they are checked here; hostnames are checked by guardedLookup.
    assertAllowedHost(this.host);
    const socket = this.implicitTls
      ? tlsConnect({
          host: this.host,
          port: this.port,
          servername: this.servername,
          rejectUnauthorized: this.rejectUnauthorized,
          lookup: guardedLookup,
        })
      : createConnection({ host: this.host, port: this.port, lookup: guardedLookup });
    socket.setNoDelay(true);
    this.socket = socket;
    this.reader.attach(socket);
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        const event = this.implicitTls ? 'secureConnect' : 'connect';
        socket.once(event as 'connect', () => resolve());
        socket.once('error', reject);
      }),
      this.timeoutMs,
      'SMTP_CONNECT_FAILED',
      'Unable to connect to the SMTP server',
    );
  }

  private async upgrade(): Promise<void> {
    const base = this.socket;
    if (!base) {
      throw new MultiAccountSyncError('SMTP_NOT_CONNECTED', 'SMTP client is not connected', 409);
    }
    const upgraded = tlsConnect({
      socket: base as TLSSocket,
      servername: this.servername,
      rejectUnauthorized: this.rejectUnauthorized,
    });
    upgraded.setNoDelay(true);
    this.socket = upgraded;
    this.reader.resetFailure();
    this.reader.attach(upgraded);
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        upgraded.once('secureConnect', () => resolve());
        upgraded.once('error', reject);
      }),
      this.timeoutMs,
      'SMTP_STARTTLS_FAILED',
      'SMTP STARTTLS upgrade failed',
    );
  }

  private async ehlo(): Promise<string[]> {
    const response = await this.request(`EHLO ${this.heloName}`);
    if (response.code !== 250) {
      throw new MultiAccountSyncError('SMTP_EHLO_FAILED', `SMTP EHLO failed: ${response.lines.join(' ')}`, 502);
    }
    return response.lines;
  }

  private async authenticate(ehloLines: string[]): Promise<void> {
    const capabilities = ehloLines.join(' ').toUpperCase();
    const user = this.username ?? '';
    const pass = this.password ?? '';

    if (capabilities.includes('AUTH') && capabilities.includes('PLAIN')) {
      const token = Buffer.from(`\u0000${user}\u0000${pass}`, 'utf8').toString('base64');
      await this.expectCode(235, await this.request(`AUTH PLAIN ${token}`), 'AUTH PLAIN');
      return;
    }

    await this.expectCode(334, await this.request('AUTH LOGIN'), 'AUTH LOGIN username prompt');
    await this.expectCode(334, await this.request(Buffer.from(user, 'utf8').toString('base64')), 'AUTH LOGIN username');
    await this.expectCode(
      235,
      await this.request(Buffer.from(pass, 'utf8').toString('base64')),
      'AUTH LOGIN password',
    );
  }

  private async quit(): Promise<void> {
    try {
      await this.request('QUIT');
    } catch {
      // Server may close immediately after accepting the message.
    }
  }

  private async close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (socket && !socket.destroyed) {
      socket.destroy();
    }
    await Promise.resolve();
  }

  private async expect(expected: number, description: string): Promise<void> {
    const response = await this.readResponse(description);
    this.expectCode(expected, response, description);
  }

  private expectCode(expected: number, response: SmtpResponse, description: string): void {
    if (response.code !== expected) {
      throw new MultiAccountSyncError(
        'SMTP_PROTOCOL_ERROR',
        `${description} expected ${expected} but received ${response.code}: ${response.lines.join(' ')}`,
        502,
      );
    }
  }

  private async request(command: string): Promise<SmtpResponse> {
    return this.writeAndRead(`${command}\r\n`);
  }

  private async writeAndRead(payload: string): Promise<SmtpResponse> {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      throw new MultiAccountSyncError('SMTP_NOT_CONNECTED', 'SMTP client is not connected', 409);
    }
    socket.write(payload);
    return this.readResponse('SMTP response');
  }

  private async readResponse(description: string): Promise<SmtpResponse> {
    const deadline = deadlineFor(this.timeoutMs);
    const lines: string[] = [];
    let code = 0;
    for (;;) {
      const line = await this.reader.readLine(deadline, 'SMTP_TIMEOUT', description);
      lines.push(line);
      const match = /^(\d{3})([ -])?/.exec(line);
      if (!match?.[1]) {
        throw new MultiAccountSyncError('SMTP_PROTOCOL_ERROR', `Malformed SMTP response: ${line}`, 502);
      }
      code = Number.parseInt(match[1], 10);
      if (match[2] !== '-') break;
    }
    return { code, lines };
  }
}

interface SmtpResponse {
  code: number;
  lines: string[];
}

// ---------------------------------------------------------------------------
// Provider payload helpers
// ---------------------------------------------------------------------------

export function isOAuthMailbox(provider: MailProviderType): provider is 'GMAIL_OAUTH' | 'OUTLOOK_GRAPH' {
  return provider === 'GMAIL_OAUTH' || provider === 'OUTLOOK_GRAPH';
}

function providerData(valid: unknown): asserts valid {
  if (!valid) throw new MultiAccountSyncError('PROVIDER_INVALID_RESPONSE', 'Invalid mailbox response', 502);
}

function checkedGraphLink(link: unknown): string {
  providerData(typeof link === 'string' && link.length <= 16384 && URL.canParse(link));
  const url = new URL(link);
  providerData(url.protocol === 'https:' && url.origin === 'https://graph.microsoft.com' && !url.username && !url.password && !url.hash);
  return url.href;
}

function checkedHistoryId(value: unknown): string {
  providerData(typeof value === 'string' && /^\d{1,24}$/.test(value));
  return value;
}

function checkedPage(page: ProviderPage, graph: boolean): ProviderPage {
  providerData(graph ? page.kind === 'graph' : page.kind === 'list' || page.kind === 'history');
  providerData(Array.isArray(page.pending) && page.pending.length <= 10000);
  for (const item of page.pending) {
    providerData(typeof item.id === 'string' && /^[a-zA-Z0-9_+/=-]{1,1024}$/.test(item.id));
    providerData(item.unread === undefined || typeof item.unread === 'boolean');
  }
  providerData((page.next === undefined) !== (page.end === undefined));
  if (graph) checkedGraphLink(page.next ?? page.end);
  else if (page.next !== undefined) providerData(typeof page.next === 'string' && /^\S{1,4096}$/.test(page.next));
  else checkedHistoryId(page.end);
  return page;
}

const MAX_FOLDER_CURSORS = 32;

function checkedMessageId(id: unknown): string {
  providerData(typeof id === 'string' && /^[a-zA-Z0-9_+/=-]{1,1024}$/.test(id));
  return id;
}

function checkedFolderCursors(folders: Record<string, FolderCursor>, graph: boolean): Record<string, FolderCursor> {
  providerData(typeof folders === 'object' && folders !== null && !Array.isArray(folders));
  const entries = Object.entries(folders);
  providerData(entries.length <= MAX_FOLDER_CURSORS);
  for (const [name, folder] of entries) {
    providerData(name.length > 0 && name.length <= 512);
    providerData(typeof folder === 'object' && folder !== null);
    if (folder.page !== undefined) checkedPage(folder.page, graph);
    if (graph) {
      if (folder.deltaToken !== undefined) checkedGraphLink(folder.deltaToken);
    } else if (folder.historyId !== undefined) checkedHistoryId(folder.historyId);
  }
  return folders;
}

/** Own-property lookup. Falls back to the top-level mirror for cursors saved before per-folder state. */
function folderCursorOf(cursor: SyncCursor, mailbox: string): FolderCursor | undefined {
  if (cursor.folderCursors && Object.hasOwn(cursor.folderCursors, mailbox)) return cursor.folderCursors[mailbox];
  if (cursor.mailbox === mailbox) return { page: cursor.page, historyId: cursor.historyId, deltaToken: cursor.deltaToken };
  return undefined;
}

function rememberFolderCursor(cursor: SyncCursor, mailbox: string, folder: FolderCursor): void {
  const folders: Record<string, FolderCursor> = { ...cursor.folderCursors };
  // Re-insert so the most recently synced folder sorts last; at the cap, evict the least recent one.
  delete folders[mailbox];
  if (Object.keys(folders).length >= MAX_FOLDER_CURSORS) delete folders[Object.keys(folders)[0]!];
  const entry: FolderCursor = {};
  if (folder.page !== undefined) entry.page = folder.page;
  if (folder.historyId !== undefined) entry.historyId = folder.historyId;
  if (folder.deltaToken !== undefined) entry.deltaToken = folder.deltaToken;
  Object.defineProperty(folders, mailbox, { value: entry, enumerable: true, writable: true, configurable: true });
  cursor.folderCursors = folders;
}

function checkedOAuthCursor(cursor: SyncCursor, provider: MailProviderType): SyncCursor {
  const graph = provider === 'OUTLOOK_GRAPH';
  providerData(Number.isSafeInteger(cursor.syncedMessageCount) && cursor.syncedMessageCount >= 0);
  if (cursor.mailbox === undefined) {
    // A failed first pass has diagnostic state but no position from which to resume.
    providerData(cursor.syncedMessageCount === 0 && !cursor.lastSyncedAt && !cursor.page && !cursor.historyId && !cursor.deltaToken && !cursor.folderCursors);
    return cursor;
  }
  providerData(typeof cursor.mailbox === 'string' && cursor.mailbox.length > 0 && cursor.mailbox.length <= 512);
  providerData(typeof cursor.lastSyncedAt === 'string' && Number.isFinite(Date.parse(cursor.lastSyncedAt)));
  if (cursor.page) checkedPage(cursor.page, graph);
  if (graph) {
    if (!cursor.page || cursor.deltaToken !== undefined) checkedGraphLink(cursor.deltaToken);
  } else checkedHistoryId(cursor.historyId);
  if (cursor.folderCursors !== undefined) checkedFolderCursors(cursor.folderCursors, graph);
  return cursor;
}

function validEnvelope(value: unknown, keyId: string): value is EncryptedCredentialEnvelope {
  const data = value as Partial<EncryptedCredentialEnvelope> | null;
  return data?.algorithm === 'aes-256-gcm' && data.keyId === keyId &&
    typeof data.ivHex === 'string' && /^[a-f0-9]{24}$/i.test(data.ivHex) &&
    typeof data.authTagHex === 'string' && /^[a-f0-9]{32}$/i.test(data.authTagHex) &&
    typeof data.ciphertextB64 === 'string' && /^[a-zA-Z0-9+/]+={0,2}$/.test(data.ciphertextB64) &&
    typeof data.encryptedAt === 'string' && Number.isFinite(Date.parse(data.encryptedAt));
}

/** Shared by account lists (including sign-in responses) and account REST responses. */
export function publicMailAccount(account: RedactedMailAccount): RedactedMailAccount {
  const { syncedMessageCount, lastSyncedAt, syncState, requiresFullResync, lastError, hasMore } = account.syncCursor;
  return { ...account, syncCursor: {
    syncedMessageCount, lastSyncedAt, syncState, requiresFullResync, hasMore,
    lastError: lastError && !/^[A-Z][A-Z0-9_]{1,63}$/.test(lastError) ? 'SYNC_FAILED' : lastError,
  } };
}

function decodeBase64Url(value: string): string {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64').toString('utf8');
}

function toPositiveInt(value: unknown): number | undefined {
  const num = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : undefined;
}

function clampMaxMessages(value: number | undefined): number {
  if (value === undefined) return 50;
  if (!Number.isFinite(value)) return 50;
  return Math.min(500, Math.max(1, Math.floor(value)));
}

function resolveTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(value)) return DEFAULT_TIMEOUT_MS;
  return Math.min(120_000, Math.max(1_000, Math.floor(value)));
}

/** Connection-test budget: default 8000 ms, capped at 120 s, no 1 s floor so tests can use short budgets. */
function resolveProbeTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return DEFAULT_CONNECTION_TEST_TIMEOUT_MS;
  return Math.min(120_000, Math.max(1, Math.floor(value)));
}

function inferProviderFromCredentials(credentials: AccountCredentials): MailProviderType {
  if (credentials.moxBaseUrl?.trim()) return 'QUANT_MOX';
  if (credentials.imapHost?.trim() || credentials.smtpHost?.trim()) return 'CUSTOM_IMAP';
  if (credentials.accessToken?.trim() || credentials.refreshToken?.trim()) {
    return credentials.tenantId?.trim() ? 'OUTLOOK_GRAPH' : 'GMAIL_OAUTH';
  }
  return 'CUSTOM_IMAP';
}

const CONNECT_ERROR_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN']);
const CONNECTION_LOST_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED']);

/**
 * Maps a transport failure to a stable connection-test error code.
 * Only codes are returned: server text and credentials never leave this function.
 */
function mapProbeError(prefix: 'IMAP' | 'SMTP', stage: 'connect' | 'login', err: unknown): string {
  if (err instanceof MultiAccountSyncError) {
    const { code, statusCode } = err;
    if (code === 'HOST_NOT_ALLOWED') return code;
    if (code === `${prefix}_AUTH_FAILED`) return code;
    if (code.endsWith('_TIMEOUT')) return statusCode === 504 ? `${prefix}_TIMEOUT` : `${prefix}_CONNECTION_LOST`;
    if (code === `${prefix}_CONNECT_FAILED`) return statusCode === 504 ? `${prefix}_TIMEOUT` : code;
    if (code.endsWith('_STARTTLS_FAILED')) return `${prefix}_TLS_FAILED`;
    if (code === 'IMAP_GREETING_REJECTED') return code;
    if (prefix === 'IMAP' && code === 'IMAP_COMMAND_FAILED' && stage === 'login') return 'IMAP_AUTH_FAILED';
    if (prefix === 'SMTP' && (code === 'SMTP_PROTOCOL_ERROR' || code === 'SMTP_EHLO_FAILED')) return 'SMTP_PROTOCOL_ERROR';
    if (code === `${prefix}_NOT_CONNECTED`) return `${prefix}_CONNECTION_LOST`;
    return `${prefix}_ERROR`;
  }
  const sysCode = typeof (err as { code?: unknown } | null)?.code === 'string' ? (err as { code: string }).code : '';
  if (CONNECT_ERROR_CODES.has(sysCode)) return `${prefix}_CONNECT_FAILED`;
  if (sysCode === 'ETIMEDOUT') return `${prefix}_TIMEOUT`;
  if (CONNECTION_LOST_CODES.has(sysCode)) return `${prefix}_CONNECTION_LOST`;
  if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(sysCode)) return `${prefix}_TLS_FAILED`;
  return `${prefix}_ERROR`;
}

function isAbortError(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

export interface GraphEmailAddress {
  emailAddress?: { name?: string; address?: string };
}

export interface GraphMessage {
  id?: string;
  isRead?: boolean;
  '@removed'?: unknown;
  internetMessageId?: string;
  subject?: string;
  body?: { contentType?: string; content?: string };
  from?: GraphEmailAddress;
  toRecipients?: GraphEmailAddress[];
  ccRecipients?: GraphEmailAddress[];
  bccRecipients?: GraphEmailAddress[];
  replyTo?: GraphEmailAddress[];
  receivedDateTime?: string;
  hasAttachments?: boolean;
}

function graphAddress(value: GraphEmailAddress | undefined): { name?: string; address: string } {
  const address = value?.emailAddress?.address?.trim() ?? '';
  const name = value?.emailAddress?.name?.trim();
  return name ? { name, address } : { address };
}

/**
 * Graph returns sender-controlled names and addresses as JSON strings. They are spliced
 * into a synthetic RFC 5322 message that our own parser ingests, so a CR/LF in either
 * would inject headers (fake Authentication-Results, X-QuantMail-*) or body content.
 */
function graphHeader(value: { name?: string; address: string }): string {
  const address = stripCrLf(value.address).replace(/[\s<>,;"]/g, '');
  if (!address) return '';
  const name = value.name ? formatDisplayName(value.name) : '';
  return name ? `${name} <${address}>` : address;
}

export function buildRawFromGraphMessage(message: GraphMessage): string {
  const from = graphHeader(graphAddress(message.from));
  const to = (message.toRecipients ?? []).map((entry) => graphHeader(graphAddress(entry))).filter(Boolean);
  const cc = (message.ccRecipients ?? []).map((entry) => graphHeader(graphAddress(entry))).filter(Boolean);
  const replyTo = (message.replyTo ?? []).map((entry) => graphHeader(graphAddress(entry))).filter(Boolean);
  const isHtml = (message.body?.contentType ?? '').toLowerCase() === 'html';
  const content = message.body?.content ?? '';
  const contentType = isHtml ? 'text/html; charset="utf-8"' : 'text/plain; charset="utf-8"';

  const lines = [
    `From: ${from || 'unknown@invalid.local'}`,
    `To: ${to.join(', ')}`,
  ];
  if (cc.length > 0) lines.push(`Cc: ${cc.join(', ')}`);
  if (replyTo.length > 0) lines.push(`Reply-To: ${replyTo.join(', ')}`);
  lines.push(
    `Subject: ${encodeMimeHeader(message.subject ?? '')}`,
    `Message-ID: ${stripCrLf(message.internetMessageId ?? `<graph-${message.id ?? randomUUID()}@outlook.invalid>`)}`,
    `Date: ${message.receivedDateTime ? new Date(message.receivedDateTime).toUTCString() : new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    `Content-Type: ${contentType}`,
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(Buffer.from(content, 'utf8').toString('base64')),
  );
  return lines.join('\r\n');
}

// ---------------------------------------------------------------------------
// Sync engine
// ---------------------------------------------------------------------------

/**
 * Multi-Account Unified Mail Sync Engine supporting `QUANT_MOX`, `GMAIL_OAUTH`,
 * `OUTLOOK_GRAPH`, and `CUSTOM_IMAP` with AES-256-GCM AAD-bound credential vaulting,
 * incremental sync cursor tracking, and dynamic `From:` alias resolution.
 */
export class MultiAccountSyncEngine {
  private readonly vault: CredentialVault;
  private readonly accounts = new Map<string, StoredAccountRecord>();
  private readonly refreshing = new WeakMap<StoredAccountRecord, Promise<AccountCredentials>>();
  private saveAccount?: (account: RedactedMailAccount) => void;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly imapFactory: ImapClientFactory;
  private readonly smtpFactory: SmtpClientFactory;
  private readonly moxInbox?: MoxInboxPort;
  /** Internal ingest cursor for providers without a readable inbox API */
  private readonly pendingIngest = new Map<string, Array<{ raw: string; folder?: string }>>();

  constructor(options: MultiAccountSyncEngineOptions = {}) {
    this.vault = options.vault ?? new CredentialVault({ masterKey: options.masterKey });
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.imapFactory = options.imapClientFactory ?? ((config) => new ImapTlsClient(config));
    this.smtpFactory = options.smtpClientFactory ?? ((config) => new SmtpTlsClient(config));
    this.moxInbox = options.moxInbox;
  }

  /** The server installs a synchronous, throwing write-through hook (including token rotation). */
  setAccountPersistence(save: (account: RedactedMailAccount) => void): void {
    this.saveAccount = save;
  }

  /** A reconnect may replace credentials, never the mailbox identity or its owner. */
  linkAccount(request: ConnectAccountRequest, localDomains: readonly string[]): RedactedMailAccount {
    const ownerId = request.ownerId?.trim();
    const email = normalizeEmail(request.email);
    const oauth = isOAuthMailbox(request.provider);
    if (oauth) {
      for (const address of [email, ...(request.aliases ?? []).map((alias) => normalizeEmail(alias.email))]) {
        const domain = address.slice(address.lastIndexOf('@') + 1).replace(/\.$/, '');
        if (domain === 'quantmail.in' || localDomains.includes(domain)) {
          throw new MultiAccountSyncError('LOCAL_DOMAIN_RESERVED', 'Cannot link a local mailbox via OAuth', 403);
        }
      }
    }
    const existing = [...this.accounts.values()].find((item) => item.ownerId === ownerId && item.email === email);
    const requestedId = request.accountId?.trim();
    if (requestedId && this.accounts.has(requestedId)) this.requireOwnedRecord(requestedId, ownerId);
    // Only OAuth and custom IMAP mailboxes accept replacement credentials; the accountId, if sent,
    // must name the same mailbox.
    const replaceable = oauth || request.provider === 'CUSTOM_IMAP';
    if ((existing && (!replaceable || existing.provider !== request.provider)) ||
        (requestedId && requestedId !== existing?.accountId && (oauth || Boolean(existing) || this.accounts.has(requestedId)))) {
      throw new MultiAccountSyncError('ACCOUNT_CONFLICT', 'Mailbox identity does not match', 409);
    }
    const account = existing
      ? existing.provider === 'CUSTOM_IMAP'
        ? this.replaceImapCredentials(existing, request.credentials)
        : this.rotateAccountCredentials(existing.accountId, ownerId, request.credentials)
      : this.connectAccount({ ...request, ownerId, email });
    try {
      this.saveAccount?.(account);
      return account;
    } catch (error) {
      if (existing) this.accounts.set(existing.accountId, existing);
      else this.accounts.delete(account.accountId);
      throw error;
    }
  }

  connectAccount(request: ConnectAccountRequest): RedactedMailAccount {
    const ownerId = request.ownerId?.trim();
    if (!ownerId) {
      throw new MultiAccountSyncError('INVALID_OWNER_ID', 'ownerId is required', 400);
    }

    if (typeof request.provider !== 'string' || !Object.hasOwn(MAIL_PROVIDER_CATALOG, request.provider)) {
      throw new MultiAccountSyncError('UNSUPPORTED_PROVIDER', `Unsupported mail provider '${String(request.provider)}'`, 400);
    }

    const email = normalizeEmail(request.email);
    validateProviderCredentials(request.provider, request.credentials);

    const accountId = request.accountId?.trim() || `acc_${randomUUID()}`;
    if (this.accounts.has(accountId)) {
      throw new MultiAccountSyncError('ACCOUNT_EXISTS', `Account '${accountId}' already exists`, 409);
    }

    const displayName = request.displayName?.trim() || email.split('@')[0] || email;
    const aliases: MailAlias[] = [];
    const seenAliases = new Set<string>([email]);

    for (const rawAlias of request.aliases ?? []) {
      const normalizedAlias = normalizeEmail(rawAlias.email);
      if (seenAliases.has(normalizedAlias)) continue;
      seenAliases.add(normalizedAlias);
      aliases.push({
        email: normalizedAlias,
        displayName: rawAlias.displayName?.trim() || displayName,
        isDefault: Boolean(rawAlias.isDefault),
        verified: rawAlias.verified ?? true,
      });
    }

    const encryptedCredentials = this.vault.encrypt(request.credentials, accountId, ownerId);
    // Non-reversible fingerprint of ciphertext + iv so logs/status can track rotation without exposing secrets
    const credentialFingerprint = createHash('sha256')
      .update(`${encryptedCredentials.keyId}:${encryptedCredentials.ivHex}:${encryptedCredentials.authTagHex}`)
      .digest('hex')
      .slice(0, 16);

    const now = new Date().toISOString();
    // OAuth checkpoints originate only in successful provider passes, never in connect payloads.
    const initial = isOAuthMailbox(request.provider) ? undefined : request.initialCursor;
    const record: StoredAccountRecord = {
      accountId,
      ownerId,
      provider: request.provider,
      email,
      displayName,
      aliases,
      status: 'CONNECTED',
      encryptedCredentials,
      credentialFingerprint,
      hasCredentials: true,
      syncCursor: {
        uidValidity: initial?.uidValidity,
        lastUid: initial?.lastUid,
        modSeq: initial?.modSeq,
        syncedMessageCount: 0,
        requiresFullResync: false,
        syncState: 'IDLE',
        lastError: null,
      },
      createdAt: now,
      updatedAt: now,
    };

    this.accounts.set(accountId, record);
    return this.toRedactedAccount(record);
  }

  /**
   * Re-registers a persisted account after a process restart, keeping its accountId.
   *
   * - `QUANT_MOX`: platform-managed mailbox; a fresh internal `moxApiKey` is vaulted so the
   *   account is immediately usable. The user's password is never required.
   * - External accounts without an authenticated OAuth envelope fail closed. Legacy
   *   fingerprints and custom IMAP credentials cannot be used to authorize a sync.
   *
   * Idempotent: an already-registered accountId is returned unchanged.
   */
  restoreAccount(request: RestoreAccountRequest): RedactedMailAccount {
    const existing = this.accounts.get(request.accountId.trim());
    if (existing) {
      return this.toRedactedAccount(this.requireOwnedRecord(existing.accountId, request.ownerId.trim()));
    }
    const ownerId = request.ownerId?.trim();
    if (!ownerId) {
      throw new MultiAccountSyncError('INVALID_OWNER_ID', 'ownerId is required', 400);
    }
    if (typeof request.provider !== 'string' || !Object.hasOwn(MAIL_PROVIDER_CATALOG, request.provider)) {
      throw new MultiAccountSyncError('UNSUPPORTED_PROVIDER', `Unsupported mail provider '${String(request.provider)}'`, 400);
    }
    const accountId = request.accountId.trim();
    const email = normalizeEmail(request.email);
    const isPlatformMailbox = request.provider === 'QUANT_MOX';
    const credentials: AccountCredentials = isPlatformMailbox ? { moxApiKey: `qm_mox_${randomUUID()}` } : {};
    const oauth = isOAuthMailbox(request.provider);
    let restored: EncryptedCredentialEnvelope | undefined;
    const envelope = request.oauthEnvelope;
    if (oauth && request.status !== 'DISCONNECTED' && validEnvelope(envelope, this.vault.keyId)) {
      try {
        const opened = this.vault.decrypt(envelope, accountId, ownerId);
        validateProviderCredentials(request.provider, opened);
        restored = { ...envelope };
      } catch {
        // Wrong key, bad tag or wrong owner: retain the row for a safe reconnect.
      }
    }
    const encryptedCredentials = restored ?? this.vault.encrypt(credentials, accountId, ownerId);
    const credentialFingerprint = createHash('sha256')
      .update(`${encryptedCredentials.keyId}:${encryptedCredentials.ivHex}:${encryptedCredentials.authTagHex}`)
      .digest('hex')
      .slice(0, 16);

    const persistedStatus = request.status;
    const hasCredentials = isPlatformMailbox || Boolean(restored);
    const status: AccountStatus = (oauth || isPlatformMailbox) && persistedStatus === 'DISCONNECTED'
      ? 'DISCONNECTED'
      : !hasCredentials || (oauth && persistedStatus === 'NEEDS_REAUTH')
        ? 'NEEDS_REAUTH'
        : persistedStatus === 'SYNC_ERROR' ? 'SYNC_ERROR' : 'CONNECTED';
    let syncCursor: SyncCursor = {
      syncedMessageCount: 0,
      requiresFullResync: !isPlatformMailbox,
      syncState: 'IDLE',
      lastError: null,
    };
    if (restored) {
      const sealed = (request.syncCursor as { sealed?: unknown } | undefined)?.sealed;
      if (validEnvelope(sealed, this.vault.keyId)) {
        try {
          const saved = this.vault.decrypt<VaultedCursor>(sealed, accountId, ownerId);
          if (saved.kind === 'oauth-sync-v1' && saved.provider === request.provider && saved.email === email) {
            syncCursor = checkedOAuthCursor(saved.cursor, request.provider);
          }
        } catch {
          // Invalid/legacy checkpoints trigger a fresh listing, never a provider request to an untrusted link.
        }
      }
    }
    syncCursor.syncState = status === 'SYNC_ERROR' ? 'ERROR' : 'IDLE';
    syncCursor.lastError = status === 'NEEDS_REAUTH' ? 'ACCOUNT_NEEDS_REAUTH'
      : status === 'SYNC_ERROR' ? syncCursor.lastError ?? 'SYNC_FAILED' : null;

    const now = new Date().toISOString();
    const record: StoredAccountRecord = {
      accountId,
      ownerId,
      provider: request.provider,
      email,
      displayName: request.displayName?.trim() || email.split('@')[0] || email,
      aliases: Array.isArray(request.aliases) ? request.aliases.map((a) => ({ ...a })) : [],
      status,
      encryptedCredentials,
      credentialFingerprint,
      hasCredentials,
      syncCursor,
      createdAt: request.createdAt || now,
      updatedAt: request.updatedAt || now,
    };

    this.accounts.set(accountId, record);
    return this.toRedactedAccount(record);
  }

  /**
   * Returns strictly redacted account metadata (NEVER exposes tokens, passwords, or ciphertext).
   */
  getAccount(accountId: string, ownerId?: string): RedactedMailAccount | null {
    const record = this.accounts.get(accountId);
    if (!record) return null;
    if (ownerId && record.ownerId !== ownerId) {
      return null;
    }
    return this.toRedactedAccount(record);
  }

  /**
   * Lists strictly redacted accounts, optionally filtered by `ownerId`.
   */
  listAccounts(ownerId?: string): RedactedMailAccount[] {
    const results: RedactedMailAccount[] = [];
    for (const record of this.accounts.values()) {
      if (ownerId && record.ownerId !== ownerId) continue;
      results.push(publicMailAccount(this.toRedactedAccount(record)));
    }
    return results;
  }

  /**
   * Privileged internal decryption path for background sync workers.
   * Cryptographically verifies `accountId:ownerId` AAD binding via AES-256-GCM.
   */
  decryptAccountCredentials(accountId: string, ownerId: string): AccountCredentials {
    const record = this.accounts.get(accountId);
    if (!record) {
      throw new MultiAccountSyncError('ACCOUNT_NOT_FOUND', `Account '${accountId}' not found`, 404);
    }
    if (record.ownerId !== ownerId) {
      throw new MultiAccountSyncError('OWNER_MISMATCH', 'Not authorized to decrypt credentials for this account', 403);
    }
    return this.vault.decrypt(record.encryptedCredentials, accountId, ownerId);
  }

  /**
   * Rotates account credentials using a freshly generated 12-byte IV.
   */
  rotateAccountCredentials(accountId: string, ownerId: string, newCredentials: AccountCredentials): RedactedMailAccount {
    const previous = this.requireOwnedRecord(accountId, ownerId);
    validateProviderCredentials(previous.provider, newCredentials);
    // Swap records so an earlier async refresh or sync cannot mutate the new authorization.
    const record = { ...previous, syncCursor: { ...previous.syncCursor } };

    const encryptedCredentials = this.vault.encrypt(newCredentials, accountId, ownerId);
    record.encryptedCredentials = encryptedCredentials;
    record.credentialFingerprint = createHash('sha256')
      .update(`${encryptedCredentials.keyId}:${encryptedCredentials.ivHex}:${encryptedCredentials.authTagHex}`)
      .digest('hex')
      .slice(0, 16);
    record.hasCredentials = true;
    if (record.status === 'NEEDS_REAUTH' || isOAuthMailbox(record.provider)) {
      record.status = 'CONNECTED';
      record.syncCursor.syncState = 'IDLE';
      record.syncCursor.lastError = null;
    }
    record.updatedAt = new Date().toISOString();
    this.accounts.set(accountId, record);
    return this.toRedactedAccount(record);
  }

  /**
   * New IMAP credentials keep the accountId, address, aliases and threads. A previous sync error or
   * disconnect is cleared. When the server or login changes, the UID cursor no longer applies, so
   * the next sync starts a full resync.
   */
  private replaceImapCredentials(previous: StoredAccountRecord, credentials: AccountCredentials): RedactedMailAccount {
    const { accountId, ownerId } = previous;
    let before: AccountCredentials = {};
    try {
      before = this.vault.decrypt(previous.encryptedCredentials, accountId, ownerId);
    } catch {
      // Unreadable old credentials: treat as a different server.
    }
    this.rotateAccountCredentials(accountId, ownerId, credentials);
    const record = this.accounts.get(accountId)!;
    const sameServer = previous.hasCredentials &&
      before.imapHost?.trim().toLowerCase() === credentials.imapHost?.trim().toLowerCase() &&
      (before.imapPort ?? null) === (credentials.imapPort ?? null) &&
      (before.tls !== false) === (credentials.tls !== false) &&
      before.username?.trim() === credentials.username?.trim();
    if (!sameServer) {
      record.syncCursor.uidValidity = undefined;
      record.syncCursor.lastUid = undefined;
      record.syncCursor.modSeq = undefined;
      record.syncCursor.requiresFullResync = true;
    }
    record.status = 'CONNECTED';
    record.syncCursor.syncState = 'IDLE';
    record.syncCursor.lastError = null;
    return this.toRedactedAccount(record);
  }

  /** Keep page links and tokens private, authenticated and bound to the same owner/account as the vault. */
  exportStoredCursor(accountId: string, ownerId: string): SyncCursor & { sealed?: EncryptedCredentialEnvelope } {
    const record = this.requireOwnedRecord(accountId, ownerId);
    const { provider, email, syncCursor: cursor } = record;
    const safe = publicMailAccount(this.toRedactedAccount(record)).syncCursor;
    if (!isOAuthMailbox(provider) || !record.hasCredentials) return safe;
    const sealed = this.vault.encrypt({ kind: 'oauth-sync-v1', provider, email, cursor: checkedOAuthCursor(cursor, provider) }, accountId, ownerId);
    return { ...safe, sealed };
  }

  /**
   * Exposes an immutable copy of the encrypted envelope strictly for vault durability/audit
   * persistence — never included in `RedactedMailAccount` API payloads.
   */
  exportEncryptedEnvelope(accountId: string, ownerId: string): EncryptedCredentialEnvelope {
    const record = this.requireOwnedRecord(accountId, ownerId);
    return { ...record.encryptedCredentials };
  }

  /**
   * Updates incremental sync cursor (`historyId` / `deltaToken` / `uidValidity`) and detects
   * RFC 3501 IMAP `UIDVALIDITY` resets that require a full mailbox resync.
   */
  updateSyncCursor(accountId: string, ownerId: string, patch: SyncCursorPatch): RedactedMailAccount {
    const record = this.requireOwnedRecord(accountId, ownerId);
    const cursor = record.syncCursor;

    let requiresFullResync = cursor.requiresFullResync;
    if (patch.uidValidity !== undefined) {
      if (cursor.uidValidity !== undefined && cursor.uidValidity !== patch.uidValidity) {
        requiresFullResync = true;
        cursor.lastUid = undefined;
      } else {
        requiresFullResync = false;
      }
      cursor.uidValidity = patch.uidValidity;
    }

    if (patch.hasMore !== undefined) cursor.hasMore = patch.hasMore;
    if (patch.mailbox !== undefined) {
      // Keep the outgoing folder's checkpoint (possibly a legacy top-level one) before the mirror is overwritten.
      if (cursor.mailbox !== undefined && cursor.mailbox !== patch.mailbox) {
        rememberFolderCursor(cursor, cursor.mailbox, { page: cursor.page, historyId: cursor.historyId, deltaToken: cursor.deltaToken });
      }
      cursor.mailbox = patch.mailbox;
      cursor.page = patch.page;
      cursor.historyId = patch.historyId;
      cursor.deltaToken = patch.deltaToken;
      rememberFolderCursor(cursor, patch.mailbox, { page: patch.page, historyId: patch.historyId, deltaToken: patch.deltaToken });
      requiresFullResync = false;
    }
    if (patch.historyId !== undefined) {
      cursor.historyId = patch.historyId;
      requiresFullResync = false;
    }
    if (patch.deltaToken !== undefined) {
      cursor.deltaToken = patch.deltaToken;
      requiresFullResync = false;
    }
    if (patch.lastUid !== undefined) {
      cursor.lastUid = patch.lastUid;
    }
    if (patch.modSeq !== undefined) {
      cursor.modSeq = patch.modSeq;
    }
    if (patch.syncedDeltaCount !== undefined && patch.syncedDeltaCount > 0) {
      cursor.syncedMessageCount += patch.syncedDeltaCount;
    }

    cursor.requiresFullResync = requiresFullResync;
    cursor.syncState = patch.syncState ?? 'IDLE';
    cursor.lastError = patch.lastError !== undefined ? patch.lastError : null;
    cursor.lastSyncedAt = patch.syncedAt ?? new Date().toISOString();

    record.status = !record.hasCredentials
      ? 'NEEDS_REAUTH'
      : cursor.syncState === 'ERROR'
        ? 'SYNC_ERROR'
        : 'CONNECTED';
    record.updatedAt = new Date().toISOString();

    return this.toRedactedAccount(record);
  }

  addAlias(
    accountId: string,
    ownerId: string,
    alias: { email: string; displayName?: string; isDefault?: boolean; verified?: boolean },
  ): RedactedMailAccount {
    const record = this.requireOwnedRecord(accountId, ownerId);
    const normalized = normalizeEmail(alias.email);

    if (alias.isDefault) {
      for (const existing of record.aliases) {
        existing.isDefault = false;
      }
    }

    const existing = record.aliases.find((a) => a.email === normalized);
    if (existing) {
      existing.displayName = alias.displayName?.trim() || existing.displayName;
      existing.isDefault = alias.isDefault ?? existing.isDefault;
      existing.verified = alias.verified ?? existing.verified;
    } else if (normalized !== record.email) {
      record.aliases.push({
        email: normalized,
        displayName: alias.displayName?.trim() || record.displayName,
        isDefault: Boolean(alias.isDefault),
        verified: alias.verified ?? true,
      });
    }

    record.updatedAt = new Date().toISOString();
    return this.toRedactedAccount(record);
  }

  /**
   * Dynamically resolves the correct `From:` sender identity and verified alias for outbound
   * mail or replies while preventing unauthorized sender spoofing across accounts/owners.
   */
  resolveSenderIdentity(request: ResolveSenderRequest): ResolvedSenderIdentity {
    const ownerAccounts = [...this.accounts.values()].filter((acc) => acc.ownerId === request.ownerId);
    if (ownerAccounts.length === 0) {
      throw new MultiAccountSyncError(
        'NO_CONNECTED_ACCOUNTS',
        `Owner '${request.ownerId}' has no connected mail accounts`,
        404,
      );
    }

    const scopedAccounts = request.accountId
      ? ownerAccounts.filter((acc) => acc.accountId === request.accountId)
      : ownerAccounts;

    if (request.accountId && scopedAccounts.length === 0) {
      throw new MultiAccountSyncError(
        'ACCOUNT_NOT_FOUND',
        `Account '${request.accountId}' not found for owner '${request.ownerId}'`,
        404,
      );
    }

    const buildIdentity = (
      account: StoredAccountRecord,
      email: string,
      displayName: string,
      matchedBy: ResolvedSenderIdentity['matchedBy'],
    ): ResolvedSenderIdentity => {
      const meta = MAIL_PROVIDER_CATALOG[account.provider];
      return {
        accountId: account.accountId,
        provider: account.provider,
        badgeColor: meta.badgeColor,
        email,
        displayName,
        formattedFrom: formatFromHeader(displayName, email),
        matchedBy,
      };
    };

    // 1. Explicit requestedFrom MUST belong to the owner (verified alias or primary address)
    if (request.requestedFrom?.trim()) {
      const requestedEmail = normalizeEmail(request.requestedFrom);
      for (const account of scopedAccounts) {
        if (account.email === requestedEmail) {
          return buildIdentity(account, account.email, account.displayName, 'REQUESTED_ALIAS');
        }
        const matchedAlias = account.aliases.find((a) => a.email === requestedEmail && a.verified);
        if (matchedAlias) {
          return buildIdentity(
            account,
            matchedAlias.email,
            matchedAlias.displayName ?? account.displayName,
            'REQUESTED_ALIAS',
          );
        }
      }
      throw new MultiAccountSyncError(
        'UNAUTHORIZED_FROM_ALIAS',
        `Sender address '${requestedEmail}' is not a verified address or alias owned by '${request.ownerId}'`,
        403,
      );
    }

    // 2. Dynamic reply alias matching from inbound To / Cc / Delivered-To headers
    if (request.replyToHeaders && request.replyToHeaders.length > 0) {
      const candidateRecipients = new Set<string>();
      for (const rawHeader of request.replyToHeaders) {
        for (const token of rawHeader.split(',')) {
          const parsed = parseEmailAddress(token);
          if (parsed?.address) {
            candidateRecipients.add(parsed.address.toLowerCase());
          }
        }
      }

      for (const account of scopedAccounts) {
        for (const alias of account.aliases) {
          if (alias.verified && candidateRecipients.has(alias.email)) {
            return buildIdentity(
              account,
              alias.email,
              alias.displayName ?? account.displayName,
              'REPLY_HEADER_MATCH',
            );
          }
        }
        if (candidateRecipients.has(account.email)) {
          return buildIdentity(account, account.email, account.displayName, 'REPLY_HEADER_MATCH');
        }
      }
    }

    // 3. Account default alias or primary QUANT_MOX account fallback
    const chosenAccount =
      scopedAccounts.find((a) => a.provider === 'QUANT_MOX') ?? scopedAccounts[0]!;
    const defaultAlias = chosenAccount.aliases.find((a) => a.isDefault && a.verified);
    if (defaultAlias) {
      return buildIdentity(
        chosenAccount,
        defaultAlias.email,
        defaultAlias.displayName ?? chosenAccount.displayName,
        'ACCOUNT_DEFAULT',
      );
    }

    return buildIdentity(
      chosenAccount,
      chosenAccount.email,
      chosenAccount.displayName,
      request.accountId ? 'ACCOUNT_DEFAULT' : 'PRIMARY_ACCOUNT',
    );
  }

  // -------------------------------------------------------------------------
  // Account lifecycle & live transports
  // -------------------------------------------------------------------------

  /** Updates the observable account status (never touches credentials). */
  updateAccountStatus(
    accountId: string,
    ownerId: string,
    status: AccountStatus,
    lastError: string | null = null,
  ): RedactedMailAccount {
    if (status !== 'CONNECTED' && status !== 'SYNC_ERROR' && status !== 'DISCONNECTED' && status !== 'NEEDS_REAUTH') {
      throw new MultiAccountSyncError('INVALID_ACCOUNT_STATUS', `Invalid account status '${String(status)}'`, 400);
    }
    const record = this.requireOwnedRecord(accountId, ownerId);
    if (!record.hasCredentials && (status === 'CONNECTED' || status === 'SYNC_ERROR')) {
      throw new MultiAccountSyncError(
        'ACCOUNT_NEEDS_REAUTH',
        `Account '${accountId}' has no credentials; reconnect it before changing status to ${status}`,
        409,
      );
    }
    record.status = status;
    record.syncCursor.syncState = status === 'SYNC_ERROR' ? 'ERROR' : 'IDLE';
    record.syncCursor.lastError = lastError;
    record.updatedAt = this.now().toISOString();
    return this.toRedactedAccount(record);
  }

  /** OAuth disconnect discards both bearer material and continuation links. */
  disconnectAccount(accountId: string, ownerId: string): RedactedMailAccount {
    const previous = this.requireOwnedRecord(accountId, ownerId);
    const record = { ...previous, syncCursor: { ...previous.syncCursor } };
    if (isOAuthMailbox(record.provider)) {
      record.encryptedCredentials = this.vault.encrypt({}, accountId, ownerId);
      record.credentialFingerprint = '';
      record.hasCredentials = false;
      record.syncCursor = { syncedMessageCount: 0, requiresFullResync: true, syncState: 'IDLE' };
    }
    this.accounts.set(accountId, record);
    record.status = 'DISCONNECTED';
    record.syncCursor.syncState = 'IDLE';
    record.syncCursor.lastError = null;
    record.updatedAt = this.now().toISOString();
    return this.toRedactedAccount(record);
  }

  /**
   * Enqueues a raw RFC 5322 message for internal-ingest providers (QUANT_MOX).
   * Returns the pending queue depth for the account.
   */
  enqueueInboundRaw(accountId: string, ownerId: string, raw: string, folder?: string): number {
    const record = this.requireOwnedRecord(accountId, ownerId);
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new MultiAccountSyncError('INVALID_RAW_EMAIL', 'Raw RFC 5322 message must be a non-empty string', 400);
    }
    const queue = this.pendingIngest.get(record.accountId) ?? [];
    queue.push({ raw, folder });
    this.pendingIngest.set(record.accountId, queue);
    return queue.length;
  }

  getPendingIngestCount(accountId: string, ownerId: string): number {
    const record = this.requireOwnedRecord(accountId, ownerId);
    return this.pendingIngest.get(record.accountId)?.length ?? 0;
  }

  /**
   * Executes a real provider sync pass, advancing the incremental cursor.
   *
   * - `GMAIL_OAUTH`: Gmail REST `messages.list` / `history.list` (`format=raw`), OAuth refresh
   * - `OUTLOOK_GRAPH`: Microsoft Graph `/messages/delta`, OAuth refresh
   * - `CUSTOM_IMAP`: IMAP4rev1 TLS/STARTTLS `UID SEARCH` + `UID FETCH BODY.PEEK[]`
   * - `QUANT_MOX`: `MoxWebApiClient` health probe + internal ingest cursor
   */
  async syncAccountLive(
    accountId: string,
    ownerId: string,
    options: LiveSyncOptions = {},
  ): Promise<LiveSyncResult> {
    const record = this.requireOwnedRecord(accountId, ownerId);
    this.assertHasCredentials(record);
    if (record.status === 'DISCONNECTED' && !options.resume) {
      throw new MultiAccountSyncError(
        'ACCOUNT_DISCONNECTED',
        `Account '${accountId}' is disconnected; reconnect it before syncing`,
        409,
      );
    }

    const startedAt = this.now().toISOString();
    const maxMessages = clampMaxMessages(options.maxMessages);
    const warnings: string[] = [];
    // Deep copy: `folderCursors` is nested and must survive a rollback unchanged.
    const before = structuredClone(record.syncCursor);
    record.syncCursor.syncState = 'SYNCING';
    record.updatedAt = startedAt;

    try {
      const credentials = this.vault.decrypt(record.encryptedCredentials, accountId, ownerId);
      const outcome = await this.dispatchLiveSync(record, credentials, options, warnings, maxMessages);
      for (const message of outcome.messages) {
        this.assertCurrent(record);
        options.signal?.throwIfAborted();
        await options.onMessage?.(message);
      }
      const removed = outcome.removed ?? [];
      for (const ref of removed) {
        this.assertCurrent(record);
        options.signal?.throwIfAborted();
        await options.onMessageRemoved?.(ref);
      }
      this.assertCurrent(record);
      options.signal?.throwIfAborted();
      const finishedAt = this.now().toISOString();
      const patch: SyncCursorPatch = {
        ...outcome.patch,
        syncState: 'IDLE',
        lastError: null,
        syncedAt: finishedAt,
        syncedDeltaCount: outcome.messages.length,
      };
      const account = this.updateSyncCursor(accountId, ownerId, patch);
      this.saveAccount?.(account);
      if (record.provider === 'QUANT_MOX' && !this.moxInbox) {
        this.pendingIngest.get(accountId)?.splice(0, outcome.messages.length);
      }

      return {
        accountId,
        provider: record.provider,
        messages: outcome.messages,
        syncedCount: outcome.messages.length,
        hasMore: Boolean(patch.hasMore),
        cursor: structuredClone(patch),
        requiresFullResync: outcome.requiresFullResync,
        warnings,
        removedIds: removed.map((ref) => ref.providerMessageId),
        startedAt,
        finishedAt,
      };
    } catch (err) {
      this.assertCurrent(record);
      const systemCode = (err as NodeJS.ErrnoException | null)?.code;
      const code = err instanceof MultiAccountSyncError ? err.code
        : systemCode && CONNECT_ERROR_CODES.has(systemCode) ? systemCode : 'SYNC_FAILED';
      const reauth = code.startsWith('OAUTH_REFRESH_') || code === 'OAUTH_CLIENT_ID_REQUIRED' || code === 'ACCOUNT_NEEDS_REAUTH';
      const safeCode = reauth ? 'ACCOUNT_NEEDS_REAUTH' : code;
      // Roll back only the checkpoint. A refresh token may already have rotated remotely.
      record.syncCursor = { ...before, syncState: 'ERROR', lastError: safeCode };
      record.status = reauth ? 'NEEDS_REAUTH' : 'SYNC_ERROR';
      record.updatedAt = this.now().toISOString();
      this.saveAccount?.(this.toRedactedAccount(record));
      const status = err instanceof MultiAccountSyncError && err.statusCode !== 401 ? err.statusCode : 502;
      throw new MultiAccountSyncError(safeCode, reauth ? 'Reconnect this mailbox' : `Mailbox sync failed (${safeCode})`, reauth ? 409 : status);
    }
  }

  /**
   * Sends outbound mail through the account's native transport:
   * SMTP for `CUSTOM_IMAP`, Gmail REST `messages.send`, Graph `sendMail`, or Mox WebAPI.
   */
  async sendAccountMail(
    accountId: string,
    ownerId: string,
    request: SendAccountMailRequest,
  ): Promise<SendAccountMailResult> {
    const record = this.requireOwnedRecord(accountId, ownerId);
    this.assertHasCredentials(record);
    if (record.status === 'DISCONNECTED') {
      throw new MultiAccountSyncError('ACCOUNT_DISCONNECTED', `Account '${accountId}' is disconnected`, 409);
    }
    if (!request.from?.trim()) {
      throw new MultiAccountSyncError('INVALID_FROM', 'Sender "from" address is required', 400);
    }
    if (!Array.isArray(request.to) || request.to.length === 0) {
      throw new MultiAccountSyncError('INVALID_RECIPIENTS', 'At least one "to" recipient is required', 400);
    }

    const credentials = this.vault.decrypt(record.encryptedCredentials, accountId, ownerId);
    const messageId =
      request.messageId ?? `<${randomUUID()}@${(parseEmailAddress(request.from)?.address ?? request.from).split('@')[1] ?? 'quantmail.in'}>`;

    if (record.provider === 'CUSTOM_IMAP') {
      if (!credentials.smtpHost?.trim()) {
        throw new MultiAccountSyncError('INVALID_SMTP_CREDENTIALS', 'CUSTOM_IMAP requires an SMTP host for outbound mail', 400);
      }
      if (!credentials.username?.trim() || !credentials.password) {
        throw new MultiAccountSyncError('INVALID_SMTP_CREDENTIALS', 'SMTP auth requires username and password', 400);
      }
      const port = credentials.smtpPort ?? (credentials.tls === false ? 25 : 587);
      const client = this.smtpFactory({
        host: credentials.smtpHost.trim(),
        port,
        username: credentials.username,
        password: credentials.password,
        tls: credentials.tls !== false,
        timeoutMs: resolveTimeout(undefined),
      });
      const result = await client.send({
        from: request.from,
        to: request.to,
        cc: request.cc,
        bcc: request.bcc,
        subject: request.subject,
        text: request.body,
        html: request.htmlBody,
        messageId,
        inReplyTo: request.inReplyTo,
        references: request.references,
        headers: request.headers,
        attachments: request.attachments,
      });
      return {
        provider: record.provider,
        messageId: result.messageId,
        accepted: result.accepted,
        rejected: result.rejected,
      };
    }

    if (record.provider === 'GMAIL_OAUTH') {
      const token = await this.ensureAccessToken(record, credentials, 'GMAIL_OAUTH', {});
      const mime = buildMimeMessage({
        from: request.from,
        to: request.to,
        cc: request.cc,
        bcc: request.bcc,
        subject: request.subject,
        text: request.body,
        html: request.htmlBody,
        messageId,
        inReplyTo: request.inReplyTo,
        references: request.references,
        headers: request.headers,
        attachments: request.attachments,
      });
      const payload = await this.requestJson<{ id?: string }>(
        'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token.accessToken ?? ''}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({ raw: Buffer.from(mime, 'utf8').toString('base64url') }),
        },
        {},
        'Gmail messages.send',
      );
      return {
        provider: record.provider,
        messageId,
        accepted: [...request.to, ...(request.cc ?? []), ...(request.bcc ?? [])],
        rejected: [],
        submitId: payload.id,
      };
    }

    if (record.provider === 'OUTLOOK_GRAPH') {
      const token = await this.ensureAccessToken(record, credentials, 'OUTLOOK_GRAPH', {});
      const payload = {
        message: {
          subject: request.subject,
          body: {
            contentType: request.htmlBody ? 'HTML' : 'Text',
            content: request.htmlBody ?? request.body ?? '',
          },
          toRecipients: request.to.map((address) => ({ emailAddress: { address } })),
          ccRecipients: (request.cc ?? []).map((address) => ({ emailAddress: { address } })),
          bccRecipients: (request.bcc ?? []).map((address) => ({ emailAddress: { address } })),
          internetMessageHeaders: [
            { name: 'Message-ID', value: messageId },
            ...(request.inReplyTo ? [{ name: 'In-Reply-To', value: request.inReplyTo }] : []),
            ...(request.references && request.references.length > 0
              ? [{ name: 'References', value: request.references.join(' ') }]
              : []),
          ].concat(
            Object.entries(request.headers ?? {}).map(([name, value]) => ({ name, value })),
          ),
          attachments: (request.attachments ?? []).map((attachment) => ({
            '@odata.type': '#microsoft.graph.fileAttachment',
            name: attachment.filename,
            contentType: attachment.contentType ?? 'application/octet-stream',
            contentBytes: attachment.contentBase64,
          })),
        },
        saveToSentItems: true,
      };
      const response = await this.requestText(
        'https://graph.microsoft.com/v1.0/me/sendMail',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token.accessToken ?? ''}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify(payload),
        },
        {},
      );
      if (!response.ok) {
        throw new MultiAccountSyncError(
          'GRAPH_SEND_FAILED',
          `Microsoft Graph sendMail failed with HTTP ${response.status}`,
          502,
        );
      }
      return {
        provider: record.provider,
        messageId,
        accepted: [...request.to, ...(request.cc ?? []), ...(request.bcc ?? [])],
        rejected: [],
      };
    }

    const mox = this.createMoxClient(credentials);
    const sent = await mox.sendMessage({
      from: request.from,
      to: request.to,
      cc: request.cc,
      bcc: request.bcc,
      subject: request.subject,
      text: request.body,
      html: request.htmlBody,
      messageId,
      inReplyTo: request.inReplyTo,
      references: request.references,
      headers: request.headers,
    });
    return {
      provider: record.provider,
      messageId: sent.messageId,
      accepted: [...request.to, ...(request.cc ?? []), ...(request.bcc ?? [])],
      rejected: [],
      submitId: sent.submitId,
    };
  }

  // ---- Connection test / resume / sender resolution ------------------------

  /**
   * Probes IMAP and SMTP (or the OAuth token for Gmail / Graph) for a credential set
   * WITHOUT persisting anything. Errors are stable codes; credentials and raw server
   * responses are never returned or logged. Each probe is bounded by `timeoutMs`
   * (default 8000 ms).
   */
  async testAccountConnection(request: TestAccountConnectionRequest): Promise<TestAccountConnectionResult> {
    const credentials = request?.credentials;
    if (!credentials || typeof credentials !== 'object') {
      return { imap: { ok: false, error: 'MISSING_CREDENTIALS' }, smtp: { ok: false, error: 'MISSING_CREDENTIALS' } };
    }
    const timeoutMs = resolveProbeTimeout(request.timeoutMs);
    const provider = request.provider ?? inferProviderFromCredentials(credentials);

    if (provider === 'GMAIL_OAUTH' || provider === 'OUTLOOK_GRAPH') {
      const result = await this.probeOAuthToken(provider, credentials, timeoutMs);
      return { imap: { ...result }, smtp: { ...result } };
    }

    if (provider === 'QUANT_MOX') {
      const result = await this.probeMox(credentials, timeoutMs);
      return { imap: { ...result }, smtp: { ...result } };
    }

    const [imap, smtp] = await Promise.all([
      this.probeImap(credentials, timeoutMs),
      this.probeSmtp(credentials, timeoutMs),
    ]);
    return { imap, smtp };
  }

  /**
   * Returns a SYNC_ERROR / DISCONNECTED account to CONNECTED and runs one live sync pass
   * (same semantics as `syncAccountLive`). A sync failure is reported in `syncError`
   * instead of throwing; the account then reflects the post-sync status. Supply onMessage
   * to write each message before the cursor is committed.
   */
  async resumeAccount(
    ownerId: string,
    accountId: string,
    syncOptions: LiveSyncOptions = {},
  ): Promise<ResumeAccountResult> {
    const record = this.requireOwnedRecord(accountId, ownerId);
    let sync: LiveSyncResult | null = null;
    let syncError: string | undefined;
    try {
      sync = await this.syncAccountLive(accountId, ownerId, { ...syncOptions, resume: true });
    } catch (err) {
      syncError = err instanceof Error ? err.message : String(err);
    }

    const account = this.toRedactedAccount(record);
    return syncError === undefined ? { account, sync } : { account, sync, syncError };
  }

  /**
   * Probes an already-connected account using its vaulted credentials. Same result shape and
   * error-code guarantees as `testAccountConnection`; nothing is persisted or returned in clear.
   */
  async testStoredAccount(ownerId: string, accountId: string, timeoutMs?: number): Promise<TestAccountConnectionResult> {
    const record = this.requireOwnedRecord(accountId, ownerId);
    this.assertHasCredentials(record);
    const credentials = this.vault.decrypt(record.encryptedCredentials, accountId, ownerId);
    return this.testAccountConnection({ credentials, provider: record.provider, timeoutMs });
  }

  /**
   * Resolves a SmartInboxEngine-compatible sender (`MoxClientPort`) that delivers through the
   * account's own transport (SMTP / Gmail REST / Graph sendMail) via `sendAccountMail`.
   * Returns null for unknown accounts, owner mismatches, and QUANT_MOX accounts (those use
   * the platform Mox client).
   */
  resolveAccountSender(accountId: string, ownerId: string): AccountSender | null {
    const record = this.accounts.get(accountId);
    if (!record || record.ownerId !== ownerId || record.provider === 'QUANT_MOX') {
      return null;
    }
    const provider = record.provider;
    const engine = this;

    return {
      accountId,
      provider,
      async sendMessage(request: MoxSendRequest): Promise<AccountSenderSendResult> {
        const files = [...(request.AttachedFiles ?? []), ...(request.attachedFiles ?? [])];
        const result = await engine.sendAccountMail(accountId, ownerId, {
          from: request.from,
          to: request.to,
          cc: request.cc,
          bcc: request.bcc,
          subject: request.subject,
          body: request.text,
          htmlBody: request.html,
          messageId: request.messageId,
          inReplyTo: request.inReplyTo,
          references: request.references,
          headers: request.headers,
          attachments:
            files.length > 0
              ? files.map((file, index) => ({
                  filename: file.Name?.trim() || `attachment-${index + 1}`,
                  contentType: file.ContentType,
                  contentBase64: file.Data,
                }))
              : undefined,
        });
        return {
          messageId: result.messageId,
          submitId: result.submitId ?? result.messageId,
          acceptedAt: engine.now().toISOString(),
          status: 'ACCEPTED',
          // MoxSendResult.provider has no external-account member; `accountProvider` carries the real transport.
          provider: 'sovereign-smtp',
          accountProvider: result.provider,
          accepted: result.accepted,
          rejected: result.rejected,
        };
      },
      async getSuppressionList(): Promise<MoxSuppressionEntry[]> {
        return [];
      },
      async addSuppression(): Promise<MoxSuppressionEntry> {
        throw new MultiAccountSyncError(
          'SUPPRESSION_UNSUPPORTED',
          `Suppression lists are not supported for ${provider} account senders`,
          501,
        );
      },
      async healthCheck(): Promise<MoxHealthResult> {
        const current = engine.accounts.get(accountId);
        const baseUrl =
          provider === 'GMAIL_OAUTH'
            ? 'https://gmail.googleapis.com'
            : provider === 'OUTLOOK_GRAPH'
              ? 'https://graph.microsoft.com'
              : 'smtp://account';
        return { reachable: current?.status === 'CONNECTED', baseUrl };
      },
    };
  }

  private async probeImap(credentials: AccountCredentials, timeoutMs: number): Promise<ConnectionProbeResult> {
    if (!credentials.imapHost?.trim() || !credentials.username?.trim() || !credentials.password) {
      return { ok: false, error: 'IMAP_NOT_CONFIGURED' };
    }
    let stage: 'connect' | 'login' = 'connect';
    let client: ImapClientLike;
    try {
      client = this.imapFactory({
        host: credentials.imapHost.trim(),
        port: credentials.imapPort ?? (credentials.tls === false ? 143 : 993),
        username: credentials.username,
        password: credentials.password,
        tls: credentials.tls !== false,
        timeoutMs,
      });
    } catch (err) {
      return { ok: false, error: mapProbeError('IMAP', stage, err) };
    }

    try {
      await withTimeout(
        (async () => {
          await client.connect();
          stage = 'login';
          await client.login();
        })(),
        timeoutMs,
        'IMAP_TIMEOUT',
        `IMAP connection test exceeded ${timeoutMs} ms`,
      );
    } catch (err) {
      await client.close().catch(() => undefined);
      return { ok: false, error: mapProbeError('IMAP', stage, err) };
    }

    await withTimeout(client.logout(), timeoutMs, 'IMAP_TIMEOUT', 'IMAP logout timed out').catch(() =>
      client.close().catch(() => undefined),
    );
    return { ok: true };
  }

  private async probeSmtp(credentials: AccountCredentials, timeoutMs: number): Promise<ConnectionProbeResult> {
    if (!credentials.smtpHost?.trim()) {
      return { ok: false, error: 'SMTP_NOT_CONFIGURED' };
    }
    try {
      const client = this.smtpFactory({
        host: credentials.smtpHost.trim(),
        port: credentials.smtpPort ?? (credentials.tls === false ? 25 : 587),
        username: credentials.username,
        password: credentials.password,
        tls: credentials.tls !== false,
        timeoutMs,
      });
      if (typeof client.verify !== 'function') {
        return { ok: false, error: 'SMTP_PROBE_UNSUPPORTED' };
      }
      await withTimeout(client.verify(), timeoutMs, 'SMTP_TIMEOUT', `SMTP connection test exceeded ${timeoutMs} ms`);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: mapProbeError('SMTP', 'connect', err) };
    }
  }

  private async probeOAuthToken(
    provider: 'GMAIL_OAUTH' | 'OUTLOOK_GRAPH',
    credentials: AccountCredentials,
    timeoutMs: number,
  ): Promise<ConnectionProbeResult> {
    const accessToken = credentials.accessToken?.trim();
    const expiresAt = credentials.tokenExpiresAt ? Date.parse(credentials.tokenExpiresAt) : Number.NaN;
    const unexpired = Number.isNaN(expiresAt) || expiresAt > this.now().getTime();
    // A probe needs a usable access token. Refreshing would require persisting new tokens, which this test must not do.
    if (!accessToken || !unexpired) {
      return { ok: false, error: 'OAUTH_NOT_CONFIGURED' };
    }

    const url =
      provider === 'GMAIL_OAUTH'
        ? 'https://gmail.googleapis.com/gmail/v1/users/me/profile'
        : 'https://graph.microsoft.com/v1.0/me?$select=id';
    try {
      const response = await withTimeout(
        this.fetchImpl(url, {
          method: 'GET',
          headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        }),
        timeoutMs,
        'OAUTH_TIMEOUT',
        `OAuth token probe exceeded ${timeoutMs} ms`,
      );
      if (response.ok) return { ok: true };
      if (response.status === 401 || response.status === 403) return { ok: false, error: 'OAUTH_TOKEN_INVALID' };
      return { ok: false, error: 'OAUTH_PROBE_FAILED' };
    } catch (err) {
      if (err instanceof MultiAccountSyncError && err.code === 'OAUTH_TIMEOUT') return { ok: false, error: 'OAUTH_TIMEOUT' };
      if (isAbortError(err)) return { ok: false, error: 'OAUTH_TIMEOUT' };
      return { ok: false, error: 'OAUTH_NETWORK_ERROR' };
    }
  }

  private async probeMox(credentials: AccountCredentials, timeoutMs: number): Promise<ConnectionProbeResult> {
    try {
      const client = this.createMoxClient(credentials);
      const health = await withTimeout(client.healthCheck(), timeoutMs, 'MOX_TIMEOUT', 'Mox health probe timed out');
      return health.reachable ? { ok: true } : { ok: false, error: 'MOX_UNREACHABLE' };
    } catch (err) {
      if (err instanceof MultiAccountSyncError) {
        if (err.code === 'MOX_TIMEOUT') return { ok: false, error: 'MOX_TIMEOUT' };
        if (err.code.startsWith('INVALID_MOX')) return { ok: false, error: 'MOX_NOT_CONFIGURED' };
      }
      return { ok: false, error: 'MOX_UNREACHABLE' };
    }
  }

  private async dispatchLiveSync(
    record: StoredAccountRecord,
    credentials: AccountCredentials,
    options: LiveSyncOptions,
    warnings: string[],
    maxMessages: number,
  ): Promise<ProviderSyncOutcome> {
    switch (record.provider) {
      case 'GMAIL_OAUTH':
        return this.syncGmail(record, credentials, options, maxMessages, warnings);
      case 'OUTLOOK_GRAPH':
        return this.syncOutlook(record, credentials, options, maxMessages, warnings);
      case 'CUSTOM_IMAP':
        return this.syncImap(record, credentials, options, maxMessages);
      case 'QUANT_MOX':
        return this.syncMox(record, credentials, options, warnings, maxMessages);
      default:
        throw new MultiAccountSyncError(
          'UNSUPPORTED_PROVIDER',
          `Unsupported mail provider '${String(record.provider)}'`,
          400,
        );
    }
  }

  /** Drain a saved tail first. A page token or terminal watermark applies AFTER its last item. */
  private async collectBatch(
    saved: ProviderPage | undefined,
    maxMessages: number,
    readPage: (next?: string) => Promise<ProviderPage>,
  ): Promise<{ items: ProviderItem[]; page?: ProviderPage; end?: string }> {
    const items: ProviderItem[] = [];
    const seen = new Set<string>();
    let pages = 0;
    let page = saved ?? await readPage();
    if (!saved) pages++;
    for (;;) {
      let i = 0;
      while (i < page.pending.length && items.length < maxMessages) {
        const item = page.pending[i++]!;
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
      if (i === page.pending.length && !page.next) return { items, end: page.end };
      if (items.length >= maxMessages || pages >= 20) {
        return { items, page: { ...page, pending: page.pending.slice(i) } };
      }
      page = await readPage(page.next);
      pages++;
    }
  }

  // ---- Gmail REST ---------------------------------------------------------

  private async syncGmail(
    record: StoredAccountRecord,
    credentials: AccountCredentials,
    options: LiveSyncOptions,
    maxMessages: number,
    warnings: string[],
  ): Promise<ProviderSyncOutcome> {
    const token = await this.ensureAccessToken(record, credentials, 'GMAIL_OAUTH', options);
    const headers = { authorization: `Bearer ${token.accessToken}`, accept: 'application/json' };
    const base = 'https://gmail.googleapis.com/gmail/v1/users/me';
    const mailbox = options.mailbox?.trim() || 'INBOX';
    const folder = options.forceFullResync ? undefined : folderCursorOf(record.syncCursor, mailbox);
    let requiresFullResync = !folder;
    const saved = folder?.page;
    let baseline = folder?.historyId;
    let listing = !baseline || saved?.kind === 'list';
    const removed = new Map<string, RemovedMessageRef>();
    type Ref = { id: string; labelIds?: string[] };
    type HistoryRef = Array<{ message: Ref }>;
    type History = { messages?: Ref[]; messagesAdded?: HistoryRef; messagesDeleted?: HistoryRef };

    const readPage = async (next?: string): Promise<ProviderPage> => {
      this.assertCurrent(record);
      if (!baseline) {
        // Capture BEFORE listing: mail delivered during pagination belongs to the next history pass.
        const profile = await this.requestJson<{ historyId?: string }>(`${base}/profile`, { headers }, options, 'Gmail profile');
        this.assertCurrent(record);
        baseline = checkedHistoryId(profile.historyId);
      }
      const url = new URL(`${base}/${listing ? 'messages' : 'history'}`);
      url.searchParams.set('maxResults', String(maxMessages));
      url.searchParams.set(listing ? 'labelIds' : 'labelId', mailbox);
      if (!listing) {
        url.searchParams.set('startHistoryId', baseline);
        url.searchParams.append('historyTypes', 'messageAdded');
        url.searchParams.append('historyTypes', 'messageDeleted');
      }
      if (next) url.searchParams.set('pageToken', next);
      const res = await this.requestText(url.href, { headers }, options);
      if (!listing && (res.status === 404 || res.status === 410)) {
        throw new MultiAccountSyncError('GMAIL_HISTORY_EXPIRED', 'History expired', 502);
      }
      if (!res.ok) throw new MultiAccountSyncError(listing ? 'GMAIL_LIST_FAILED' : 'GMAIL_HISTORY_SYNC_FAILED', 'Gmail listing failed', 502);
      const data = this.parseJson<{
        messages?: Ref[]; history?: History[]; nextPageToken?: string; historyId?: string;
      }>(res.text, 'Gmail listing');
      providerData(res.text.trim() && data && typeof data === 'object' && !Array.isArray(data) && !('error' in data));
      providerData(data.messages === undefined || Array.isArray(data.messages));
      providerData(data.history === undefined || Array.isArray(data.history));
      const refs = listing ? data.messages ?? [] : (data.history ?? []).flatMap((entry) =>
        entry.messagesAdded?.map((addition) => addition.message) ?? (entry.messagesDeleted ? [] : entry.messages ?? []));
      for (const entry of listing ? [] : data.history ?? []) {
        for (const { message } of entry.messagesDeleted ?? []) {
          providerData(message && typeof message === 'object');
          const providerMessageId = checkedMessageId(message.id);
          removed.set(providerMessageId, { providerMessageId, mailbox, reason: 'deleted' });
        }
      }
      const pending = refs.filter((ref) => {
        providerData(ref && (ref.labelIds === undefined || Array.isArray(ref.labelIds)));
        return !ref.labelIds || ref.labelIds.includes(mailbox);
      }).map(({ id }) => ({ id }));
      return checkedPage({
        kind: listing ? 'list' : 'history', pending, next: data.nextPageToken,
        end: data.nextPageToken === undefined ? (listing ? baseline : checkedHistoryId(data.historyId)) : undefined,
      }, false);
    };

    let batch;
    try {
      batch = await this.collectBatch(saved, maxMessages, readPage);
    } catch (error) {
      if (!(error instanceof MultiAccountSyncError) || error.code !== 'GMAIL_HISTORY_EXPIRED') throw error;
      baseline = undefined;
      listing = requiresFullResync = true;
      removed.clear();
      batch = await this.collectBatch(undefined, maxMessages, readPage);
    }
    const messages: SyncMessageEnvelope[] = [];
    for (const { id } of batch.items) {
      this.assertCurrent(record);
      const url = `${base}/messages/${encodeURIComponent(id)}?format=raw`;
      const res = await this.requestText(url, { headers }, options);
      // Deleted after listing: skip it so the checkpoint can advance instead of retrying forever.
      if (res.status === 404) {
        warnings.push('MESSAGE_NOT_FOUND');
        continue;
      }
      if (!res.ok) throw new MultiAccountSyncError('GMAIL_MESSAGE_FETCH_FAILED', 'Gmail message unavailable', 502);
      const data = this.parseJson<{ raw?: string; labelIds?: string[] }>(res.text, 'Gmail message');
      providerData(typeof data.raw === 'string' && /^[A-Za-z0-9_+/-]+={0,2}$/.test(data.raw));
      providerData(data.labelIds === undefined || Array.isArray(data.labelIds));
      if (data.labelIds && !data.labelIds.includes(mailbox)) continue;
      const envelope = this.buildEnvelope('GMAIL_OAUTH', id, decodeBase64Url(data.raw), mailbox);
      providerData(envelope?.parsed.from);
      messages.push({ ...envelope, unread: data.labelIds?.includes('UNREAD') });
    }
    const patch = { mailbox, historyId: checkedHistoryId(batch.end ?? baseline), page: batch.page, hasMore: Boolean(batch.page) };
    return { messages, patch, requiresFullResync, removed: [...removed.values()] };
  }

  // ---- Microsoft Graph ----------------------------------------------------

  private async syncOutlook(
    record: StoredAccountRecord,
    credentials: AccountCredentials,
    options: LiveSyncOptions,
    maxMessages: number,
    warnings: string[],
  ): Promise<ProviderSyncOutcome> {
    const token = await this.ensureAccessToken(record, credentials, 'OUTLOOK_GRAPH', options);
    const headers = { authorization: `Bearer ${token.accessToken}`, accept: 'application/json' };
    const mailbox = options.mailbox?.trim() || 'inbox';
    const base = 'https://graph.microsoft.com/v1.0/me';
    const initial = `${base}/mailFolders/${encodeURIComponent(mailbox)}/messages/delta?$select=id,isRead,receivedDateTime&$orderby=receivedDateTime%20desc`;
    const folder = options.forceFullResync ? undefined : folderCursorOf(record.syncCursor, mailbox);
    let requiresFullResync = !folder;
    const saved = folder?.page;
    let delta = folder?.deltaToken;
    const removed = new Map<string, RemovedMessageRef>();
    const readPage = async (next?: string): Promise<ProviderPage> => {
      this.assertCurrent(record);
      const url = checkedGraphLink(next ?? delta ?? initial);
      const res = await this.requestText(url, { headers: { ...headers, prefer: `odata.maxpagesize=${maxMessages}` } }, options);
      if ((res.status === 410 || res.status === 404) && url !== initial) {
        throw new MultiAccountSyncError('GRAPH_DELTA_EXPIRED', 'Delta expired', 502);
      }
      if (!res.ok) throw new MultiAccountSyncError('GRAPH_DELTA_SYNC_FAILED', 'Graph listing failed', 502);
      const data = this.parseJson<{
        value?: GraphMessage[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string;
      }>(res.text, 'Graph delta');
      providerData(Array.isArray(data.value));
      for (const item of data.value) {
        if ('@removed' in item) {
          const providerMessageId = checkedMessageId(item.id);
          removed.set(providerMessageId, { providerMessageId, mailbox, reason: 'removed' });
        }
      }
      const pending = data.value.filter((item) => !('@removed' in item)).map((item) => ({
        id: checkedMessageId(item.id), unread: typeof item.isRead === 'boolean' ? !item.isRead : undefined,
      }));
      return checkedPage({ kind: 'graph', pending, next: data['@odata.nextLink'], end: data['@odata.deltaLink'] }, true);
    };
    let batch;
    try {
      batch = await this.collectBatch(saved, maxMessages, readPage);
    } catch (error) {
      if (!(error instanceof MultiAccountSyncError) || error.code !== 'GRAPH_DELTA_EXPIRED') throw error;
      delta = undefined;
      requiresFullResync = true;
      removed.clear();
      batch = await this.collectBatch(undefined, maxMessages, readPage);
    }
    const messages: SyncMessageEnvelope[] = [];
    for (const { id, unread } of batch.items) {
      this.assertCurrent(record);
      const url = `${base}/messages/${encodeURIComponent(id)}/$value`;
      const res = await this.requestText(url, { headers: { ...headers, accept: 'message/rfc822' } }, options);
      // A JSON projection can silently lose attachments and reply headers. Retry the original checkpoint instead.
      // Deleted after the delta page: skip it so the checkpoint can advance.
      if (res.status === 404) {
        warnings.push('MESSAGE_NOT_FOUND');
        continue;
      }
      if (!res.ok || !res.text.trim()) throw new MultiAccountSyncError('GRAPH_MESSAGE_FETCH_FAILED', 'Graph MIME unavailable', 502);
      const envelope = this.buildEnvelope('OUTLOOK_GRAPH', id, res.text, mailbox);
      providerData(envelope?.parsed.from);
      messages.push({ ...envelope, unread });
    }
    const patch = { mailbox, deltaToken: batch.end ?? delta, page: batch.page, hasMore: Boolean(batch.page) };
    return { messages, patch, requiresFullResync, removed: [...removed.values()] };
  }

  // ---- IMAP4rev1 ----------------------------------------------------------

  private async syncImap(
    record: StoredAccountRecord,
    credentials: AccountCredentials,
    options: LiveSyncOptions,
    maxMessages: number,
  ): Promise<{ messages: SyncMessageEnvelope[]; patch: SyncCursorPatch; requiresFullResync: boolean }> {
    if (!credentials.imapHost?.trim() || !credentials.username?.trim() || !credentials.password) {
      throw new MultiAccountSyncError(
        'INVALID_IMAP_CREDENTIALS',
        'CUSTOM_IMAP requires imapHost, username, and password',
        400,
      );
    }
    const port = credentials.imapPort ?? (credentials.tls === false ? 143 : 993);
    const client = (options.imapClientFactory ?? this.imapFactory)({
      host: credentials.imapHost.trim(),
      port,
      username: credentials.username,
      password: credentials.password,
      tls: credentials.tls !== false,
      timeoutMs: resolveTimeout(options.timeoutMs),
    });

    try {
      await client.connect();
      await client.login();
      const mailbox = options.mailbox?.trim() || 'INBOX';
      const { uidValidity } = await client.selectMailbox(mailbox);
      const previousUidValidity = record.syncCursor.uidValidity;
      const requiresFullResync =
        Boolean(options.forceFullResync) ||
        (previousUidValidity !== undefined && uidValidity > 0 && previousUidValidity !== uidValidity);

      const minUid = requiresFullResync ? 1 : (record.syncCursor.lastUid ?? 0) + 1;
      const available = await client.searchUids(minUid);
      const uids = available.slice(0, maxMessages);
      const fetched = uids.length > 0 ? await client.fetchMessages(uids) : [];

      const messages: SyncMessageEnvelope[] = [];
      let highestUid = requiresFullResync ? 0 : (record.syncCursor.lastUid ?? 0);
      for (const item of fetched) {
        if (!item.raw.trim()) {
          throw new MultiAccountSyncError('IMAP_FETCH_FAILED', 'IMAP returned an empty message', 502);
        }
        const envelope = this.buildEnvelope(
          'CUSTOM_IMAP',
          String(item.uid),
          item.raw,
          mailbox,
          item.uid,
          item.flags,
        );
        if (!envelope) throw new MultiAccountSyncError('IMAP_FETCH_FAILED', 'IMAP message could not be parsed', 502);
        messages.push({ ...envelope, unread: !item.flags.some((flag) => flag.toLowerCase() === '\\seen') });
        highestUid = Math.max(highestUid, item.uid);
      }

      const received = new Set(fetched.map((item) => item.uid));
      if (uids.some((uid) => !received.has(uid))) throw new MultiAccountSyncError('IMAP_FETCH_FAILED', 'Incomplete IMAP batch', 502);
      const patch: SyncCursorPatch = {
        hasMore: available.length > maxMessages,
        uidValidity: uidValidity > 0 ? uidValidity : previousUidValidity,
        lastUid: highestUid > 0 ? highestUid : undefined,
      };
      return { messages, patch, requiresFullResync };
    } finally {
      try {
        await client.logout();
      } catch {
        await client.close().catch(() => undefined);
      }
    }
  }

  // ---- QuantMail Sovereign (Mox) ------------------------------------------

  private async syncMox(
    record: StoredAccountRecord,
    credentials: AccountCredentials,
    options: LiveSyncOptions,
    warnings: string[],
    maxMessages: number,
  ): Promise<{ messages: SyncMessageEnvelope[]; patch: SyncCursorPatch; requiresFullResync: boolean }> {
    if (credentials.moxBaseUrl?.trim()) {
      try {
        const health = await this.createMoxClient(credentials).healthCheck();
        if (!health.reachable) {
          warnings.push('Mox WebAPI is unreachable; using the internal ingest cursor');
        }
      } catch (err) {
        warnings.push(
          `Mox WebAPI probe failed${err instanceof MultiAccountSyncError ? ` (${err.code})` : ''}; using the internal ingest cursor`,
        );
      }
    }

    const cursor = record.syncCursor.lastUid ?? 0;
    let drained: Array<{ raw: string; folder?: string }>;

    if (this.moxInbox) {
      const page = await this.moxInbox.listInbox({ cursor, maxMessages });
      drained = page.messages.slice(0, maxMessages);
      const messages: SyncMessageEnvelope[] = [];
      for (const entry of drained) {
        const envelope = this.buildEnvelope('QUANT_MOX', `mox-${cursor + messages.length + 1}`, entry.raw, entry.folder ?? 'INBOX');
        if (envelope) messages.push(envelope);
        else throw new MultiAccountSyncError('MOX_FETCH_FAILED', 'Invalid inbox message', 502);
      }
      const nextCursor = toPositiveInt(page.nextCursor) ?? cursor + messages.length;
      return {
        messages,
        patch: { lastUid: page.messages.length > maxMessages ? cursor + messages.length : nextCursor, hasMore: page.messages.length > maxMessages },
        requiresFullResync: Boolean(options.forceFullResync),
      };
    }

    const queue = this.pendingIngest.get(record.accountId) ?? [];
    // Remove entries only after onMessage and the checkpoint write both succeed.
    drained = queue.slice(0, maxMessages);

    const messages: SyncMessageEnvelope[] = [];
    for (const entry of drained) {
      const envelope = this.buildEnvelope(
        'QUANT_MOX',
        `mox-${cursor + messages.length + 1}`,
        entry.raw,
        entry.folder ?? 'INBOX',
      );
      if (envelope) messages.push(envelope);
      else throw new MultiAccountSyncError('MOX_FETCH_FAILED', 'Invalid queued message', 502);
    }

    return {
      messages,
      patch: { lastUid: cursor + messages.length, hasMore: queue.length > maxMessages },
      requiresFullResync: Boolean(options.forceFullResync),
    };
  }

  // ---- Shared transport helpers -------------------------------------------

  private buildEnvelope(
    provider: MailProviderType,
    providerMessageId: string,
    raw: string,
    folder: string,
    uid?: number,
    flags: string[] = [],
  ): SyncMessageEnvelope | null {
    try {
      const parsed = parseRawEmail(raw);
      return {
        provider,
        providerMessageId,
        messageId: parsed.messageId,
        raw,
        parsed,
        folder,
        uid,
        flags: [...flags],
      };
    } catch {
      return null;
    }
  }

  private createMoxClient(credentials: AccountCredentials): MoxWebApiClient {
    if (!credentials.moxBaseUrl?.trim()) {
      throw new MultiAccountSyncError('INVALID_MOX_CONFIG', 'QUANT_MOX requires moxBaseUrl', 400);
    }
    const username = credentials.username?.trim() || 'quantmail';
    const password = credentials.moxApiKey?.trim() || credentials.password;
    if (!password) {
      throw new MultiAccountSyncError('INVALID_MOX_CREDENTIALS', 'QUANT_MOX requires moxApiKey or password', 400);
    }
    return new MoxWebApiClient({
      baseUrl: credentials.moxBaseUrl,
      username,
      password,
      fetchImpl: guardFetch(this.fetchImpl),
    });
  }

  private async ensureAccessToken(
    record: StoredAccountRecord,
    credentials: AccountCredentials,
    provider: 'GMAIL_OAUTH' | 'OUTLOOK_GRAPH',
    options: LiveSyncOptions,
  ): Promise<AccountCredentials> {
    const expiresAt = credentials.tokenExpiresAt ? Date.parse(credentials.tokenExpiresAt) : Number.NaN;
    const stillValid =
      Boolean(credentials.accessToken?.trim()) && (Number.isNaN(expiresAt) || expiresAt - this.now().getTime() > 60_000);
    if (stillValid) {
      return credentials;
    }
    if (!credentials.refreshToken?.trim()) {
      throw new MultiAccountSyncError(
        'OAUTH_REFRESH_REQUIRED',
        'Reconnect this mailbox',
        409,
      );
    }

    const active = this.refreshing.get(record);
    if (active) return active;
    const refresh = this.refreshForProvider(record, credentials, provider, options);
    this.refreshing.set(record, refresh);
    try {
      return await refresh;
    } finally {
      this.refreshing.delete(record);
    }
  }

  private refreshForProvider(
    record: StoredAccountRecord, credentials: AccountCredentials,
    provider: 'GMAIL_OAUTH' | 'OUTLOOK_GRAPH', options: LiveSyncOptions,
  ): Promise<AccountCredentials> {
    if (provider === 'GMAIL_OAUTH') {
      return this.refreshOAuthToken(record, credentials, {
        endpoint: 'https://oauth2.googleapis.com/token',
        clientId: credentials.clientId?.trim() || process.env.GOOGLE_CLIENT_ID?.trim(),
        scope: undefined,
        options,
      });
    }

    const tenant = credentials.tenantId?.trim() || process.env.MS_TENANT_ID?.trim() || 'common';
    return this.refreshOAuthToken(record, credentials, {
      endpoint: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
      clientId:
        credentials.clientId?.trim() ||
        process.env.MS_CLIENT_ID?.trim() ||
        process.env.AZURE_CLIENT_ID?.trim(),
      scope: 'https://graph.microsoft.com/.default offline_access',
      options,
    });
  }

  private async refreshOAuthToken(
    record: StoredAccountRecord,
    credentials: AccountCredentials,
    config: { endpoint: string; clientId?: string; scope?: string; options: LiveSyncOptions },
  ): Promise<AccountCredentials> {
    if (!config.clientId) {
      throw new MultiAccountSyncError(
        'OAUTH_CLIENT_ID_REQUIRED',
        `OAuth token refresh requires a clientId for account '${record.accountId}'`,
        400,
      );
    }
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: credentials.refreshToken ?? '',
      client_id: config.clientId,
    });
    if (credentials.clientSecret) form.set('client_secret', credentials.clientSecret);
    if (config.scope) form.set('scope', config.scope);

    const response = await this.requestText(
      config.endpoint,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
      },
      config.options,
    );

    if (!response.ok) {
      throw new MultiAccountSyncError(
        'OAUTH_REFRESH_FAILED',
        'OAuth token refresh failed',
        409,
      );
    }

    const payload = this.parseJson<{
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      token_type?: string;
    }>(response.text, 'OAuth token refresh');

    if (typeof payload?.access_token !== 'string' || !payload.access_token.trim()) {
      throw new MultiAccountSyncError('OAUTH_REFRESH_FAILED', 'OAuth token refresh failed', 409);
    }

    const expiresIn = Number.isFinite(payload.expires_in) ? Number(payload.expires_in) : 3600;
    const updated: AccountCredentials = {
      ...credentials,
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token?.trim() || credentials.refreshToken,
      tokenExpiresAt: new Date(this.now().getTime() + expiresIn * 1000).toISOString(),
    };
    this.assertCurrent(record);
    this.persistCredentials(record, updated);
    this.saveAccount?.(this.toRedactedAccount(record));
    return updated;
  }

  private persistCredentials(record: StoredAccountRecord, credentials: AccountCredentials): void {
    const encrypted = this.vault.encrypt(credentials, record.accountId, record.ownerId);
    record.encryptedCredentials = encrypted;
    record.credentialFingerprint = createHash('sha256')
      .update(`${encrypted.keyId}:${encrypted.ivHex}:${encrypted.authTagHex}`)
      .digest('hex')
      .slice(0, 16);
    record.updatedAt = this.now().toISOString();
  }

  private parseJson<T>(text: string, label: string): T {
    if (!text.trim()) {
      return {} as T;
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new MultiAccountSyncError('PROVIDER_INVALID_RESPONSE', `${label} returned non-JSON content`, 502);
    }
  }

  private async requestJson<T>(
    url: string,
    init: RequestInit,
    options: LiveSyncOptions,
    label: string,
  ): Promise<T> {
    const response = await this.requestText(url, init, options);
    if (!response.ok) {
      throw new MultiAccountSyncError('PROVIDER_HTTP_ERROR', `${label} failed with HTTP ${response.status}`, 502);
    }
    return this.parseJson<T>(response.text, label);
  }

  private async requestText(
    url: string,
    init: RequestInit,
    options: LiveSyncOptions,
  ): Promise<{ ok: boolean; status: number; text: string; headers: Headers }> {
    const fetchImpl = options.fetchImpl ?? this.fetchImpl;
    const timeoutMs = resolveTimeout(options.timeoutMs);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;

    try {
      const response = await fetchImpl(url, { ...init, redirect: 'manual', signal });
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        throw new MultiAccountSyncError('PROVIDER_REDIRECT', 'Unexpected provider redirect', 502);
      }
      if (response.status === 401 || response.status === 403) {
        throw new MultiAccountSyncError('ACCOUNT_NEEDS_REAUTH', 'Reconnect this mailbox', 409);
      }
      const text = await response.text();
      return { ok: response.ok, status: response.status, text, headers: response.headers };
    } catch (err) {
      if (err instanceof MultiAccountSyncError) throw err;
      if (isAbortError(err)) {
        throw new MultiAccountSyncError('PROVIDER_TIMEOUT', 'Mail provider request timed out', 504);
      }
      throw new MultiAccountSyncError('PROVIDER_NETWORK_ERROR', 'Mail provider request failed', 502);
    }
  }

  private assertCurrent(record: StoredAccountRecord): void {
    if (this.accounts.get(record.accountId) !== record) {
      throw new MultiAccountSyncError('ACCOUNT_CHANGED', 'Mailbox authorization changed', 409);
    }
  }

  private requireOwnedRecord(accountId: string, ownerId: string): StoredAccountRecord {
    const record = this.accounts.get(accountId);
    if (!record) {
      throw new MultiAccountSyncError('ACCOUNT_NOT_FOUND', `Account '${accountId}' not found`, 404);
    }
    if (record.ownerId !== ownerId) {
      throw new MultiAccountSyncError('OWNER_MISMATCH', `Account '${accountId}' does not belong to this owner`, 403);
    }
    return record;
  }

  private assertHasCredentials(record: StoredAccountRecord): void {
    if (!record.hasCredentials || record.status === 'NEEDS_REAUTH') {
      throw new MultiAccountSyncError(
        'ACCOUNT_NEEDS_REAUTH',
        `Account '${record.accountId}' must be reconnected: credentials were not restored after restart`,
        409,
      );
    }
  }

  private toRedactedAccount(record: StoredAccountRecord): RedactedMailAccount {
    const meta = MAIL_PROVIDER_CATALOG[record.provider];
    return {
      accountId: record.accountId,
      ownerId: record.ownerId,
      provider: record.provider,
      providerName: meta.displayName,
      badgeColor: meta.badgeColor,
      email: record.email,
      displayName: record.displayName,
      aliases: record.aliases.map((a) => ({ ...a })),
      status: record.status,
      hasCredentials: record.hasCredentials,
      ...(record.status === 'NEEDS_REAUTH' ? { needsReauth: true } : {}),
      credentialVault: {
        algorithm: record.encryptedCredentials.algorithm,
        keyId: record.encryptedCredentials.keyId,
        encryptedAt: record.encryptedCredentials.encryptedAt,
        fingerprint: record.credentialFingerprint,
      },
      syncCursor: structuredClone(record.syncCursor),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }
}
