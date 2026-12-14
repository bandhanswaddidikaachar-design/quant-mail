/**
 * Quant ID entry point, loaded lazily by server.ts on the first /oidc request so oidc-provider
 * (and Koa) are never loaded while the feature flag is off.
 */
import { createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type Provider from 'oidc-provider';

import { openQuantIdDatabase, revokeAccountEverywhere } from './adapter.js';
import type {
  QuantIdAccountPort,
  QuantIdCodeExchangeInput,
  QuantIdCodeExchangeResult,
  QuantIdHandler,
  QuantIdResolvedConfig,
} from './config.js';
import { QUANT_ID_MOUNT } from './config.js';
import { handleInteractionRequest, sendPasskeyScript, type QuantIdInteractionDeps } from './interactions.js';
import { loadOrCreateSigningKeys, type QuantIdPrivateJwk } from './keystore.js';
import { createQuantIdProviderFactory } from './provider.js';
import { createLoginThrottle } from './rate-limit.js';

const INTERACTION_PREFIX = `${QUANT_ID_MOUNT}/interaction/`;
const PASSKEY_SCRIPT_PATH = `${QUANT_ID_MOUNT}/passkey.js`;
const HOST_PATTERN = /^(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;
const MAX_DERIVED_ISSUERS = 16;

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

export function createQuantIdHandler(config: QuantIdResolvedConfig, accounts: QuantIdAccountPort): QuantIdHandler {
  const db = openQuantIdDatabase(config.dbPath);
  if (config.keySecret === null) {
    console.warn('[quant-id] QUANTID_KEY_SECRET is not set; using an ephemeral signing key that changes on restart');
  }
  const keys = loadOrCreateSigningKeys(db, config.keySecret);
  const factory = createQuantIdProviderFactory({ config, db, keys, accounts });
  const providers = new Map<string, ProviderEntry>();
  const interactionDeps: QuantIdInteractionDeps = {
    accounts,
    throttle: createLoginThrottle(config.loginLimits),
    trustProxy: config.trustProxy,
    clientName: (clientId) => factory.clients.get(clientId)?.clientName ?? clientId,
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

  return {
    async handle(req, res, rawPath) {
      if (closed) return sendText(res, 503, 'Quant ID is shutting down');
      if (rawPath === PASSKEY_SCRIPT_PATH) {
        sendPasskeyScript(req, res);
        return;
      }
      const issuer = resolveIssuer(req);
      if (!issuer) return sendText(res, 400, 'Invalid Host header');
      const entry = entryFor(issuer);

      if (rawPath.startsWith(INTERACTION_PREFIX)) {
        await handleInteractionRequest(entry.provider, interactionDeps, req, res, rawPath.slice(INTERACTION_PREFIX.length));
        return;
      }

      // Normalise absolute-form request targets (http://host/oidc/...) to origin-form.
      const parsed = new URL(req.url ?? '/', 'http://localhost');
      const url = `${parsed.pathname}${parsed.search}`;
      if (!url.startsWith(QUANT_ID_MOUNT)) return sendText(res, 404, 'Not found');
      let stripped = url.slice(QUANT_ID_MOUNT.length);
      if (!stripped.startsWith('/')) stripped = `/${stripped}`;
      // oidc-provider derives its mount path from req.originalUrl minus req.url.
      (req as IncomingMessage & { originalUrl?: string }).originalUrl = url;
      req.url = stripped;
      await entry.callback(req, res);
    },
    async exchangeAuthorizationCode(input: QuantIdCodeExchangeInput): Promise<QuantIdCodeExchangeResult> {
      if (closed) {
        return { ok: false, status: 503, code: 'QUANT_ID_UNAVAILABLE', message: 'Quant ID is shutting down' };
      }
      const issuer = resolveIssuer(input.req);
      if (!issuer) {
        return { ok: false, status: 400, code: 'INVALID_GRANT', message: 'Invalid Host header' };
      }
      const client = factory.clients.get(input.clientId);
      if (!client || client.authMethod !== 'none' || !client.redirectUris.includes(input.redirectUri)) {
        return { ok: false, status: 401, code: 'INVALID_GRANT', message: 'Invalid Quant ID client or redirect URI' };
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
        return { ok: false, status: 503, code: 'QUANT_ID_UNAVAILABLE', message: 'Quant ID token exchange failed' };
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
    revokeAccount(accountId) {
      if (closed) throw new Error('Quant ID is closed');
      return revokeAccountEverywhere(db, accountId);
    },
    async close() {
      if (closed) return;
      closed = true;
      providers.clear();
      db.close();
    },
  };
}
