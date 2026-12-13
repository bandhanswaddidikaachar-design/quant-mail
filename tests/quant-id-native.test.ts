import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createQuantMailServer, type QuantMailServerDeps, type QuantMailServerInstance } from '../src/index.js';
import { resolveQuantIdConfig } from '../src/quant-id/config.js';
import { createFixedWindowLimiter, createLoginThrottle, DEFAULT_LOGIN_LIMITS } from '../src/quant-id/rate-limit.js';

const PASSWORD = 'Correct-Horse-Battery-Staple-2026';
// Test-only literal; deliberately shaped so it does not match the secret scanner.
const KEY_SECRET = 'test-only-quant-id-key-secret-not-real-0001';

const NATIVE_SCHEME = 'quantzing://auth/quantid/callback';
const QUANTMAIL_MOBILE_SCHEME = 'quantmail://auth/callback';
const LOOPBACK_REGISTERED = 'http://127.0.0.1:33445/cb';
const LOOPBACK_REQUESTED = 'http://127.0.0.1:52111/cb';

const activeServers: QuantMailServerInstance[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
  }
});

async function startServer(deps: QuantMailServerDeps): Promise<string> {
  const app = createQuantMailServer(deps);
  activeServers.push(app);
  const { url } = await app.listen(0, '127.0.0.1');
  return url;
}

const postJson = (url: string, path: string, body: unknown) =>
  fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function signup(url: string, handle: string): Promise<string> {
  const email = `${handle}@example.com`;
  const start = (await (await postJson(url, '/v1/auth/signup/start', { email })).json()) as { code: string };
  const verify = (await (await postJson(url, '/v1/auth/signup/verify', { email, code: start.code })).json()) as {
    verificationToken: string;
  };
  const res = await postJson(url, '/v1/auth/signup/complete', {
    verificationToken: verify.verificationToken,
    handle,
    displayName: handle,
    password: PASSWORD,
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { user: { id: string } }).user.id;
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  store(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const [pair = '', ...attrs] = header.split(';');
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((attr) => {
        const [key = '', val = ''] = attr.split('=');
        const k = key.trim().toLowerCase();
        return (k === 'expires' && Date.parse(val) <= Date.now()) || (k === 'max-age' && Number(val) <= 0);
      });
      if (!value || expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }
}

function formPost(url: string, origin: string, fields: Record<string, string>): { url: string; init: RequestInit } {
  return {
    url,
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
      body: new URLSearchParams(fields).toString(),
    },
  };
}

/** Drive /oidc/auth through login and consent until the (possibly custom-scheme) redirect is reached. */
async function authorize(
  base: string,
  params: Record<string, string>,
  identifier: string,
  expectedRedirect: string,
): Promise<URL> {
  const jar = new CookieJar();
  const origin = new URL(base).origin;
  let next: { url: string; init: RequestInit } = {
    url: `${base}/oidc/auth?${new URLSearchParams(params).toString()}`,
    init: { method: 'GET' },
  };
  for (let step = 0; step < 20; step += 1) {
    const res = await fetch(next.url, {
      ...next.init,
      redirect: 'manual',
      headers: { ...(next.init.headers as Record<string, string> | undefined), cookie: jar.header() },
    });
    jar.store(res);
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      const target = new URL(location, next.url);
      if (target.href.startsWith(expectedRedirect)) return target;
      next = { url: target.href, init: { method: 'GET' } };
      continue;
    }
    const body = await res.text();
    if (res.status === 200 && body.includes('data-quantid="login-form"')) {
      next = formPost(`${next.url}/login`, origin, { identifier, password: PASSWORD });
      continue;
    }
    if (res.status === 200 && body.includes('data-quantid="consent-form"')) {
      next = formPost(`${next.url}/confirm`, origin, {});
      continue;
    }
    throw new Error(`unexpected ${res.status} from ${next.url}: ${body.slice(0, 300)}`);
  }
  throw new Error('authorize did not reach the redirect_uri');
}

const nativeClient = (clientId: string, redirectUris: string[]) => ({
  dev: true,
  keySecret: KEY_SECRET,
  dbPath: ':memory:',
  clients: [
    {
      client_id: clientId,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none' as const,
      grant_types: ['authorization_code'],
    },
  ],
});

function authParams(clientId: string, redirectUri: string, challenge: string): Record<string, string> {
  return {
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: 'openid',
    state: 'native-state',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  };
}

