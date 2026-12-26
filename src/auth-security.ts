/**
 * Account security routes and hooks: session registry (list / revoke / sign out everywhere),
 * sign-in throttling, password reset by emailed code, and passkeys (WebAuthn).
 *
 * server.ts keeps only one-line hooks into this module. Token revocation has two layers:
 *  - per session: a row in `as_sessions` keyed by the token's `jti`, revoked individually;
 *  - per account: `sessions_valid_after`, which kills unregistered legacy tokens whose `iat`
 *    is at or before the cutoff; live registered rows remain authoritative.
 */
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AuthSecurityStore, AuthSecurityStoreError, type PasskeyRecord, type SessionRecord } from './auth-security-store.js';
import { RouteError } from './route-context.js';
import {
  SUPPORTED_ALGORITHMS,
  WebAuthnError,
  generateChallenge,
  isAllowedOrigin,
  resolveRpId,
  toBase64url,
  verifyAuthentication,
  verifyRegistration,
} from './webauthn.js';

const SESSION_LIFETIME_SECONDS = 7 * 86400;
const RESET_CODE_TTL_SECONDS = 15 * 60;
const RESET_CODE_MAX_ATTEMPTS = 5;
const CHALLENGE_TTL_SECONDS = 5 * 60;
const MAX_PASSKEYS = 20;
const MAX_BODY_BYTES = 64 * 1024;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 1024;

/** [limit, windowSeconds] */
const LIMITS = {
  loginIdentifier: [10, 15 * 60],
  loginClient: [50, 15 * 60],
  quantIdSessionClient: [50, 15 * 60],
  /** Reset emails per account from one client. */
  forgotIdentifierClient: [3, 60 * 60],
  /** Reset emails per account from all clients: caps mail flooding without letting one client lock the owner out. */
  forgotIdentifier: [10, 60 * 60],
  forgotClient: [20, 10 * 60],
  resetClient: [30, 10 * 60],
  passkeyLoginClient: [60, 10 * 60],
  passkeyVerifyClient: [60, 10 * 60],
} as const satisfies Record<string, readonly [number, number]>;

/** Well-known passkey provider AAGUIDs, used only to suggest a default passkey name. */
const PROVIDER_NAMES: Record<string, string> = {
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': 'iCloud Keychain',
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': 'Google Password Manager',
  '08987058-cadc-4b81-b6e1-30de50dcbe96': 'Windows Hello',
  '9ddd1817-af5a-4672-a2b9-3e3dd95000a9': 'Windows Hello',
  '6028b017-b1d4-4c02-b4b3-afcdafc96bb2': 'Windows Hello',
  'adce0002-35bc-c60a-648b-0b25f1f05503': 'Chrome on Mac',
  'bada5566-a7aa-401f-bd96-45619a55120d': '1Password',
  'd548826e-79b4-db40-a3d8-11116f7e8349': 'Bitwarden',
};

export interface AuthSecurityUser {
  id: string;
  email: string;
  handle: string;
  displayName?: string;
}

