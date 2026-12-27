/**
 * Quant ID configuration (ADR-024 / ADR-025). This module must not import oidc-provider so
 * server.ts can load it statically; the provider itself is loaded lazily from ./index.js.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { PortalActivity, PortalPasskey, PortalSession } from './account-portal.js';
import { DEFAULT_LOGIN_LIMITS, type QuantIdLoginLimits } from './rate-limit.js';

export const QUANT_ID_MOUNT = '/oidc';

type Env = Record<string, string | undefined>;

export type QuantIdAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';

/** One client entry, as written in the QUANTID_CLIENTS_PATH JSON array. */
export interface QuantIdClientConfig {
  client_id: string;
  /** Only accepted from code (tests). The clients file must use `secretEnv`. */
  client_secret?: string;
  /** Name of the env var that holds the client secret. */
  secretEnv?: string;
  redirect_uris: string[];
  token_endpoint_auth_method?: QuantIdAuthMethod;
  grant_types?: string[];
  /**
   * OIDC `application_type`. When omitted it is derived: `native` if any redirect_uri is a
   * custom scheme or an http loopback URI, otherwise `web`. See oidc-provider 9.16.1 rules
   * documented on `validateRedirectForType`.
   */
  applicationType?: 'web' | 'native';
  /** Skip PKCE. Only allowed for confidential clients (Gitea's OAuth2 source sends no PKCE). */
  pkceExempt?: boolean;
  /** Resource indicators (RFC 8707) this client may request. */
  resources?: string[];
  /** Resource scopes this client may receive. Omitted means every scope of its resources. */
  scope?: string;
  /** Name shown on the login and consent pages. Defaults to client_id. */
  client_name?: string;
  /** OIDC back-channel logout endpoint (https; http only for loopback in non-production). */
  backchannel_logout_uri?: string;
  /** Whether logout tokens must carry the `sid` claim. */
  backchannel_logout_session_required?: boolean;
}

export interface QuantIdResourceServerConfig {
  audience?: string;
  scope: string;
}

export interface QuantIdOptions {
  enabled?: boolean;
  /**
   * Dev mode: allows an http or Host-derived issuer, an in-memory DB, ephemeral signing keys and
   * random cookie keys. Same as QUANTID_DEV=1. Never applies when NODE_ENV=production.
   */
  dev?: boolean;
  issuer?: string;
  dbPath?: string;
  keySecret?: string;
  /** Cookie signing keys, newest first. */
  cookieKeys?: string[];
  clients?: QuantIdClientConfig[];
  clientsPath?: string;
  resourceServers?: Record<string, QuantIdResourceServerConfig>;
  trustProxy?: boolean;
  /** Login throttling. Code only (tests); production uses DEFAULT_LOGIN_LIMITS. */
  loginLimits?: Partial<QuantIdLoginLimits>;
  /** Directory for QuantID portal state and avatars. */
  dataDir?: string;
  /** Parent domain for the cross-subdomain `qid_sso` cookie. Defaults to quantmail.in. */
  ssoCookieDomain?: string;
  /** Defaults to QUANTID_WEB_ORIGIN, then https://quantmail.in. */
  webOrigin?: string;
}

export interface QuantIdResolvedClient {
  clientId: string;
  clientName: string;
  clientSecret?: string;
  redirectUris: string[];
  authMethod: QuantIdAuthMethod;
  grantTypes: string[];
  /** `native` or `web`, explicit or derived from the redirect URIs. */
  applicationType: 'web' | 'native';
  pkceExempt: boolean;
  resources: string[];
  scopes: string[] | null;
  backchannelLogoutUri?: string;
  backchannelLogoutSessionRequired?: boolean;
}

export interface QuantIdResolvedConfig {
  /** Fixed issuer, or null to derive `http://<host>/oidc` per request (dev mode only). */
  issuer: string | null;
  dbPath: string;
  /** Null means ephemeral, unpersisted signing keys (dev mode only). */
  keySecret: string | null;
  cookieKeys: string[];
  clients: QuantIdResolvedClient[];
  resourceServers: Map<string, { audience: string; scope: string }>;
  trustProxy: boolean;
  loginLimits: QuantIdLoginLimits;
  /** True unless dev mode is on. Production rules apply to every NODE_ENV except an explicit dev opt-in. */
  production: boolean;
  /** Directory for portal/avatar storage. */
  dataDir: string;
  /** Parent domain used for the signed cross-subdomain SSO cookie. */
  ssoCookieDomain: string;
  /** Origin of the QuantMail web app, where "Create account" goes. */
  webOrigin: string;
}