describe('Quant ID application_type for native clients', () => {
  it('derives native for a custom-scheme client and accepts the app-scheme redirect', async () => {
    const resolved = resolveQuantIdConfig(nativeClient('quantzing-app', [NATIVE_SCHEME]), {});
    expect(resolved?.clients[0]?.applicationType).toBe('native');

    const base = await startServer({ requireAuth: true, quantId: nativeClient('quantzing-app', [NATIVE_SCHEME]) });
    await signup(base, 'nativeapp');
    const { challenge } = pkcePair();
    const callback = await authorize(base, authParams('quantzing-app', NATIVE_SCHEME, challenge), 'nativeapp', NATIVE_SCHEME);
    expect(callback.searchParams.get('error')).toBeNull();
    expect(callback.searchParams.get('state')).toBe('native-state');
    expect(callback.searchParams.get('code')).toBeTruthy();
    expect(callback.protocol).toBe('quantzing:');
  }, 30_000);

  it('accepts a loopback http redirect on a different port for a native client', async () => {
    const resolved = resolveQuantIdConfig(nativeClient('loopback-app', [LOOPBACK_REGISTERED]), {});
    expect(resolved?.clients[0]?.applicationType).toBe('native');

    const base = await startServer({ requireAuth: true, quantId: nativeClient('loopback-app', [LOOPBACK_REGISTERED]) });
    await signup(base, 'nativecli');
    const { challenge } = pkcePair();
    const callback = await authorize(
      base,
      authParams('loopback-app', LOOPBACK_REQUESTED, challenge),
      'nativecli',
      LOOPBACK_REQUESTED,
    );
    expect(callback.searchParams.get('error')).toBeNull();
    expect(callback.searchParams.get('code')).toBeTruthy();
    expect(callback.port).toBe('52111');
  }, 30_000);

  it('rejects an explicit web client that has a custom-scheme redirect at config time', () => {
    expect(() =>
      resolveQuantIdConfig(
        {
          dev: true,
          clients: [
            {
              client_id: 'bad-web',
              redirect_uris: [NATIVE_SCHEME],
              applicationType: 'web',
              token_endpoint_auth_method: 'none',
            },
          ],
        },
        {},
      ),
    ).toThrow(/applicationType is web/);
  });

  it('keeps an https-only client as web and derives native from loopback or app schemes', () => {
    const https = resolveQuantIdConfig(
      {
        dev: true,
        clients: [{ client_id: 'web-app', redirect_uris: ['https://client.test/cb'], token_endpoint_auth_method: 'none' }],
      },
      {},
    );
    expect(https?.clients[0]?.applicationType).toBe('web');

    const loopback = resolveQuantIdConfig(nativeClient('wrapped', [LOOPBACK_REGISTERED]), {});
    expect(loopback?.clients[0]?.applicationType).toBe('native');

    const scheme = resolveQuantIdConfig(nativeClient('app', [NATIVE_SCHEME]), {});
    expect(scheme?.clients[0]?.applicationType).toBe('native');
  });
});

describe('Quant ID login throttle limits', () => {
  it('keeps the 10/account and 50/IP per 15 minute budget', () => {
    expect(DEFAULT_LOGIN_LIMITS).toMatchObject({ perAccount: 10, perIp: 50, windowMs: 15 * 60 * 1000 });
  });

  it('does not touch the account limiter when the IP limiter blocks', () => {
    const throttle = createLoginThrottle({ perIp: 1, perAccount: 1, windowMs: 60_000 }, () => 1_000_000);
    // First attempt charges IP 1 and account acct-a.
    expect(throttle.check('10.0.0.1', 'acct-a')).toBe(0);
    // IP over budget: blocked, and acct-b must not be charged by this attempt.
    expect(throttle.check('10.0.0.1', 'acct-b')).toBeGreaterThan(0);
    // A fresh IP charging acct-b for the first time is allowed. If the blocked attempt had
    // grown the account map, this would already be the second charge and would be rejected.
    expect(throttle.check('10.0.0.2', 'acct-b')).toBe(0);
  });

  it('fails closed for a new key once the hard cap is reached, sparing existing keys', () => {
    let t = 1_000_000;
    const limiter = createFixedWindowLimiter(5, 60_000, () => t, 2);
    expect(limiter.hit('a')).toBe(0);
    expect(limiter.hit('b')).toBe(0);
    // Full: a new unknown key is refused without being inserted.
    expect(limiter.hit('c')).toBeGreaterThan(0);
    // Existing keys keep their own budget.
    expect(limiter.hit('a')).toBe(0);
    expect(limiter.hit('b')).toBe(0);
    // Still full, so the new key is still refused.
    expect(limiter.hit('c')).toBeGreaterThan(0);
    // Once the windows expire the map is pruned and the new key can be tracked.
    t += 60_001;
    expect(limiter.hit('c')).toBe(0);
  });
});