export interface AuthSecurityDeps {
  store: AuthSecurityStore;
  /** HMAC key for reset codes and counter keys (the session signing secret). */
  secret: string;
  getUserById(id: string): AuthSecurityUser | null;
  getUserByEmail(email: string): AuthSecurityUser | null;
  getUserByHandle(handle: string): AuthSecurityUser | null;
  /** Hashes and stores a new password for the user. */
  setPassword(userId: string, newPassword: string): void | Promise<void>;
  /**
   * Readies the sign-ins kept outside this store (Quant ID). Rejects when they cannot be reached,
   * so nothing is reported as revoked while they survive. The returned function revokes them.
   */
  prepareExternalRevocation?(): Promise<(userId: string) => void>;
  /** Runs before a passkey or password-reset sign-in is answered, so cookies can be added. */
  onSignedIn?(userId: string, method: 'passkey' | 'password_reset', req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** Issues a session token and the login response body (`{token, user, accounts}`). */
  issueLogin(user: AuthSecurityUser): { token: string; body: Record<string, unknown> };
  sendMail(message: { from: string; to: string[]; subject: string; text: string }): Promise<unknown>;
  mailFrom: string;
  /** Rate-limit key for the caller (client IP as seen by the proxy). */
  clientKey(req: IncomingMessage): string;
  readBody(req: IncomingMessage, maxBytes: number): Promise<unknown>;
  sendJson(res: ServerResponse, status: number, payload: unknown, headers?: Record<string, string>): void;
  /** Sends 204 with the server's standard security headers. */
  sendNoContent(res: ServerResponse): void;
  webauthn: {
    origins: readonly string[];
    rpId?: string;
    /** Allow any http://localhost:<port> origin (never in production). */
    allowLocalhost: boolean;
  };
  /** Unix seconds; tests override it. */
  now?: () => number;
}

export interface AuthSecurityRequest {
  method: string;
  pathname: string;
  req: IncomingMessage;
  res: ServerResponse;
  ownerId: string | undefined;
  /** True when the caller authenticated with an API key. */
  apiKey: boolean;
  sessionToken: string | undefined;
}

export interface PasskeyLoginOptionsData {
  challengeId: string;
  publicKey: {
    challenge: string;
    rpId: string;
    timeout: number;
    userVerification: 'required';
    allowCredentials: [];
  };
}

export type PasskeyLoginOptionsResult =
  | { ok: true; data: PasskeyLoginOptionsData; retryAfterSeconds?: undefined }
  | { ok: false; status: number; code: string; message: string; retryAfterSeconds?: number };

export type PasskeyVerifyLoginResult =
  | { ok: true; user: AuthSecurityUser }
  | { ok: false; status: number; code: string; message: string; retryAfterSeconds?: number };

export interface AuthSecurity {
  /** Records a newly issued session token (login, signup, reset, passkey). */
  recordSession(token: string, req: IncomingMessage): void;
  /** Marks the session revoked (logout). */
  onLogout(token: string): void;
  /** Sends 429 and returns false when the identifier or client is locked out. */
  guardLogin(identifier: string, req: IncomingMessage, res: ServerResponse): boolean;
  recordLoginFailure(identifier: string, req: IncomingMessage): void;
  recordLoginSuccess(identifier: string): void;
  /** Sends 429 and returns false when the client IP has too many failed QuantID session exchanges. */
  guardQuantIdSession(req: IncomingMessage, res: ServerResponse): boolean;
  recordQuantIdSessionFailure(req: IncomingMessage): void;
  /** Creates a WebAuthn passkey assertion challenge for a federated OIDC sign-in (QuantID). */
  createPasskeyLoginOptions(req: IncomingMessage, allowedIssuerOrigin?: string): PasskeyLoginOptionsResult;
  /** Verifies a WebAuthn passkey assertion for QuantID without issuing a QuantMail session token. */
  verifyPasskeyLogin(
    req: IncomingMessage,
    challengeId: string,
    credential: unknown,
    allowedIssuerOrigin?: string,
  ): PasskeyVerifyLoginResult;
  /** Handles the security routes; returns false for any other path. */
  handle(request: AuthSecurityRequest): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Token claims and revocation
// ---------------------------------------------------------------------------

interface TokenClaims {
  jti?: string;
  ownerId?: string;
  iat?: number;
  exp?: number;
}

/** Reads claims from an already verified token (JWT or legacy payload.sig). */
export function readTokenClaims(token: string): TokenClaims {
  const parts = token.split('.');
  const payload = parts.length === 3 ? parts[1] : parts.length === 2 ? parts[0] : undefined;
  if (!payload) return {};
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
    const owner = [parsed['ownerId'], parsed['sub'], parsed['userId']].find((v): v is string => typeof v === 'string' && v.length > 0);
    const claims: TokenClaims = {};
    if (typeof parsed['jti'] === 'string' && parsed['jti'].length > 0 && parsed['jti'].length <= 128) claims.jti = parsed['jti'];
    if (owner) claims.ownerId = owner;
    if (typeof parsed['iat'] === 'number' && Number.isFinite(parsed['iat'])) claims.iat = parsed['iat'];
    if (typeof parsed['exp'] === 'number' && Number.isFinite(parsed['exp'])) claims.exp = parsed['exp'];
    return claims;
  } catch {
    return {};
  }
}

const unixNow = (): number => Math.floor(Date.now() / 1000);

/**
 * True when a verified token was revoked through the session registry. A live token that has
 * no row yet (issued before the registry existed) gets one, so it can be listed and revoked.
 */
export function isSessionRevokedInStore(store: AuthSecurityStore, token: string, now: number = unixNow()): boolean {
  const claims = readTokenClaims(token);
  if (!claims.ownerId) return false;
  const validAfter = store.getSessionsValidAfter(claims.ownerId);
  if (claims.jti) {
    const row = store.getSession(claims.jti);
    if (row) {
      if (row.revokedAt !== null || row.ownerId !== claims.ownerId) return true;
      store.touchSession(row.id, now);
      return false;
    }
  }
  // Only unregistered legacy tokens fall back to the account cutoff. A newly registered session
  // issued in the cutoff's own second is governed by its live row, not rejected by its equal iat.
  if (validAfter > 0 && (claims.iat === undefined || claims.iat <= validAfter)) return true;
  if (!claims.jti) return false;
  store.recordSession({
    id: claims.jti,
    ownerId: claims.ownerId,
    createdAt: claims.iat ?? now,
    expiresAt: claims.exp ?? now + SESSION_LIFETIME_SECONDS,
    userAgent: null,
    clientLabel: null,
  });
  return false;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function headerText(value: string | string[] | undefined, maxLength: number): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return null;
  // eslint-disable-next-line no-control-regex
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength);
  return clean || null;
}