export interface QuantIdAccount {
  id: string;
  email: string;
  handle: string;
  displayName: string;
}

export interface QuantIdPasskeyPublicKeyOptions {
  challenge: string;
  rpId: string;
  timeout: number;
  userVerification: 'required';
  allowCredentials: [];
}

export type QuantIdPasskeyOptionsResult =
  | { ok: true; challengeId: string; publicKey: QuantIdPasskeyPublicKeyOptions }
  | { ok: false; status: number; message: string; retryAfterSeconds?: number };

export type QuantIdPasskeyVerifyResult =
  | { ok: true; account: QuantIdAccount }
  | { ok: false; status: number; message: string; retryAfterSeconds?: number };

/** QuantMail's user directory, as seen by Quant ID. */
export interface QuantIdAccountPort {
  /** Checks the password with async scrypt. Unknown identifiers still cost one scrypt. */
  authenticate(identifier: string, password: string): Promise<QuantIdAccount | null>;
  /** Account id for an email or handle, without checking a password. Used for the login lockout. */
  accountIdFor(identifier: string): string | null;
  findAccount(id: string): QuantIdAccount | null;
  /** Creates WebAuthn login challenge options for /oidc/interaction/:uid/passkey/options. */
  createPasskeyLoginOptions?(
    req: IncomingMessage,
    issuerOrigin: string,
  ): Promise<QuantIdPasskeyOptionsResult> | QuantIdPasskeyOptionsResult;
  /** Verifies a WebAuthn passkey assertion for /oidc/interaction/:uid/passkey. */
  verifyPasskeyLogin?(
    req: IncomingMessage,
    challengeId: string,
    credential: unknown,
    issuerOrigin: string,
  ): Promise<QuantIdPasskeyVerifyResult> | QuantIdPasskeyVerifyResult;
  /** Groups/roles claim exposed in `groups` (default []). */
  groupsForAccount?(accountId: string): string[];
  /** Avatar metadata for the `picture` claim; defaults to readAvatar(dataDir, id). */
  avatarInfo?(accountId: string): QuantIdAvatarInfo | null;
  /** Account revision time (milliseconds or seconds); exposed as `updated_at` seconds. */
  updatedAtForAccount?(accountId: string): number | undefined;
  updateDisplayName?(accountId: string, displayName: string): { ok: boolean; message?: string };
  changePassword?(
    accountId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<{ ok: boolean; message?: string }> | { ok: boolean; message?: string };
  listPasskeys?(accountId: string): PortalPasskey[];
  renamePasskey?(accountId: string, credentialId: string, name: string): boolean;
  deletePasskey?(accountId: string, credentialId: string): boolean;
  listPortalActivity?(accountId: string): PortalActivity[];
  listBrowserSessions?(accountId: string): PortalSession[];
  revokeBrowserSession?(accountId: string, sessionId: string): boolean;
  revokeAllAuthSessions?(accountId: string): void | Promise<void>;
}

export interface QuantIdAvatarInfo {
  rev: number;
  hasAvatar: boolean;
}

export interface QuantIdCodeExchangeInput {
  req: IncomingMessage;
  clientId: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  nonce: string;
}

export type QuantIdCodeExchangeResult =
  | { ok: true; sub: string; clientId: string }
  | { ok: false; status: 400 | 401 | 503; code: 'INVALID_GRANT' | 'QUANT_ID_UNAVAILABLE'; message: string };

export interface QuantIdHandler {
  handle(req: IncomingMessage, res: ServerResponse, rawPath: string): Promise<void>;
  /** Redeem a public PKCE authorization code in-process and verify the returned ES256 ID token. */
  exchangeAuthorizationCode(input: QuantIdCodeExchangeInput): Promise<QuantIdCodeExchangeResult>;
  /** Delete every grant, session, code and token of an account. Returns the number of rows removed. */
  revokeAccount(accountId: string): number;
  /** Null unless `token` is a live `quanty-mail` access token for the QuantMail API. */
  verifyApiAccessToken(token: string): Promise<QuantIdApiAccess | null>;
  /** QuantMail logout: the account stays listed in this browser's chooser, but as signed out. */
  signOutBrowser(accountId: string, req: IncomingMessage, res: ServerResponse): void;
  /** True when TOTP two-factor authentication is enabled on the account. */
  isTotpEnabled(accountId: string): boolean;
  /** Verify an authenticator TOTP code or single-use recovery code for the account. */
  verifyTotpOrRecovery(accountId: string, code: string): boolean;
  /** Establish a signed cross-subdomain `qid_sso` cookie for an authenticated account. */
  establishSsoSession(accountId: string, req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** Expire the cross-subdomain `qid_sso` cookie on this response. */
  clearSsoSession(req: IncomingMessage, res: ServerResponse): void;
  /** Best-effort back-channel logout notification to clients with a backchannel_logout_uri. */
  notifyBackchannelLogout(accountId: string): Promise<void>;
  close(): Promise<void>;
}

/** The only client whose access tokens the QuantMail API accepts: Quanty's "Connect QuantMail". */
export const QUANTY_MAIL_CLIENT_ID = 'quanty-mail';
export const QUANTMAIL_API_RESOURCE = 'https://mail.quantmail.in';

/** What a live `quanty-mail` access token stands for. */
export interface QuantIdApiAccess {
  ownerId: string;
  clientId: string;
  scopes: string[];
}

export const DEFAULT_RESOURCE_SERVERS: Readonly<Record<string, QuantIdResourceServerConfig>> = {
  'https://zing.quantmail.in': { scope: 'zing.post zing.read' },
  'https://mail.quantmail.in': { scope: 'mail.send mail.read mail.draft calendar.read calendar.write contacts.read' },
  'https://git.quantrinity.in': { scope: 'git.repo' },
};

const GRANT_TYPES = new Set(['authorization_code', 'refresh_token']);
const AUTH_METHODS = new Set<QuantIdAuthMethod>(['none', 'client_secret_basic', 'client_secret_post']);
const CLIENT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const MIN_SECRET_LENGTH = 32;

export function isQuantIdPath(rawPath: string): boolean {
  return rawPath === QUANT_ID_MOUNT || rawPath.startsWith(`${QUANT_ID_MOUNT}/`);
}

const QUANT_ID_ASSET_PATHS = new Set([
  '/favicon.ico',
  '/icon.svg',
  '/apple-touch-icon.png',
  '/icon-192.png',
  '/icon-512.png',
  '/manifest.webmanifest',
]);

/** Brand assets served on the issuer host root (id.quantmail.in). */
export function isQuantIdAssetPath(rawPath: string): boolean {
  return QUANT_ID_ASSET_PATHS.has(rawPath);
}

export function isQuantIdEnabled(option: QuantIdOptions | false | undefined, env: Env = process.env): boolean {
  if (option === false) return false;
  if (option && typeof option === 'object') return option.enabled !== false;
  const flag = env['QUANTID_ENABLED']?.trim().toLowerCase();
  return flag === '1' || flag === 'true';
}

const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const isTrue = (value: string | undefined): boolean => {
  const v = value?.trim().toLowerCase();
  return v === '1' || v === 'true';
};

/**
 * Resolve and validate the Quant ID config. Returns null when Quant ID is disabled (the
 * default). Throws when it is enabled with an unsafe config, so a bad production config
 * fails at startup instead of on the first sign-in. Error messages never include secrets.
 */
export function resolveQuantIdConfig(
  option: QuantIdOptions | false | undefined,
  env: Env = process.env,
): QuantIdResolvedConfig | null {
  if (!isQuantIdEnabled(option, env)) return null;
  const opts: QuantIdOptions = option || {};
  const problems: string[] = [];

  // Dev mode is opt-in. Any NODE_ENV other than an explicit dev request gets production rules,
  // so a staging box or a missing NODE_ENV cannot silently run with ephemeral keys.
  const devRequested = opts.dev ?? isTrue(env['QUANTID_DEV']);
  if (devRequested && env['NODE_ENV'] === 'production') {
    problems.push('QUANTID_DEV cannot be enabled when NODE_ENV=production');
  }
  const production = !devRequested || env['NODE_ENV'] === 'production';
  const strictHint = ' (set QUANTID_DEV=1 for local development)';

  const issuerRaw = nonEmpty(opts.issuer) ?? nonEmpty(env['QUANTID_ISSUER']);
  let issuer: string | null = null;
  if (issuerRaw) {
    issuer = validateIssuer(issuerRaw, production, problems);
  } else if (production) {
    problems.push(`QUANTID_ISSUER is required${strictHint}`);
  }

  const dbPath = nonEmpty(opts.dbPath) ?? nonEmpty(env['QUANTID_DB_PATH']) ?? (production ? '' : ':memory:');
  if (!dbPath) {
    problems.push(`QUANTID_DB_PATH is required${strictHint}`);
  } else if (production && dbPath === ':memory:') {
    problems.push(`QUANTID_DB_PATH must be a file${strictHint}`);
  }

  // Without a key secret (dev mode only) the signing key is generated per process and never
  // written to the database, so a restart cannot leave undecryptable keys behind.
  const keySecret = nonEmpty(opts.keySecret) ?? nonEmpty(env['QUANTID_KEY_SECRET']) ?? null;
  if (!keySecret) {
    if (production) problems.push(`QUANTID_KEY_SECRET is required${strictHint}`);
  } else if (keySecret.length < MIN_SECRET_LENGTH) {
    problems.push(`QUANTID_KEY_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
  }

  let cookieKeys = (opts.cookieKeys ?? (env['QUANTID_COOKIE_KEYS'] ?? '').split(','))
    .map((key) => key.trim())
    .filter(Boolean);
  if (cookieKeys.length === 0) {
    if (production) problems.push(`QUANTID_COOKIE_KEYS is required${strictHint}`);
    cookieKeys = [randomBytes(32).toString('base64url')];
  } else if (cookieKeys.some((key) => key.length < MIN_SECRET_LENGTH)) {
    problems.push(`every QUANTID_COOKIE_KEYS entry must be at least ${MIN_SECRET_LENGTH} characters`);
  }

  const resourceServers = resolveResourceServers(opts.resourceServers ?? DEFAULT_RESOURCE_SERVERS, problems);
  const clients = resolveClients(opts, env, resourceServers, production, problems);
  const trustProxy = opts.trustProxy ?? isTrue(env['QUANTID_TRUST_PROXY']);
  // An https issuer means TLS ends at a proxy (Caddy). Without trustProxy, oidc-provider sees
  // plain http and rejects every request, so fail at startup instead.
  if (production && issuer?.startsWith('https:') && !trustProxy) {
    problems.push('QUANTID_TRUST_PROXY must be set when the issuer is https behind a proxy');
  }

  const dataDirRaw =
    nonEmpty(opts.dataDir) ??
    nonEmpty(env['QUANTID_DATA_DIR']) ??
    nonEmpty(env['QUANTMAIL_DATA_DIR']);
  const dataDir =
    dataDirRaw ?? (dbPath && dbPath !== ':memory:' ? dirname(dbPath) : join(tmpdir(), 'quant-id'));
  const ssoCookieDomainRaw =
    nonEmpty(opts.ssoCookieDomain) ?? nonEmpty(env['QUANTID_SSO_COOKIE_DOMAIN']) ?? 'quantmail.in';
  const ssoCookieDomain = ssoCookieDomainRaw.toLowerCase();
  let webOrigin = 'https://quantmail.in';
  const webOriginRaw = nonEmpty(opts.webOrigin) ?? nonEmpty(env['QUANTID_WEB_ORIGIN']);
  if (webOriginRaw) {
    const url = URL.canParse(webOriginRaw) ? new URL(webOriginRaw) : null;
    if (url && (url.protocol === 'https:' || (!production && url.protocol === 'http:'))) webOrigin = url.origin;
    else problems.push('QUANTID_WEB_ORIGIN must be an https origin');
  }
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(ssoCookieDomain)) {
    problems.push('QUANTID_SSO_COOKIE_DOMAIN must be a valid domain name');
  }

  if (problems.length > 0) {
    throw new Error(`QuantID configuration is invalid: ${problems.join('; ')}`);
  }
  const loginLimits = { ...DEFAULT_LOGIN_LIMITS, ...(opts.loginLimits ?? {}) };
  return {
    issuer,
    dbPath,
    keySecret,
    cookieKeys,
    clients,
    resourceServers,
    trustProxy,
    loginLimits,
    production,
    dataDir,
    ssoCookieDomain,
    webOrigin,
  };
}

function validateIssuer(raw: string, production: boolean, problems: string[]): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push('QUANTID_ISSUER must be an absolute URL');
    return null;
  }
  if (url.search || url.hash || url.username || url.password) {
    problems.push('QUANTID_ISSUER must not contain credentials, a query or a fragment');
  }
  if (url.pathname !== QUANT_ID_MOUNT) {
    problems.push(`QUANTID_ISSUER path must be ${QUANT_ID_MOUNT}`);
  }
  if (url.protocol !== 'https:' && (production || url.protocol !== 'http:')) {
    problems.push(
      production
        ? 'QUANTID_ISSUER must use https (set QUANTID_DEV=1 for local development)'
        : 'QUANTID_ISSUER must use http or https',
    );
  }
  return `${url.origin}${QUANT_ID_MOUNT}`;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
// oidc-provider 9.16.1: lib/helpers/client_schema.js FORBIDDEN_SCHEMES.
const FORBIDDEN_SCHEMES = new Set(['javascript:', 'vbscript:', 'data:', 'blob:', 'file:', 'about:']);

/** True for an app scheme or an http loopback address, which only native clients may use. */
function isNativeRedirect(uri: string): boolean {
  const url = new URL(uri);
  if (url.protocol === 'http:') return LOOPBACK_HOSTS.has(url.hostname);
  return url.protocol !== 'https:';
}

/**
 * Derive `application_type` when the client does not set it: any app-scheme or http loopback
 * redirect makes it `native`; an all-https client stays `web`.
 */
function deriveApplicationType(uris: readonly string[]): 'web' | 'native' {
  return uris.some(isNativeRedirect) ? 'native' : 'web';
}

/**
 * Match oidc-provider 9.16.1's per-application_type redirect rules so a bad client fails at
 * startup, not when oidc-provider builds the client. Source read on the build host:
 * - lib/helpers/client_schema.js `redirectUris()` (lines ~636-690):
 *     web:    only http: or https: (https forced only for implicit, which we do not allow);
 *     native: http: only for loopback hosts; https: must NOT be a loopback host (claimed
 *             https URIs); any other scheme must not be one of FORBIDDEN_SCHEMES.
 * - lib/consts/client_attributes.js: LOOPBACKS = localhost / 127.0.0.1 / [::1], default
 *   application_type is `web`, and the allowed values are `native` and `web`.
 * - lib/models/client.js `#redirectAllowed()`: for native clients an http loopback redirect
 *   matches port-agnostically (stripLoopbackPort), so a registered port may differ at runtime.
 *
 * Returns a human-readable problem, or null when the URI is valid for the type.
 */
function validateRedirectForType(uri: string, type: 'web' | 'native'): string | null {
  const url = new URL(uri);
  if (url.hash) return 'redirect_uri must not contain a fragment';
  if (type === 'web') {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return `applicationType is web but redirect_uri ${uri} uses a non-web URI scheme; set applicationType to native`;
    }
    return null;
  }
  if (url.protocol === 'http:') {
    if (!LOOPBACK_HOSTS.has(url.hostname)) {
      return `native client redirect_uri ${uri} uses http with a non-loopback host`;
    }
    return null;
  }
  if (url.protocol === 'https:') {
    if (LOOPBACK_HOSTS.has(url.hostname)) {
      return `native client redirect_uri ${uri} uses https with a loopback host`;
    }
    return null;
  }
  if (FORBIDDEN_SCHEMES.has(url.protocol)) {
    return `native client redirect_uri ${uri} uses the forbidden ${url.protocol.slice(0, -1)} scheme`;
  }
  return null;
}

/** https anywhere, http only to loopback, and custom schemes (native apps). */
function isAllowedRedirect(uri: string): boolean {
  const url = new URL(uri);
  if (url.protocol !== 'http:') return true;
  return LOOPBACK_HOSTS.has(url.hostname);
}

function resolveResourceServers(
  input: Readonly<Record<string, QuantIdResourceServerConfig>>,
  problems: string[],
): Map<string, { audience: string; scope: string }> {
  const servers = new Map<string, { audience: string; scope: string }>();
  for (const [indicator, server] of Object.entries(input)) {
    let url: URL;
    try {
      url = new URL(indicator);
    } catch {
      problems.push(`resource server ${indicator} must be an absolute URL`);
      continue;
    }
    if (url.hash) {
      problems.push(`resource server ${indicator} must not contain a fragment`);
      continue;
    }
    if (!server || typeof server.scope !== 'string' || !server.scope.trim()) {
      problems.push(`resource server ${indicator} needs a scope`);
      continue;
    }
    servers.set(indicator, { audience: server.audience ?? indicator, scope: server.scope.trim() });
  }
  return servers;
}

function readClientsFile(path: string, problems: string[]): unknown[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    problems.push(`QUANTID_CLIENTS_PATH could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Do not echo the parser message: it quotes file content.
    problems.push('QUANTID_CLIENTS_PATH is not valid JSON');
    return [];
  }
  if (!Array.isArray(parsed)) {
    problems.push('QUANTID_CLIENTS_PATH must contain a JSON array');
    return [];
  }
  return parsed;
}

function resolveClients(
  opts: QuantIdOptions,
  env: Env,
  resourceServers: Map<string, { audience: string; scope: string }>,
  production: boolean,
  problems: string[],
): QuantIdResolvedClient[] {
  let entries: unknown[] = [];
  let fromFile = false;
  if (opts.clients) {
    entries = opts.clients;
  } else {
    const path = nonEmpty(opts.clientsPath) ?? nonEmpty(env['QUANTID_CLIENTS_PATH']);
    if (path) {
      entries = readClientsFile(path, problems);
      fromFile = true;
    }
  }

  const clients: QuantIdResolvedClient[] = [];
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`client #${index} must be an object`);
      return;
    }
    const c = entry as Record<string, unknown>;
    const clientId = c['client_id'];
    if (typeof clientId !== 'string' || !CLIENT_ID_PATTERN.test(clientId)) {
      problems.push(`client #${index} has an invalid client_id`);
      return;
    }
    if (seen.has(clientId)) {
      problems.push(`client ${clientId} is listed twice`);
      return;
    }
    seen.add(clientId);
    if (fromFile && 'client_secret' in c) {
      problems.push(`client ${clientId}: client_secret is not allowed in the clients file, use secretEnv`);
      return;
    }

    const redirectUris = c['redirect_uris'];
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length === 0 ||
      !redirectUris.every((uri) => typeof uri === 'string' && URL.canParse(uri))
    ) {
      problems.push(`client ${clientId} needs redirect_uris as absolute URLs`);
      return;
    }
    // Outside dev mode, plain http redirects are only allowed to loopback (native apps, RFC 8252).
    if (production && (redirectUris as string[]).some((uri) => !isAllowedRedirect(uri))) {
      problems.push(`client ${clientId} has an http redirect_uri that is not loopback`);
      return;
    }

    const rawApplicationType = c['applicationType'];
    if (rawApplicationType !== undefined && rawApplicationType !== 'web' && rawApplicationType !== 'native') {
      problems.push(`client ${clientId} applicationType must be web or native`);
      return;
    }
    // An explicit `web` client may not keep native-style redirects; oidc-provider would reject
    // them anyway, but a startup error names the client and the fix.
    if (rawApplicationType === 'web' && (redirectUris as string[]).some(isNativeRedirect)) {
      problems.push(
        `client ${clientId}: applicationType is web but a redirect_uri is an app scheme or http loopback; set applicationType to native`,
      );
      return;
    }
    const applicationType =
      (rawApplicationType as 'web' | 'native' | undefined) ?? deriveApplicationType(redirectUris as string[]);
    for (const uri of redirectUris as string[]) {
      const problem = validateRedirectForType(uri, applicationType);
      if (problem) {
        problems.push(`client ${clientId}: ${problem}`);
        return;
      }
    }

    const rawName = c['client_name'];
    if (rawName !== undefined && (typeof rawName !== 'string' || !rawName.trim() || rawName.length > 100)) {
      problems.push(`client ${clientId} client_name must be 1-100 characters`);
      return;
    }

    const rawSecret = c['client_secret'];
    const rawSecretEnv = c['secretEnv'];
    const inlineSecret = typeof rawSecret === 'string' && rawSecret ? rawSecret : undefined;
    const secretEnv = typeof rawSecretEnv === 'string' && rawSecretEnv ? rawSecretEnv : undefined;
    const rawAuthMethod = c['token_endpoint_auth_method'];
    const authMethod = (rawAuthMethod ?? (inlineSecret || secretEnv ? 'client_secret_basic' : 'none')) as QuantIdAuthMethod;
    if (!AUTH_METHODS.has(authMethod)) {
      problems.push(`client ${clientId} has an unsupported token_endpoint_auth_method`);
      return;
    }

    let clientSecret: string | undefined;
    if (authMethod !== 'none') {
      if (inlineSecret) {
        clientSecret = inlineSecret;
      } else if (secretEnv) {
        clientSecret = nonEmpty(env[secretEnv]);
        if (!clientSecret) {
          // Fatal: skipping the client would boot a provider that silently breaks that sign-in.
          problems.push(`client ${clientId}: ${secretEnv} is not set`);
          return;
        }
      } else {
        problems.push(`client ${clientId} is confidential and needs secretEnv`);
        return;
      }
      if (clientSecret.length < MIN_SECRET_LENGTH) {
        problems.push(`client ${clientId} secret must be at least ${MIN_SECRET_LENGTH} characters`);
        return;
      }
    }

    const pkceExempt = c['pkceExempt'] === true;
    if (pkceExempt && authMethod === 'none') {
      problems.push(`client ${clientId}: public clients cannot be exempt from PKCE`);
      return;
    }

    const grantTypes = c['grant_types'] ?? ['authorization_code', 'refresh_token'];
    if (!Array.isArray(grantTypes) || !grantTypes.every((g) => typeof g === 'string' && GRANT_TYPES.has(g))) {
      problems.push(`client ${clientId} has unsupported grant_types`);
      return;
    }

    const resources = c['resources'] ?? [];
    if (!Array.isArray(resources) || !resources.every((r) => typeof r === 'string' && resourceServers.has(r))) {
      problems.push(`client ${clientId} lists an unknown resource`);
      return;
    }

    const rawScope = c['scope'];
    if (rawScope !== undefined && typeof rawScope !== 'string') {
      problems.push(`client ${clientId} scope must be a string`);
      return;
    }

    const rawBackchannelUri = c['backchannel_logout_uri'];
    let backchannelLogoutUri: string | undefined;
    if (rawBackchannelUri !== undefined) {
      if (typeof rawBackchannelUri !== 'string' || !URL.canParse(rawBackchannelUri)) {
        problems.push(`client ${clientId} backchannel_logout_uri must be an absolute URL`);
        return;
      }
      let url: URL;
      try {
        url = new URL(rawBackchannelUri);
      } catch {
        problems.push(`client ${clientId} backchannel_logout_uri must be an absolute URL`);
        return;
      }
      if (url.username || url.password) {
        problems.push(`client ${clientId} backchannel_logout_uri must not contain credentials`);
        return;
      }
      if (url.hash) {
        problems.push(`client ${clientId} backchannel_logout_uri must not contain a fragment`);
        return;
      }
      if (url.protocol === 'https:') {
        backchannelLogoutUri = url.href;
      } else if (url.protocol === 'http:') {
        if (!LOOPBACK_HOSTS.has(url.hostname)) {
          problems.push(`client ${clientId} backchannel_logout_uri must use https`);
          return;
        }
        if (production) {
          problems.push(`client ${clientId} backchannel_logout_uri must use https in production`);
          return;
        }
        backchannelLogoutUri = url.href;
      } else {
        problems.push(`client ${clientId} backchannel_logout_uri must use https`);
        return;
      }
    }
    const rawBackchannelSession = c['backchannel_logout_session_required'];
    if (rawBackchannelSession !== undefined && typeof rawBackchannelSession !== 'boolean') {
      problems.push(`client ${clientId} backchannel_logout_session_required must be a boolean`);
      return;
    }
    const backchannelLogoutSessionRequired =
      rawBackchannelSession === true ? true : rawBackchannelSession === false ? false : undefined;

    clients.push({
      clientId,
      clientName: typeof rawName === 'string' ? rawName.trim() : clientId,
      ...(clientSecret ? { clientSecret } : {}),
      redirectUris: redirectUris as string[],
      authMethod,
      grantTypes: grantTypes as string[],
      applicationType,
      pkceExempt,
      resources: resources as string[],
      scopes: typeof rawScope === 'string' ? rawScope.split(/\s+/).filter(Boolean) : null,
      ...(backchannelLogoutUri ? { backchannelLogoutUri } : {}),
      ...(backchannelLogoutSessionRequired !== undefined ? { backchannelLogoutSessionRequired } : {}),
    });
  });
  return clients;
}