describe('QuantMail Mobile PKCE session exchange (POST /v1/auth/quantid/session)', () => {
  it('exchanges a valid PKCE S256 authorization code + nonce for a working QuantMail session', async () => {
    const base = await startServer({
      requireAuth: true,
      quantId: nativeClient('quantmail-mobile', [QUANTMAIL_MOBILE_SCHEME]),
    });
    const userId = await signup(base, 'mobilepkce');
    const { verifier, challenge } = pkcePair();
    const nonce = randomBytes(24).toString('base64url');

    const callback = await authorize(
      base,
      {
        ...authParams('quantmail-mobile', QUANTMAIL_MOBILE_SCHEME, challenge),
        scope: 'openid email profile',
        nonce,
      },
      'mobilepkce',
      QUANTMAIL_MOBILE_SCHEME,
    );
    const code = callback.searchParams.get('code');
    expect(code).toBeTruthy();

    const exchangeRes = await postJson(base, '/v1/auth/quantid/session', {
      code,
      codeVerifier: verifier,
      redirectUri: QUANTMAIL_MOBILE_SCHEME,
      nonce,
    });
    expect(exchangeRes.status).toBe(200);
    const payload = (await exchangeRes.json()) as {
      token: string;
      user: { id: string; handle: string };
      accounts: unknown[];
    };
    expect(payload.token).toBeTruthy();
    expect(payload.user.id).toBe(userId);
    expect(payload.user.handle).toBe('mobilepkce');
    expect(Array.isArray(payload.accounts)).toBe(true);

    // Returned session token works for authenticated routes and is registered in the session list.
    const meRes = await fetch(`${base}/v1/auth/me`, {
      headers: { authorization: `Bearer ${payload.token}` },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as { user: { id: string } };
    expect(me.user.id).toBe(userId);

    // Replaying the consumed authorization code is rejected.
    const replayRes = await postJson(base, '/v1/auth/quantid/session', {
      code,
      codeVerifier: verifier,
      redirectUri: QUANTMAIL_MOBILE_SCHEME,
      nonce,
    });
    expect(replayRes.status).toBe(401);
    const replayErr = (await replayRes.json()) as { error: { code: string } };
    expect(replayErr.error.code).toBe('INVALID_GRANT');
  }, 30_000);

  it('rejects a mismatched PKCE codeVerifier or nonce', async () => {
    const base = await startServer({
      requireAuth: true,
      quantId: nativeClient('quantmail-mobile', [QUANTMAIL_MOBILE_SCHEME]),
    });
    await signup(base, 'mobilebad');

    // Wrong verifier
    const pkce1 = pkcePair();
    const nonce1 = randomBytes(24).toString('base64url');
    const cb1 = await authorize(
      base,
      { ...authParams('quantmail-mobile', QUANTMAIL_MOBILE_SCHEME, pkce1.challenge), nonce: nonce1 },
      'mobilebad',
      QUANTMAIL_MOBILE_SCHEME,
    );
    const wrongVerifierRes = await postJson(base, '/v1/auth/quantid/session', {
      code: cb1.searchParams.get('code'),
      codeVerifier: pkcePair().verifier,
      redirectUri: QUANTMAIL_MOBILE_SCHEME,
      nonce: nonce1,
    });
    expect(wrongVerifierRes.status).toBe(401);

    // Wrong nonce
    const pkce2 = pkcePair();
    const nonce2 = randomBytes(24).toString('base64url');
    const cb2 = await authorize(
      base,
      { ...authParams('quantmail-mobile', QUANTMAIL_MOBILE_SCHEME, pkce2.challenge), nonce: nonce2 },
      'mobilebad',
      QUANTMAIL_MOBILE_SCHEME,
    );
    const wrongNonceRes = await postJson(base, '/v1/auth/quantid/session', {
      code: cb2.searchParams.get('code'),
      codeVerifier: pkce2.verifier,
      redirectUri: QUANTMAIL_MOBILE_SCHEME,
      nonce: randomBytes(24).toString('base64url'),
    });
    expect(wrongNonceRes.status).toBe(401);
  }, 30_000);

  it('returns 400 on malformed body and 503 when Quant ID is disabled', async () => {
    const baseEnabled = await startServer({
      requireAuth: true,
      quantId: nativeClient('quantmail-mobile', [QUANTMAIL_MOBILE_SCHEME]),
    });
    const badRes = await postJson(baseEnabled, '/v1/auth/quantid/session', {
      code: 'abc',
      codeVerifier: 'too-short',
      redirectUri: QUANTMAIL_MOBILE_SCHEME,
      nonce: 'n1',
    });
    expect(badRes.status).toBe(400);

    const baseDisabled = await startServer({ requireAuth: true });
    const offRes = await postJson(baseDisabled, '/v1/auth/quantid/session', {
      code: 'abc',
      codeVerifier: pkcePair().verifier,
      redirectUri: QUANTMAIL_MOBILE_SCHEME,
      nonce: 'n1',
    });
    expect(offRes.status).toBe(503);
  });
});