/** "Chrome on Windows" style label from a browser user agent; null for non-browser clients. */
export function describeUserAgent(ua: string | null): string | null {
  if (!ua) return null;
  const browser = /Edg(e|A|iOS)?\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Firefox\/|FxiOS\//.test(ua)
        ? 'Firefox'
        : /Chrome\/|CriOS\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua) && /Version\//.test(ua)
            ? 'Safari'
            : null;
  if (!browser) return null;
  const os = /iPhone|iPad|iPod/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /CrOS/.test(ua)
            ? 'ChromeOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : null;
  return os ? `${browser} on ${os}` : browser;
}

const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();

function passkeyDto(p: PasskeyRecord) {
  return {
    id: p.id,
    name: p.name,
    createdAt: iso(p.createdAt),
    lastUsedAt: p.lastUsedAt === null ? null : iso(p.lastUsedAt),
    transports: p.transports,
    backedUp: p.backedUp,
    deviceType: p.deviceType,
  };
}

function cleanName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const name = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return name.length >= 1 && name.length <= 64 ? name : undefined;
}

function decodePathId(segment: string): string {
  try {
    const id = decodeURIComponent(segment);
    if (!id || id.length > 512) throw new Error('bad id');
    return id;
  } catch {
    throw new RouteError('INVALID_PATH', 400, 'Malformed URL path segment');
  }
}

const SESSION_ROUTE = /^\/v1\/auth\/sessions\/([^/]+)$/;
const PASSKEY_ROUTE = /^\/v1\/auth\/passkeys\/([^/]+)$/;

