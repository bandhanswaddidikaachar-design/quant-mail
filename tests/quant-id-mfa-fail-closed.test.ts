/**
 * Regression tests for fail-closed MFA status checks (thrown TOTP lookups) and
 * revocation / explicit login / max_age guards across provider.ts, interactions.ts, and index.ts.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type Provider from 'oidc-provider';
import type { InteractionDetails } from 'oidc-provider';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { openQuantIdDatabase } from '../src/quant-id/adapter.js';
import { writeAccountsCookie } from '../src/quant-id/chooser.js';
import { resolveQuantIdConfig, type QuantIdAccount, type QuantIdAccountPort } from '../src/quant-id/config.js';
import { createQuantIdHandler } from '../src/quant-id/index.js';
import { handleInteractionRequest, type QuantIdInteractionDeps } from '../src/quant-id/interactions.js';
import { loadOrCreateSigningKeys } from '../src/quant-id/keystore.js';
import { createQuantIdProviderFactory } from '../src/quant-id/provider.js';
import { createLoginThrottle, DEFAULT_LOGIN_LIMITS } from '../src/quant-id/rate-limit.js';
import type { TotpStore } from '../src/quant-id/totp.js';

const SECRET = 'test-only-fail-closed-secret-000000000001';
const PASSWORD = 'Correct-Horse-Battery-Staple-2026';
const REDIRECT = 'https://client.test/cb';
const ISSUER = 'https://id.quantmail.in/oidc';
const ACCOUNT: QuantIdAccount = {
  id: 'usr_asha',
  email: 'asha.recovery@example.com',
  handle: 'asha',
  displayName: 'Asha Rao',
};

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

function makePort(): QuantIdAccountPort {
  return {
    async authenticate(identifier, password) {
      const needle = identifier.trim().toLowerCase();
      const match =
        needle === ACCOUNT.email.toLowerCase() ||
        needle === ACCOUNT.handle.toLowerCase() ||
        needle === `${ACCOUNT.handle}@quantmail.in`;
      return match && password === PASSWORD ? ACCOUNT : null;
    },
    accountIdFor(identifier) {
      const needle = identifier.trim().toLowerCase();
      return needle === ACCOUNT.email.toLowerCase() || needle === ACCOUNT.handle.toLowerCase() ? ACCOUNT.id : null;
    },
    findAccount(id) {
      return id === ACCOUNT.id ? ACCOUNT : null;
    },
  };
}

function createMockReqRes(input: {
  method: 'GET' | 'POST';
  cookie?: string;
  body?: string;
  origin?: string;
}): {
  req: IncomingMessage;
  res: ServerResponse;
  done: Promise<{ status: number; headers: Map<string, string | string[]>; body: string }>;
} {
  const chunks = input.body !== undefined ? [Buffer.from(input.body, 'utf8')] : [];
  const req = Object.assign(Readable.from(chunks), {
    method: input.method,
    headers: {
      ...(input.cookie ? { cookie: input.cookie } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.body !== undefined
        ? {
            'content-type': 'application/x-www-form-urlencoded',
            'content-length': String(Buffer.byteLength(input.body, 'utf8')),
          }
        : {}),
    },
    socket: { remoteAddress: '127.0.0.1' },
  }) as unknown as IncomingMessage;

  const headers = new Map<string, string | string[]>();
  const bodyChunks: Buffer[] = [];
  let status = 200;
  let headersSent = false;
  let ended = false;
  let resolveDone!: (value: { status: number; headers: Map<string, string | string[]>; body: string }) => void;
  const done = new Promise<{ status: number; headers: Map<string, string | string[]>; body: string }>((resolve) => {
    resolveDone = resolve;
  });

  const res = {
    req,
    get statusCode() {
      return status;
    },
    set statusCode(code: number) {
      status = code;
    },
    get headersSent() {
      return headersSent;
    },
    get writableEnded() {
      return ended;
    },
    setHeader(name: string, value: string | string[]) {
      headers.set(name.toLowerCase(), value);
      return res;
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      headersSent = true;
      ended = true;
      resolveDone({ status, headers, body: Buffer.concat(bodyChunks).toString('utf8') });
      return res;
    },
    destroy() {
      ended = true;
      resolveDone({ status, headers, body: Buffer.concat(bodyChunks).toString('utf8') });
      return res;
    },
  } as unknown as ServerResponse;

  return { req, res, done };
}

function createFakeProvider(details: InteractionDetails) {
  const interactionFinished = vi.fn(async (_req: IncomingMessage, res: ServerResponse) => {
    res.statusCode = 303;
    res.setHeader('Location', `/oidc/auth/${details.uid}`);
    res.end();
  });
  const provider = {
    issuer: ISSUER,
    interactionDetails: vi.fn(async () => details),
    interactionFinished,
  } as unknown as Provider;
  return { provider, interactionFinished };
}

function makeDetails(overrides: Partial<InteractionDetails> = {}): InteractionDetails {
  return {
    uid: 'uid_test_1',
    returnTo: '/oidc/auth/uid_test_1',
    prompt: { name: 'login', reasons: ['account_choice'], details: {} },
    params: { client_id: 'rp', redirect_uri: REDIRECT, scope: 'openid email' },
    ...overrides,
  };
}

function freshAccountCookie(nowMs: number): string {
  const header = writeAccountsCookie(
    [
      {
        sub: ACCOUNT.id,
        email: 'asha@quantmail.in',
        name: ACCOUNT.displayName,
        handle: ACCOUNT.handle,
        active: true,
        lastUsedAt: nowMs - 10_000,
      },
    ],
    SECRET,
  );
  return header.split(';')[0] ?? '';
}

function pkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

class CookieJar {
  readonly values = new Map<string, string>();
  store(res: Response) {
    for (const raw of res.headers.getSetCookie()) {
      const [pair = '', ...attrs] = raw.split(';');
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const val = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => {
        const idx = a.indexOf('=');
        const k = (idx === -1 ? a : a.slice(0, idx)).trim().toLowerCase();
        const v = idx === -1 ? '' : a.slice(idx + 1).trim();
        return (k === 'max-age' && Number(v) <= 0) || (k === 'expires' && Date.parse(v) <= Date.now());
      });
      if (!val || expired) this.values.delete(name);
      else this.values.set(name, val);
    }
  }
  header() {
    return [...this.values].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

describe('interactions.ts fail-closed MFA, revocation, and explicit login/max_age', () => {
  const nowMs = 1_800_000_000_000;
  const throwingTotp = {
    isEnabled() {
      throw new Error('SQLITE_BUSY: database is locked');
    },
  } as unknown as TotpStore;

  function baseDeps(overrides: Partial<QuantIdInteractionDeps> = {}): QuantIdInteractionDeps {
    return {
      accounts: makePort(),
      throttle: createLoginThrottle(DEFAULT_LOGIN_LIMITS, () => nowMs),
      trustProxy: false,
      clientName: () => 'Test App',
      accountsCookieSecret: SECRET,
      now: () => nowMs,
      mailDomain: 'quantmail.in',
      ...overrides,
    };
  }

  it('refuses auto-continue shortcut on GET when TOTP lookup throws, preserving chooser without finishing login', async () => {
    const details = makeDetails();
    const { provider, interactionFinished } = createFakeProvider(details);
    const { req, res, done } = createMockReqRes({ method: 'GET', cookie: freshAccountCookie(nowMs) });

    await handleInteractionRequest(provider, baseDeps({ totp: throwingTotp }), req, res, details.uid);
    const out = await done;
    expect(interactionFinished).not.toHaveBeenCalled();
    expect(out.status).toBe(200);
    expect(out.body).toContain('data-quantid="account-chooser"');
    expect(out.body).toContain('asha@quantmail.in');
    expect(out.body).not.toContain('asha.recovery@example.com');
  });

  it('fails closed with 503 on explicit POST /choose when TOTP lookup throws', async () => {
    const details = makeDetails();
    const { provider, interactionFinished } = createFakeProvider(details);
    const { req, res, done } = createMockReqRes({
      method: 'POST',
      cookie: freshAccountCookie(nowMs),
      origin: 'https://id.quantmail.in',
      body: new URLSearchParams({ uid: details.uid, account: ACCOUNT.id }).toString(),
    });

    await handleInteractionRequest(provider, baseDeps({ totp: throwingTotp }), req, res, `${details.uid}/choose`);
    const out = await done;
    expect(interactionFinished).not.toHaveBeenCalled();
    expect(out.status).toBe(503);
    expect(out.body).toContain('Two-factor verification is temporarily unavailable');
  });

  it('fails closed with 503 on POST /login when TOTP lookup throws', async () => {
    const details = makeDetails();
    const { provider, interactionFinished } = createFakeProvider(details);
    const { req, res, done } = createMockReqRes({
      method: 'POST',
      origin: 'https://id.quantmail.in',
      body: new URLSearchParams({ identifier: ACCOUNT.handle, password: PASSWORD }).toString(),
    });

    await handleInteractionRequest(provider, baseDeps({ totp: throwingTotp }), req, res, `${details.uid}/login`);
    const out = await done;
    expect(interactionFinished).not.toHaveBeenCalled();
    expect(out.status).toBe(503);
    expect(out.body).toContain('data-quantid="login-form"');
    expect(out.body).toContain('Two-factor verification is temporarily unavailable');
  });

  it('never auto-continues a revoked single account on GET and requires password on POST /choose', async () => {
    const details = makeDetails();
    const deps = baseDeps({
      // Revoked after the remembered cookie's lastUsedAt (nowMs - 10s).
      sessionsValidAfter: () => Math.floor(nowMs / 1000),
    });

    const getFlow = createFakeProvider(details);
    const getIO = createMockReqRes({ method: 'GET', cookie: freshAccountCookie(nowMs) });
    await handleInteractionRequest(getFlow.provider, deps, getIO.req, getIO.res, details.uid);
    const getOut = await getIO.done;
    expect(getFlow.interactionFinished).not.toHaveBeenCalled();
    expect(getOut.status).toBe(200);
    expect(getOut.body).toContain('data-quantid="account-chooser"');
    expect(getOut.body).toContain('Signed out');
    expect(getOut.body).not.toContain('>Active<');

    const chooseFlow = createFakeProvider(details);
    const chooseIO = createMockReqRes({
      method: 'POST',
      cookie: freshAccountCookie(nowMs),
      origin: 'https://id.quantmail.in',
      body: new URLSearchParams({ uid: details.uid, account: ACCOUNT.id }).toString(),
    });
    await handleInteractionRequest(chooseFlow.provider, deps, chooseIO.req, chooseIO.res, `${details.uid}/choose`);
    const chooseOut = await chooseIO.done;
    expect(chooseFlow.interactionFinished).not.toHaveBeenCalled();
    expect(chooseOut.status).toBe(200);
    expect(chooseOut.body).toContain('data-quantid="login-form"');
    expect(chooseOut.body).toContain('value="asha@quantmail.in"');
  });

  it('never auto-continues explicit prompt=login, max_age params, or login_prompt/max_age reasons', async () => {
    const cases: InteractionDetails[] = [
      makeDetails({ params: { client_id: 'rp', redirect_uri: REDIRECT, scope: 'openid', prompt: 'login' } }),
      makeDetails({ params: { client_id: 'rp', redirect_uri: REDIRECT, scope: 'openid', max_age: 0 } }),
      makeDetails({ params: { client_id: 'rp', redirect_uri: REDIRECT, scope: 'openid', max_age: '60' } }),
      makeDetails({ prompt: { name: 'login', reasons: ['login_prompt'], details: {} } }),
      makeDetails({ prompt: { name: 'login', reasons: ['max_age'], details: {} } }),
    ];

    for (const details of cases) {
      const getFlow = createFakeProvider(details);
      const getIO = createMockReqRes({ method: 'GET', cookie: freshAccountCookie(nowMs) });
      await handleInteractionRequest(getFlow.provider, baseDeps(), getIO.req, getIO.res, details.uid);
      const getOut = await getIO.done;
      expect(getFlow.interactionFinished).not.toHaveBeenCalled();
      expect(getOut.status).toBe(200);
      expect(getOut.body).toContain('data-quantid="account-chooser"');

      const chooseFlow = createFakeProvider(details);
      const chooseIO = createMockReqRes({
        method: 'POST',
        cookie: freshAccountCookie(nowMs),
        origin: 'https://id.quantmail.in',
        body: new URLSearchParams({ uid: details.uid, account: ACCOUNT.id }).toString(),
      });
      await handleInteractionRequest(chooseFlow.provider, baseDeps(), chooseIO.req, chooseIO.res, `${details.uid}/choose`);
      const chooseOut = await chooseIO.done;
      expect(chooseFlow.interactionFinished).not.toHaveBeenCalled();
      expect(chooseOut.status).toBe(200);
      expect(chooseOut.body).toContain('data-quantid="login-form"');
    }
  });
});

describe('provider.ts fail-closed MFA and revocation on interactive shortcut and prompt=none', { timeout: 30_000 }, () => {
  it('fails closed when isTotpEnabled throws or session lacks MFA, and when sessionsValidAfter revokes or throws', async () => {
    const config = resolveQuantIdConfig(
      {
        dev: true,
        keySecret: SECRET,
        cookieKeys: [SECRET],
        dbPath: ':memory:',
        clients: [
          {
            client_id: 'rp',
            redirect_uris: [REDIRECT],
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code'],
          },
        ],
      },
      {},
    );
    if (!config) throw new Error('config failed');
    const db = openQuantIdDatabase(':memory:');
    cleanup.push(() => db.close());
    const keys = loadOrCreateSigningKeys(db, SECRET);
    let totpMode: 'off' | 'on' | 'throw' = 'off';
    let validAfterMode: 'ok' | 'revoked' | 'throw' = 'ok';
    let clockMs = Date.now();

    const factory = createQuantIdProviderFactory({
      config,
      db,
      keys,
      accounts: makePort(),
      now: () => clockMs,
      sessionsValidAfter: () => {
        if (validAfterMode === 'throw') throw new Error('db read error');
        return validAfterMode === 'revoked' ? Math.floor(clockMs / 1000) + 10 : 0;
      },
      isTotpEnabled: () => {
        if (totpMode === 'throw') throw new Error('totp db error');
        return totpMode === 'on';
      },
    });

    let provider!: Provider;
    let callback!: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    const server = createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://localhost');
      const stripped = parsed.pathname.startsWith('/oidc') ? parsed.pathname.slice('/oidc'.length) || '/' : parsed.pathname;
      (req as IncomingMessage & { originalUrl?: string }).originalUrl = `${parsed.pathname}${parsed.search}`;
      req.url = `${stripped}${parsed.search}`;
      void callback(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanup.push(async () => {
      (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no address');
    const base = `http://127.0.0.1:${addr.port}`;
    provider = factory.create(`${base}/oidc`);
    callback = provider.callback() as (req: IncomingMessage, res: ServerResponse) => Promise<void>;

    // Seed a real fresh provider Session (password-only amr) and Grant for rp.
    const grant = new provider.Grant({ accountId: ACCOUNT.id, clientId: 'rp' });
    grant.addOIDCScope('openid email');
    const grantId = await grant.save();
    type SessionCtor = {
      new (): {
        id: string;
        loginAccount(d: { accountId: string; loginTs?: number; amr?: string[] }): void;
        grantIdFor(clientId: string, grantId: string): void;
        save(ttl: number): Promise<unknown>;
      };
    };
    const Session = (provider as unknown as { Session: SessionCtor }).Session;
    const makeSessionCookie = async (amr: string[]) => {
      const s = new Session();
      s.loginAccount({ accountId: ACCOUNT.id, loginTs: Math.floor(clockMs / 1000), amr });
      s.grantIdFor('rp', grantId);
      await s.save(3600);
      const signed = createHmac('sha1', SECRET)
        .update(`_session=${s.id}`, 'utf8')
        .digest('base64')
        .replace(/[+/=]/g, (ch) => (ch === '+' ? '-' : ch === '/' ? '_' : ''));
      return `_session=${s.id}; _session.sig=${signed}`;
    };

    const authorize = async (cookie: string, extra: Record<string, string> = {}) => {
      const { challenge } = pkcePair();
      const params = new URLSearchParams({
        client_id: 'rp',
        response_type: 'code',
        redirect_uri: REDIRECT,
        scope: 'openid email',
        state: 's1',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        ...extra,
      });
      return fetch(`${base}/oidc/auth?${params}`, { redirect: 'manual', headers: { cookie } });
    };

    const pwdCookie = await makeSessionCookie(['pwd']);

    // Control: fresh single-account session with TOTP disabled skips chooser and returns code.
    const controlInteractive = await authorize(pwdCookie);
    expect(controlInteractive.status).toBe(303);
    expect(new URL(controlInteractive.headers.get('location') ?? '', base).href.startsWith(REDIRECT)).toBe(true);
    expect(new URL(controlInteractive.headers.get('location') ?? '', base).searchParams.get('code')).toBeTruthy();

    // 1. Thrown isTotpEnabled fails closed on both interactive shortcut and prompt=none.
    totpMode = 'throw';
    const throwInteractive = await authorize(pwdCookie);
    expect(throwInteractive.status).toBe(303);
    expect(throwInteractive.headers.get('location') ?? '').toContain('/oidc/interaction/');
    const throwSilent = await authorize(pwdCookie, { prompt: 'none' });
    expect(throwSilent.status).toBe(303);
    const throwSilentUrl = new URL(throwSilent.headers.get('location') ?? '', base);
    expect(throwSilentUrl.searchParams.get('error')).toBe('login_required');
    expect(throwSilentUrl.searchParams.get('code')).toBeNull();

    // 2. TOTP enabled on password-only session fails closed on interactive shortcut and prompt=none.
    totpMode = 'on';
    const mfaMissingInteractive = await authorize(pwdCookie);
    expect(mfaMissingInteractive.headers.get('location') ?? '').toContain('/oidc/interaction/');
    const mfaMissingSilent = await authorize(pwdCookie, { prompt: 'none' });
    expect(new URL(mfaMissingSilent.headers.get('location') ?? '', base).searchParams.get('error')).toBe('login_required');

    // 3. TOTP enabled WITH MFA-verified session (amr includes otp) succeeds on interactive shortcut and prompt=none.
    const mfaCookie = await makeSessionCookie(['pwd', 'otp']);
    const mfaOkInteractive = await authorize(mfaCookie);
    expect(new URL(mfaOkInteractive.headers.get('location') ?? '', base).searchParams.get('code')).toBeTruthy();
    const mfaOkSilent = await authorize(mfaCookie, { prompt: 'none' });
    expect(new URL(mfaOkSilent.headers.get('location') ?? '', base).searchParams.get('code')).toBeTruthy();

    // 4. Revoked session (and thrown sessionsValidAfter) fail closed on both interactive and prompt=none.
    totpMode = 'off';
    for (const mode of ['revoked', 'throw'] as const) {
      validAfterMode = mode;
      const revInteractive = await authorize(pwdCookie);
      expect(revInteractive.headers.get('location') ?? '').toContain('/oidc/interaction/');
      const revSilent = await authorize(pwdCookie, { prompt: 'none' });
      expect(new URL(revSilent.headers.get('location') ?? '', base).searchParams.get('error')).toBe('login_required');
    }
    validAfterMode = 'ok';

    // 5. Explicit prompt=login and max_age=0 never auto-continue.
    const loginPromptRes = await authorize(pwdCookie, { prompt: 'login' });
    expect(loginPromptRes.headers.get('location') ?? '').toContain('/oidc/interaction/');
    const maxAgeRes = await authorize(pwdCookie, { max_age: '0' });
    expect(maxAgeRes.headers.get('location') ?? '').toContain('/oidc/interaction/');
  });
});

describe('index.ts fail-closed MFA on standalone login, silent SSO bridge, and isTotpEnabled', { timeout: 30_000 }, () => {
  it('fails closed when the TOTP table cannot be read', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { DatabaseSync } = await import('node:sqlite');

    const dir = mkdtempSync(join(tmpdir(), 'quantid-fail-closed-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'quantid.db');
    const config = resolveQuantIdConfig(
      {
        dev: true,
        keySecret: SECRET,
        cookieKeys: [SECRET],
        dbPath,
        dataDir: dir,
        clients: [
          {
            client_id: 'rp',
            redirect_uris: [REDIRECT],
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code'],
          },
        ],
      },
      {},
    );
    if (!config) throw new Error('config failed');
    const handler = createQuantIdHandler(config, makePort());
    const server = createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://localhost');
      void handler.handle(req, res, parsed.pathname);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanup.push(async () => {
      (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await handler.close();
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no address');
    const base = `http://127.0.0.1:${addr.port}`;

    // Establish a real qid_sso cookie before simulating a TOTP table failure.
    const captured: string[] = [];
    await handler.establishSsoSession(
      ACCOUNT.id,
      { headers: { host: 'quantmail.in' } } as unknown as IncomingMessage,
      {
        setHeader(name: string, value: string | string[]) {
          if (name.toLowerCase() === 'set-cookie') {
            captured.splice(0, captured.length, ...(Array.isArray(value) ? value.map(String) : [String(value)]));
          }
        },
        getHeader() {
          return captured;
        },
      } as unknown as ServerResponse,
    );
    const ssoPair = (captured.find((c) => c.startsWith('qid_sso=')) ?? '').split(';')[0] ?? '';
    expect(ssoPair).toContain('qid_sso=');

    // Simulate broken TOTP storage by dropping the TOTP table.
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec('DROP TABLE quantid_totp');
    rawDb.close();

    // 1. handler.isTotpEnabled throws instead of failing open as false.
    expect(() => handler.isTotpEnabled(ACCOUNT.id)).toThrow();

    // 2. Standalone POST /oidc/login fails closed with 503 and sets no session cookies.
    const standaloneRes = await fetch(`${base}/oidc/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: base,
      },
      body: new URLSearchParams({ identifier: ACCOUNT.handle, password: PASSWORD, return_to: '/account' }).toString(),
    });
    expect(standaloneRes.status).toBe(503);
    expect(standaloneRes.headers.getSetCookie()).toEqual([]);
    expect(await standaloneRes.text()).toContain('Two-factor verification is temporarily unavailable');

    // 3. Silent GET /oidc/auth?prompt=none with qid_sso fails closed (login_required, no _session minted).
    const jar = new CookieJar();
    const { challenge } = pkcePair();
    const silentRes = await fetch(
      `${base}/oidc/auth?${new URLSearchParams({
        client_id: 'rp',
        response_type: 'code',
        redirect_uri: REDIRECT,
        scope: 'openid',
        state: 'silent-fail-closed',
        prompt: 'none',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      })}`,
      { redirect: 'manual', headers: { cookie: ssoPair } },
    );
    jar.store(silentRes);
    expect(silentRes.status).toBe(303);
    const loc = new URL(silentRes.headers.get('location') ?? '', base);
    expect(loc.searchParams.get('error')).toBe('login_required');
    expect(loc.searchParams.get('code')).toBeNull();
    expect(jar.values.get('_session')).toBeUndefined();
  });
});