export function isAuthSecurityPath(pathname: string): boolean {
  return (
    pathname === '/v1/auth/password/forgot' ||
    pathname === '/v1/auth/password/reset' ||
    pathname === '/v1/auth/sign-out-everywhere' ||
    pathname === '/v1/auth/sessions' ||
    pathname.startsWith('/v1/auth/sessions/') ||
    pathname === '/v1/auth/passkeys' ||
    pathname.startsWith('/v1/auth/passkeys/')
  );
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createAuthSecurity(deps: AuthSecurityDeps): AuthSecurity {
  const { store } = deps;
  const now = deps.now ?? unixNow;
  let lastPrune = 0;

  const digest = (value: string): string => createHmac('sha256', deps.secret).update(value).digest('base64url');
  /** One counter per account however it is typed: "Alice", "@alice" and "alice@quantmail.in" match. */
  const identifierKey = (identifier: string): string =>
    digest(`id:${identifier.trim().toLowerCase().replace(/^@/, '').replace(/@quantmail\.in$/, '').slice(0, 320)}`).slice(0, 32);
  /** Keyed with the session secret so a leaked counter row cannot be reversed to an IP by brute-forcing the IPv4 space. */
  const clientKey = (req: IncomingMessage): string => digest(`ip:${deps.clientKey(req)}`).slice(0, 32);
  const resetHash = (requestId: string, ownerId: string, code: string): string => digest(`reset:${requestId}:${ownerId}:${code}`);

  const sendError = (res: ServerResponse, status: number, code: string, message: string): void =>
    deps.sendJson(res, status, { error: { code, message } });

  const sendLimited = (res: ServerResponse, code: string, retryAfterSeconds: number): void => {
    const retry = Math.max(1, Math.ceil(retryAfterSeconds));
    deps.sendJson(
      res,
      429,
      { error: { code, message: 'Too many attempts. Try again later.', retryAfterSeconds: retry } },
      { 'Retry-After': String(retry) },
    );
  };

  /** Returns seconds until the window resets when the key is at or over its limit. */
  const blockedFor = (key: string, limit: number): number | null => {
    const t = now();
    const { count, resetAt } = store.peekCounter(key, t);
    return count >= limit ? resetAt - t : null;
  };

  /** Counts one hit; returns the retry time when this hit went over the limit. */
  const hit = (key: string, [limit, windowSeconds]: readonly [number, number]): number | null => {
    const t = now();
    const count = store.hitCounter(key, windowSeconds, t);
    return count > limit ? store.peekCounter(key, t).resetAt - t : null;
  };

  const findUser = (identifier: string): AuthSecurityUser | null => {
    const id = identifier.trim();
    if (!id) return null;
    if (id.includes('@') && !id.startsWith('@')) {
      return deps.getUserByEmail(id) ?? (id.toLowerCase().endsWith('@quantmail.in') ? deps.getUserByHandle(id.slice(0, -'@quantmail.in'.length)) : null);
    }
    return deps.getUserByHandle(id) ?? deps.getUserByEmail(id);
  };

  const recordSession = (token: string, req: IncomingMessage): void => {
    const claims = readTokenClaims(token);
    if (!claims.jti || !claims.ownerId) return;
    const t = now();
    store.recordSession({
      id: claims.jti,
      ownerId: claims.ownerId,
      createdAt: claims.iat ?? t,
      expiresAt: claims.exp ?? t + SESSION_LIFETIME_SECONDS,
      userAgent: headerText(req.headers['user-agent'], 256),
      clientLabel: headerText(req.headers['x-quantmail-client'], 64),
    });
  };

  const readObject = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const body = await deps.readBody(req, MAX_BODY_BYTES);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new RouteError('INVALID_BODY', 400, 'Request body must be a JSON object');
    }
    return body as Record<string, unknown>;
  };

  /** Origin + RP ID for a WebAuthn ceremony, or an error response already sent. */
  const ceremonyOrigin = (req: IncomingMessage, res: ServerResponse): { origin: string; rpId: string } | null => {
    if (deps.webauthn.origins.length === 0 && !deps.webauthn.allowLocalhost) {
      sendError(res, 503, 'PASSKEYS_DISABLED', 'Passkeys are not configured on this server');
      return null;
    }
    const origin = req.headers['origin'];
    if (!isAllowedOrigin(origin, deps.webauthn.origins, deps.webauthn.allowLocalhost)) {
      sendError(res, 400, 'ORIGIN_NOT_ALLOWED', 'Passkeys are not available from this origin');
      return null;
    }
    return { origin, rpId: resolveRpId(origin, deps.webauthn.rpId) };
  };

  /** Origin + RP ID resolution for QuantID OIDC passkey ceremonies (supports id.quantmail.in -> quantmail.in). */
  const resolveQuantIdCeremony = (
    req: IncomingMessage,
    allowedIssuerOrigin?: string,
  ): { ok: true; origin: string; rpId: string } | { ok: false; status: number; code: string; message: string } => {
    const rawOrigin = req.headers['origin'];
    let origin = typeof rawOrigin === 'string' && rawOrigin !== 'null' ? rawOrigin : undefined;
    if (!origin && allowedIssuerOrigin) {
      const referer = req.headers['referer'];
      if (typeof referer === 'string' && URL.canParse(referer)) {
        origin = new URL(referer).origin;
      }
    }
    if (!origin) {
      return { ok: false, status: 400, code: 'ORIGIN_NOT_ALLOWED', message: 'Passkeys are not available from this origin' };
    }
    const isDevLoopback =
      deps.webauthn.allowLocalhost && /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(origin);
    const inConfiguredOrigins = deps.webauthn.origins.includes(origin);
    const matchesHttpsIssuer =
      Boolean(allowedIssuerOrigin) && origin === allowedIssuerOrigin && origin.startsWith('https://');
    if (!inConfiguredOrigins && !isDevLoopback && !matchesHttpsIssuer) {
      return { ok: false, status: 400, code: 'ORIGIN_NOT_ALLOWED', message: 'Passkeys are not available from this origin' };
    }
    let effectiveRpId = deps.webauthn.rpId;
    if (!effectiveRpId && !isDevLoopback) {
      const originHost = new URL(origin).hostname.toLowerCase();
      for (const configuredOrigin of deps.webauthn.origins) {
        try {
          const host = new URL(configuredOrigin).hostname.toLowerCase();
          if (originHost === host || originHost.endsWith(`.${host}`)) {
            effectiveRpId = host;
            break;
          }
        } catch {
          // Ignore malformed entries
        }
      }
    }
    return { ok: true, origin, rpId: resolveRpId(origin, effectiveRpId) };
  };

  const sessionDto = (s: SessionRecord, currentId: string | undefined) => ({
    id: s.id,
    createdAt: iso(s.createdAt),
    lastSeenAt: iso(s.lastSeenAt),
    expiresAt: iso(s.expiresAt),
    deviceLabel: describeUserAgent(s.userAgent) ?? s.clientLabel ?? 'Unknown device',
    userAgent: s.userAgent,
    current: s.id === currentId,
  });

  // -------------------------------------------------------------------------
  // Password reset
  // -------------------------------------------------------------------------

  const handleForgot = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = await readObject(req);
    const identifier = typeof body['identifier'] === 'string' ? body['identifier'].trim() : '';
    if (!identifier || identifier.length > 320) {
      sendError(res, 400, 'INVALID_REQUEST', 'Enter your email or handle');
      return;
    }
    const client = clientKey(req);
    const account = identifierKey(identifier);
    // Checked in order and stop at the first block, so a client already over its own limits
    // never adds to the account-wide counter that the owner shares.
    const retry =
      hit(`forgot:c:${client}`, LIMITS.forgotClient) ??
      hit(`forgot:ic:${account}:${client}`, LIMITS.forgotIdentifierClient) ??
      hit(`forgot:i:${account}`, LIMITS.forgotIdentifier);
    if (retry !== null) {
      sendLimited(res, 'RATE_LIMITED', retry);
      return;
    }
    // The request id is returned for unknown accounts too, so the response never reveals whether
    // the account exists. Only a request id that belongs to a stored row can ever verify.
    const resetId = randomBytes(18).toString('base64url');
    const user = findUser(identifier);
    if (user) {
      const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
      store.putResetRequest({
        id: resetId,
        ownerId: user.id,
        codeHash: resetHash(resetId, user.id, code),
        expiresAt: now() + RESET_CODE_TTL_SECONDS,
      });
      const message = {
        from: deps.mailFrom,
        to: [user.email],
        subject: 'Your QuantMail password reset code',
        text:
          `Your QuantMail password reset code is ${code}. It expires in 15 minutes.\n\n` +
          "If you didn't ask to reset your password, you can ignore this email. Your password won't change.",
      };
      // Never log the code or wait on delivery: the response must not reveal whether the account exists.
      void Promise.resolve()
        .then(() => deps.sendMail(message))
        .catch((err: unknown) =>
          console.error('[quant-mail-auth] Password reset email failed:', err instanceof Error ? err.message : String(err)),
        );
    } else {
      // Unknown accounts perform the same HMAC work without creating a usable reset request.
      resetHash(resetId, 'unknown', '000000');
    }
    deps.sendJson(res, 200, { ok: true, expiresInMinutes: RESET_CODE_TTL_SECONDS / 60, resetId });
  };

  const handleReset = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const clientRetry = hit(`reset:c:${clientKey(req)}`, LIMITS.resetClient);
    if (clientRetry !== null) {
      sendLimited(res, 'RATE_LIMITED', clientRetry);
      return;
    }
    const body = await readObject(req);
    const identifier = typeof body['identifier'] === 'string' ? body['identifier'].trim() : '';
    const resetId = typeof body['resetId'] === 'string' ? body['resetId'].trim() : '';
    const code = typeof body['code'] === 'string' ? body['code'].trim() : '';
    const newPassword = typeof body['newPassword'] === 'string' ? body['newPassword'] : '';
    if (!identifier || !newPassword) {
      sendError(res, 400, 'INVALID_REQUEST', 'identifier, resetId, code and newPassword are required');
      return;
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      sendError(res, 400, 'WEAK_PASSWORD', `Use at least ${MIN_PASSWORD_LENGTH} characters`);
      return;
    }
    if (newPassword.length > MAX_PASSWORD_LENGTH) {
      sendError(res, 400, 'INVALID_REQUEST', 'newPassword is too long');
      return;
    }
    const invalidCode = (): void => sendError(res, 400, 'INVALID_CODE', 'That code is wrong or has expired');
    if (!/^\d{6}$/.test(code) || !/^[A-Za-z0-9_-]{16,64}$/.test(resetId)) {
      invalidCode();
      return;
    }
    const record = store.getResetRequest(resetId);
    const user = record ? findUser(identifier) : null;
    if (!record || !user || user.id !== record.ownerId) {
      // Do not skip the code HMAC when the request id or account is unknown or mismatched.
      resetHash(resetId, user?.id ?? 'unknown', code);
      invalidCode();
      return;
    }
    if (record.expiresAt <= now() || record.attempts >= RESET_CODE_MAX_ATTEMPTS) {
      store.deleteResetRequest(resetId);
      invalidCode();
      return;
    }
    const expected = Buffer.from(record.codeHash);
    const actual = Buffer.from(resetHash(resetId, user.id, code));
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      if (store.incrementResetAttempts(resetId) >= RESET_CODE_MAX_ATTEMPTS) store.deleteResetRequest(resetId);
      invalidCode();
      return;
    }

    const revokeExternal = await deps.prepareExternalRevocation?.();
    store.deleteResetRequestsForOwner(user.id);
    await deps.setPassword(user.id, newPassword);
    // Sign out every existing session, including tokens issued before the registry existed.
    const t = now();
    store.setSessionsValidAfter(user.id, t);
    store.revokeAllSessions(user.id, t);
    revokeExternal?.(user.id);
    store.clearCounter(`login:i:${identifierKey(identifier)}`);
    const { token, body: loginBody } = deps.issueLogin(user);
    recordSession(token, req);
    await deps.onSignedIn?.(user.id, 'password_reset', req, res);
    deps.sendJson(res, 200, loginBody);
  };

  // -------------------------------------------------------------------------
  // Passkeys
  // -------------------------------------------------------------------------

  const handleRegisterOptions = (req: IncomingMessage, res: ServerResponse, ownerId: string): void => {
    const ceremony = ceremonyOrigin(req, res);
    if (!ceremony) return;
    const user = deps.getUserById(ownerId);
    if (!user) {
      sendError(res, 401, 'UNAUTHORIZED', 'A valid session bearer token is required');
      return;
    }
    if (store.countPasskeys(ownerId) >= MAX_PASSKEYS) {
      sendError(res, 400, 'TOO_MANY_PASSKEYS', `You can save up to ${MAX_PASSKEYS} passkeys`);
      return;
    }
    const userHandle = store.getOrCreateUserHandle(ownerId, () => toBase64url(randomBytes(32)));
    const challenge = generateChallenge();
    const challengeId = randomUUID();
    store.putChallenge({
      id: challengeId,
      kind: 'register',
      challenge,
      ownerId,
      origin: ceremony.origin,
      rpId: ceremony.rpId,
      expiresAt: now() + CHALLENGE_TTL_SECONDS,
    });
    deps.sendJson(res, 200, {
      challengeId,
      publicKey: {
        rp: { id: ceremony.rpId, name: 'QuantMail' },
        user: { id: userHandle, name: user.email, displayName: user.displayName || user.handle },
        challenge,
        pubKeyCredParams: SUPPORTED_ALGORITHMS.map((alg) => ({ type: 'public-key', alg })),
        timeout: CHALLENGE_TTL_SECONDS * 1000,
        attestation: 'none',
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        excludeCredentials: store.listPasskeys(ownerId).map((p) => ({ type: 'public-key', id: p.id, transports: p.transports })),
      },
    });
  };

  const handleRegisterVerify = async (req: IncomingMessage, res: ServerResponse, ownerId: string): Promise<void> => {
    const ceremony = ceremonyOrigin(req, res);
    if (!ceremony) return;
    const body = await readObject(req);
    const failed = (): void => sendError(res, 400, 'PASSKEY_VERIFICATION_FAILED', "We couldn't verify that passkey. Try again.");
    const challengeId = typeof body['challengeId'] === 'string' ? body['challengeId'] : '';
    const challenge = challengeId ? store.takeChallenge(challengeId, now()) : undefined;
    if (!challenge || challenge.kind !== 'register' || challenge.ownerId !== ownerId || challenge.origin !== ceremony.origin) {
      failed();
      return;
    }
    let verified;
    try {
      verified = verifyRegistration({
        credential: body['credential'],
        expectedChallenge: challenge.challenge,
        expectedOrigins: [challenge.origin],
        expectedRpId: challenge.rpId,
      });
    } catch (err) {
      if (err instanceof WebAuthnError) {
        failed();
        return;
      }
      throw err;
    }
    const existing = store.getPasskey(verified.credentialId);
    if (existing) {
      // Only the owner learns that the credential is already saved; for anyone else it is a plain
      // verification failure, so credential IDs cannot be probed across accounts.
      if (existing.ownerId === ownerId) sendError(res, 409, 'PASSKEY_EXISTS', 'This passkey is already saved');
      else failed();
      return;
    }
    if (store.countPasskeys(ownerId) >= MAX_PASSKEYS) {
      sendError(res, 400, 'TOO_MANY_PASSKEYS', `You can save up to ${MAX_PASSKEYS} passkeys`);
      return;
    }
    const name =
      cleanName(body['name']) ??
      PROVIDER_NAMES[verified.aaguid] ??
      describeUserAgent(headerText(req.headers['user-agent'], 256)) ??
      'Passkey';
    const record: PasskeyRecord = {
      id: verified.credentialId,
      ownerId,
      name,
      publicKey: verified.publicKey,
      alg: verified.alg,
      signCount: verified.signCount,
      transports: verified.transports,
      backedUp: verified.backedUp,
      deviceType: verified.deviceType,
      createdAt: now(),
      lastUsedAt: null,
    };
    try {
      store.addPasskey(record);
    } catch (err) {
      if (err instanceof AuthSecurityStoreError && err.code === 'PASSKEY_EXISTS') {
        failed();
        return;
      }
      throw err;
    }
    deps.sendJson(res, 200, { passkey: passkeyDto(record) });
  };

  const issuePasskeyLoginChallenge = (
    req: IncomingMessage,
    ceremony: { origin: string; rpId: string },
  ): PasskeyLoginOptionsResult => {
    const retry = hit(`pk:c:${clientKey(req)}`, LIMITS.passkeyLoginClient);
    if (retry !== null) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMITED',
        message: 'Too many attempts. Try again later.',
        retryAfterSeconds: retry,
      };
    }
    const challenge = generateChallenge();
    const challengeId = randomUUID();
    store.putChallenge({
      id: challengeId,
      kind: 'login',
      challenge,
      ownerId: null,
      origin: ceremony.origin,
      rpId: ceremony.rpId,
      expiresAt: now() + CHALLENGE_TTL_SECONDS,
    });
    return {
      ok: true,
      data: {
        challengeId,
        publicKey: {
          challenge,
          rpId: ceremony.rpId,
          timeout: CHALLENGE_TTL_SECONDS * 1000,
          userVerification: 'required',
          allowCredentials: [],
        },
      },
    };
  };

  const authenticatePasskeyAssertion = (
    req: IncomingMessage,
    ceremony: { origin: string; rpId: string },
    challengeId: string,
    credential: unknown,
    rateLimitedAlready = false,
  ): PasskeyVerifyLoginResult => {
    // Counted before verification so signature checks are bounded per client.
    if (!rateLimitedAlready) {
      const retry = hit(`pk:v:${clientKey(req)}`, LIMITS.passkeyVerifyClient);
      if (retry !== null) {
        return {
          ok: false,
          status: 429,
          code: 'RATE_LIMITED',
          message: 'Too many attempts. Try again later.',
          retryAfterSeconds: retry,
        };
      }
    }
    const failed: PasskeyVerifyLoginResult = {
      ok: false,
      status: 401,
      code: 'PASSKEY_VERIFICATION_FAILED',
      message: "We couldn't sign you in with that passkey",
    };
    const challenge = challengeId ? store.takeChallenge(challengeId, now()) : undefined;
    if (!challenge || challenge.kind !== 'login' || challenge.origin !== ceremony.origin) {
      return failed;
    }
    const credentialId =
      credential && typeof credential === 'object' && typeof (credential as Record<string, unknown>)['id'] === 'string'
        ? ((credential as Record<string, unknown>)['id'] as string)
        : '';
    const passkey = credentialId && credentialId.length <= 1366 ? store.getPasskey(credentialId) : undefined;
    const user = passkey ? deps.getUserById(passkey.ownerId) : null;
    if (!passkey || !user) {
      return failed;
    }
    let verified;
    try {
      verified = verifyAuthentication({
        credential,
        storedCredential: { id: passkey.id, publicKey: passkey.publicKey, alg: passkey.alg, signCount: passkey.signCount },
        expectedUserHandle: store.getOrCreateUserHandle(passkey.ownerId, () => toBase64url(randomBytes(32))),
        expectedChallenge: challenge.challenge,
        expectedOrigins: [challenge.origin],
        expectedRpId: challenge.rpId,
      });
    } catch (err) {
      if (err instanceof WebAuthnError) {
        return failed;
      }
      throw err;
    }
    store.recordPasskeyUse(passkey.id, verified.newSignCount, verified.backedUp, now());
    return { ok: true, user };
  };

  const handleLoginOptions = (req: IncomingMessage, res: ServerResponse): void => {
    const ceremony = ceremonyOrigin(req, res);
    if (!ceremony) return;
    const issued = issuePasskeyLoginChallenge(req, ceremony);
    if (!issued.ok) {
      if (issued.status === 429 && issued.retryAfterSeconds !== undefined) {
        sendLimited(res, issued.code, issued.retryAfterSeconds);
      } else {
        sendError(res, issued.status, issued.code, issued.message);
      }
      return;
    }
    deps.sendJson(res, 200, issued.data);
  };

  const handleLoginVerify = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const ceremony = ceremonyOrigin(req, res);
    if (!ceremony) return;
    // Counted before the body is read, so signature checks and 64 KiB reads are bounded per client.
    const retry = hit(`pk:v:${clientKey(req)}`, LIMITS.passkeyVerifyClient);
    if (retry !== null) {
      sendLimited(res, 'RATE_LIMITED', retry);
      return;
    }
    const body = await readObject(req);
    const challengeId = typeof body['challengeId'] === 'string' ? body['challengeId'] : '';
    const result = authenticatePasskeyAssertion(req, ceremony, challengeId, body['credential'], true);
    if (!result.ok) {
      sendError(res, result.status, result.code, result.message);
      return;
    }
    const { token, body: loginBody } = deps.issueLogin(result.user);
    recordSession(token, req);
    await deps.onSignedIn?.(result.user.id, 'passkey', req, res);
    deps.sendJson(res, 200, loginBody);
  };

  // -------------------------------------------------------------------------
  // Router
  // -------------------------------------------------------------------------

  const handle = async ({ method, pathname, req, res, ownerId, apiKey, sessionToken }: AuthSecurityRequest): Promise<boolean> => {
    if (!isAuthSecurityPath(pathname)) return false;
    const t = now();
    if (t - lastPrune >= 600) {
      lastPrune = t;
      store.pruneExpired(t);
    }

    // Public routes
    if (method === 'POST' && pathname === '/v1/auth/password/forgot') {
      await handleForgot(req, res);
      return true;
    }
    if (method === 'POST' && pathname === '/v1/auth/password/reset') {
      await handleReset(req, res);
      return true;
    }
    if (method === 'POST' && pathname === '/v1/auth/passkeys/login/options') {
      handleLoginOptions(req, res);
      return true;
    }
    if (method === 'POST' && pathname === '/v1/auth/passkeys/login/verify') {
      await handleLoginVerify(req, res);
      return true;
    }

    // Everything else needs a user session; API keys cannot manage sessions or passkeys.
    const owner = !apiKey && sessionToken ? ownerId : undefined;
    const current = sessionToken ? readTokenClaims(sessionToken) : {};
    const requireSession = (): string | undefined => {
      if (!owner) sendError(res, 401, 'UNAUTHORIZED', 'A valid session bearer token is required');
      return owner;
    };

    if (method === 'GET' && pathname === '/v1/auth/sessions') {
      const id = requireSession();
      if (!id) return true;
      const sessions = store.listActiveSessions(id, t).map((s) => sessionDto(s, current.jti));
      sessions.sort((a, b) => Number(b.current) - Number(a.current));
      deps.sendJson(res, 200, { sessions });
      return true;
    }
    if (method === 'POST' && pathname === '/v1/auth/sessions/revoke-others') {
      const id = requireSession();
      if (!id) return true;
      // Tokens older than this one are cut off even if they never reached the registry.
      const revokeExternal = await deps.prepareExternalRevocation?.();
      if (current.iat !== undefined) store.setSessionsValidAfter(id, current.iat);
      const revoked = store.revokeOtherSessions(id, current.jti ?? '', t);
      revokeExternal?.(id);
      deps.sendJson(res, 200, { revoked });
      return true;
    }
    if (method === 'POST' && pathname === '/v1/auth/sign-out-everywhere') {
      const id = requireSession();
      if (!id) return true;
      const revokeExternal = await deps.prepareExternalRevocation?.();
      store.setSessionsValidAfter(id, t);
      store.revokeAllSessions(id, t);
      revokeExternal?.(id);
      deps.sendJson(res, 200, { ok: true });
      return true;
    }
    const sessionMatch = SESSION_ROUTE.exec(pathname);
    if (method === 'DELETE' && sessionMatch) {
      const id = requireSession();
      if (!id) return true;
      if (!store.revokeSession(id, decodePathId(sessionMatch[1]!), t)) {
        sendError(res, 404, 'NOT_FOUND', 'Session not found');
        return true;
      }
      deps.sendNoContent(res);
      return true;
    }

    if (method === 'POST' && pathname === '/v1/auth/passkeys/register/options') {
      const id = requireSession();
      if (id) handleRegisterOptions(req, res, id);
      return true;
    }
    if (method === 'POST' && pathname === '/v1/auth/passkeys/register/verify') {
      const id = requireSession();
      if (id) await handleRegisterVerify(req, res, id);
      return true;
    }
    if (method === 'GET' && pathname === '/v1/auth/passkeys') {
      const id = requireSession();
      if (id) deps.sendJson(res, 200, { passkeys: store.listPasskeys(id).map(passkeyDto) });
      return true;
    }
    const passkeyMatch = PASSKEY_ROUTE.exec(pathname);
    if (passkeyMatch && (method === 'PATCH' || method === 'DELETE')) {
      const id = requireSession();
      if (!id) return true;
      const passkeyId = decodePathId(passkeyMatch[1]!);
      if (method === 'DELETE') {
        if (!store.deletePasskey(id, passkeyId)) {
          sendError(res, 404, 'NOT_FOUND', 'Passkey not found');
          return true;
        }
        deps.sendNoContent(res);
        return true;
      }
      const body = await readObject(req);
      const name = cleanName(body['name']);
      if (!name) {
        sendError(res, 400, 'INVALID_NAME', 'Use 1–64 characters for the name');
        return true;
      }
      const renamed = store.renamePasskey(id, passkeyId, name);
      if (!renamed) {
        sendError(res, 404, 'NOT_FOUND', 'Passkey not found');
        return true;
      }
      deps.sendJson(res, 200, { passkey: passkeyDto(renamed) });
      return true;
    }

    sendError(res, 404, 'NOT_FOUND', `Route ${method} ${pathname} not found`);
    return true;
  };

  return {
    recordSession,
    onLogout(token) {
      const claims = readTokenClaims(token);
      if (claims.jti && claims.ownerId) store.revokeSession(claims.ownerId, claims.jti, now());
    },
    guardLogin(identifier, req, res) {
      const retry = Math.max(
        blockedFor(`login:i:${identifierKey(identifier)}`, LIMITS.loginIdentifier[0]) ?? -1,
        blockedFor(`login:c:${clientKey(req)}`, LIMITS.loginClient[0]) ?? -1,
      );
      if (retry < 0) return true;
      sendLimited(res, 'TOO_MANY_ATTEMPTS', retry);
      return false;
    },
    recordLoginFailure(identifier, req) {
      hit(`login:i:${identifierKey(identifier)}`, LIMITS.loginIdentifier);
      hit(`login:c:${clientKey(req)}`, LIMITS.loginClient);
    },
    recordLoginSuccess(identifier) {
      store.clearCounter(`login:i:${identifierKey(identifier)}`);
    },
    guardQuantIdSession(req, res) {
      const retry = blockedFor(`quantid:c:${clientKey(req)}`, LIMITS.quantIdSessionClient[0]);
      if (retry === null) return true;
      sendLimited(res, 'TOO_MANY_ATTEMPTS', retry);
      return false;
    },
    recordQuantIdSessionFailure(req) {
      hit(`quantid:c:${clientKey(req)}`, LIMITS.quantIdSessionClient);
    },
    createPasskeyLoginOptions(req, allowedIssuerOrigin) {
      const ceremony = resolveQuantIdCeremony(req, allowedIssuerOrigin);
      if (!ceremony.ok) return ceremony;
      return issuePasskeyLoginChallenge(req, ceremony);
    },
    verifyPasskeyLogin(req, challengeId, credential, allowedIssuerOrigin) {
      const ceremony = resolveQuantIdCeremony(req, allowedIssuerOrigin);
      if (!ceremony.ok) return ceremony;
      return authenticatePasskeyAssertion(req, ceremony, challengeId, credential);
    },
    handle,
  };
}
