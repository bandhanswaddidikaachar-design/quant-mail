import { createHash, createPublicKey, randomBytes, verify as verifySignature, type JsonWebKey } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createQuantMailServer, type QuantMailServerDeps, type QuantMailServerInstance } from '../src/index.js';
import { createQuantIdAdapterClass, openQuantIdDatabase, revokeAccountEverywhere } from '../src/quant-id/adapter.js';
import { resolveQuantIdConfig } from '../src/quant-id/config.js';

const PASSWORD = 'Correct-Horse-Battery-Staple-2026';
const ZING = 'https://zing.quantmail.in';
const PUBLIC_REDIRECT = 'https://client.test/cb';
const GITEA_REDIRECT = 'https://git.test/user/oauth2/quantid/callback';
// Test-only literals; deliberately shaped so they do not match the secret scanner.
const GITEA_SECRET = 'test-only-gitea-client-secret-not-real-0001';
const KEY_SECRET = 'test-only-quant-id-key-secret-not-real-0001';
const OTHER_SECRET = 'test-only-other-rp-client-secret-not-real-01';

const quantIdOptions = {
  // The tests use a Host-derived http issuer, which only dev mode allows.
  dev: true,
  keySecret: KEY_SECRET,
  dbPath: ':memory:',
  clients: [
    {
      client_id: 'zing-web',
      redirect_uris: [PUBLIC_REDIRECT],
      token_endpoint_auth_method: 'none' as const,
      grant_types: ['authorization_code'],
      resources: [ZING],
      scope: 'zing.read',
    },
    {
      client_id: 'quantgit',
      client_secret: GITEA_SECRET,
      redirect_uris: [GITEA_REDIRECT],
      token_endpoint_auth_method: 'client_secret_basic' as const,
      grant_types: ['authorization_code'],
      pkceExempt: true,
    },
    {
      client_id: 'other-rp',
      client_secret: OTHER_SECRET,
      redirect_uris: ['https://other.test/cb'],
      token_endpoint_auth_method: 'client_secret_basic' as const,
      grant_types: ['authorization_code'],
    },
    {
      client_id: 'quanty-agent',
      redirect_uris: ['https://quanty.test/auth/callback'],
      token_endpoint_auth_method: 'none' as const,
      grant_types: ['authorization_code', 'refresh_token'],
    },
  ],
};

const activeServers: QuantMailServerInstance[] = [];
let savedFlag: string | undefined;

beforeAll(() => {
  savedFlag = process.env['QUANTID_ENABLED'];
  delete process.env['QUANTID_ENABLED'];
});

afterAll(() => {
  if (savedFlag === undefined) delete process.env['QUANTID_ENABLED'];
  else process.env['QUANTID_ENABLED'] = savedFlag;
});

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
  }
});

async function startServer(deps: QuantMailServerDeps = { requireAuth: true, quantId: quantIdOptions }): Promise<string> {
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

interface AuthorizeOptions {
  identifier: string;
  password?: string;
  redirectUri: string;
}

/** Drive /oidc/auth through login and consent until the client redirect_uri is reached. */
async function authorize(base: string, params: Record<string, string>, opts: AuthorizeOptions): Promise<URL> {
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
      if (target.href.startsWith(opts.redirectUri)) return target;
      next = { url: target.href, init: { method: 'GET' } };
      continue;
    }
    const body = await res.text();
    if (res.status === 200 && body.includes('data-quantid="login-form"')) {
      next = formPost(`${next.url}/login`, origin, { identifier: opts.identifier, password: opts.password ?? PASSWORD });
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

/** Start /oidc/auth and return the interaction page URL, its login URL and the browser cookies. */
async function startInteraction(
  base: string,
  params: Record<string, string>,
): Promise<{ pageUrl: string; loginUrl: string; jar: CookieJar }> {
  const start = await fetch(`${base}/oidc/auth?${new URLSearchParams(params).toString()}`, { redirect: 'manual' });
  const pageUrl = new URL(start.headers.get('location') ?? '', base).href;
  const jar = new CookieJar();
  jar.store(start);
  return { pageUrl, loginUrl: `${pageUrl}/login`, jar };
}

const basicAuth = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;

const postForm = (url: string, fields: Record<string, string>, authorization?: string) =>
  fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(authorization ? { authorization } : {}),
    },
    body: new URLSearchParams(fields).toString(),
  });

function publicAuthParams(challenge: string | null, method = 'S256'): Record<string, string> {
  return {
    client_id: 'zing-web',
    response_type: 'code',
    redirect_uri: PUBLIC_REDIRECT,
    scope: 'openid zing.read',
    resource: ZING,
    state: 'state-1',
    ...(challenge ? { code_challenge: challenge, code_challenge_method: method } : {}),
  };
}

/** The authorization endpoint reports errors either by redirect (valid redirect_uri) or as a page. */
async function expectAuthError(base: string, params: Record<string, string>, error: string): Promise<void> {
  const res = await fetch(`${base}/oidc/auth?${new URLSearchParams(params).toString()}`, { redirect: 'manual' });
  const location = res.headers.get('location');
  if (location?.startsWith(PUBLIC_REDIRECT)) {
    expect(new URL(location).searchParams.get('error')).toBe(error);
    return;
  }
  expect(res.status).toBe(400);
  expect(await res.text()).toContain(error);
}

function decodeJwt(token: string): { header: Record<string, unknown>; payload: Record<string, unknown>; parts: string[] } {
  const parts = token.split('.');
  expect(parts).toHaveLength(3);
  const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
  return { header: decode(parts[0] ?? ''), payload: decode(parts[1] ?? ''), parts };
}

describe('Quant ID OIDC provider', () => {
  it('serves discovery and a public-only JWKS before the auth gate', async () => {
    const base = await startServer();
    const issuer = `${base}/oidc`;
    const res = await fetch(`${issuer}/.well-known/openid-configuration`);
    expect(res.status).toBe(200);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(doc['issuer']).toBe(issuer);
    expect(doc['authorization_endpoint']).toBe(`${issuer}/auth`);
    expect(doc['token_endpoint']).toBe(`${issuer}/token`);
    expect(doc['introspection_endpoint']).toBe(`${issuer}/token/introspection`);
    expect(doc['revocation_endpoint']).toBe(`${issuer}/token/revocation`);
    expect(doc['code_challenge_methods_supported']).toEqual(['S256']);
    expect(doc['id_token_signing_alg_values_supported']).toContain('ES256');
    expect(doc['response_types_supported']).toEqual(['code']);
    expect(doc['grant_types_supported']).not.toContain('implicit');

    const jwks = (await (await fetch(String(doc['jwks_uri']))).json()) as { keys: Record<string, unknown>[] };
    expect(jwks.keys.length).toBeGreaterThan(0);
    for (const key of jwks.keys) {
      expect(key['kty']).toBe('EC');
      expect(key['crv']).toBe('P-256');
      expect(key).not.toHaveProperty('d');
    }
  }, 30_000);

  it('requires S256 PKCE for a public client', async () => {
    const base = await startServer();
    await expectAuthError(base, publicAuthParams(null), 'invalid_request');
    const { verifier } = pkcePair();
    await expectAuthError(base, publicAuthParams(verifier, 'plain'), 'invalid_request');
  }, 30_000);

  it('rejects the implicit and hybrid response types (id_token, code id_token)', async () => {
    const base = await startServer();
    const { challenge } = pkcePair();
    for (const responseType of ['id_token', 'code id_token']) {
      const res = await fetch(
        `${base}/oidc/auth?${new URLSearchParams({ ...publicAuthParams(challenge), response_type: responseType, nonce: 'n-1' }).toString()}`,
        { redirect: 'manual' },
      );
      const location = res.headers.get('location');
      if (location?.startsWith(PUBLIC_REDIRECT)) {
        // Errors for front-channel response types may come back in the fragment.
        const target = new URL(location);
        const params = new URLSearchParams(target.hash.slice(1));
        const error = target.searchParams.get('error') ?? params.get('error');
        expect(error, responseType).toBe('unsupported_response_type');
        expect(target.searchParams.has('id_token') || params.has('id_token'), responseType).toBe(false);
        expect(target.searchParams.has('code') || params.has('code'), responseType).toBe(false);
      } else {
        expect(res.status, responseType).toBe(400);
        expect(await res.text(), responseType).toContain('unsupported_response_type');
      }
    }
  }, 30_000);

  it('issues a single-audience ES256 JWT for a resource and rejects code reuse', async () => {
    const base = await startServer();
    const issuer = `${base}/oidc`;
    const userId = await signup(base, 'oidcpub');
    const { verifier, challenge } = pkcePair();

    const callback = await authorize(base, publicAuthParams(challenge), { identifier: 'oidcpub', redirectUri: PUBLIC_REDIRECT });
    expect(callback.searchParams.get('error')).toBeNull();
    expect(callback.searchParams.get('state')).toBe('state-1');
    const code = callback.searchParams.get('code');
    expect(code).toBeTruthy();

    const exchange = {
      grant_type: 'authorization_code',
      code: code ?? '',
      redirect_uri: PUBLIC_REDIRECT,
      client_id: 'zing-web',
      code_verifier: verifier,
    };
    const tokenRes = await postForm(`${issuer}/token`, exchange);
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as { access_token: string; id_token?: string; token_type: string };
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.id_token).toBeTruthy();

    const { header, payload, parts } = decodeJwt(tokens.access_token);
    expect(header['alg']).toBe('ES256');
    expect(header['typ']).toBe('at+jwt');
    expect(payload['iss']).toBe(issuer);
    expect(payload['aud']).toBe(ZING);
    expect(payload['sub']).toBe(userId);
    expect(payload['client_id']).toBe('zing-web');
    expect(String(payload['scope']).split(' ')).toContain('zing.read');
    expect(Number(payload['exp']) - Number(payload['iat'])).toBe(900);

    const jwks = (await (await fetch(`${issuer}/jwks`)).json()) as { keys: (JsonWebKey & { kid?: string })[] };
    const jwk = jwks.keys.find((key) => key.kid === header['kid']);
    expect(jwk).toBeDefined();
    const valid = verifySignature(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      { key: createPublicKey({ key: jwk as JsonWebKey, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
      Buffer.from(parts[2] ?? '', 'base64url'),
    );
    expect(valid).toBe(true);

    const replay = await postForm(`${issuer}/token`, exchange);
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { error: string }).error).toBe('invalid_grant');
  }, 30_000);

  it('lets the confidential Gitea client skip PKCE and supports userinfo, introspection and revocation', async () => {
    const base = await startServer();
    const issuer = `${base}/oidc`;
    const userId = await signup(base, 'oidcgit');
    const auth = basicAuth('quantgit', GITEA_SECRET);

    const callback = await authorize(
      base,
      {
        client_id: 'quantgit',
        response_type: 'code',
        redirect_uri: GITEA_REDIRECT,
        scope: 'openid email profile',
        state: 'state-2',
      },
      { identifier: 'oidcgit@example.com', redirectUri: GITEA_REDIRECT },
    );
    expect(callback.searchParams.get('error')).toBeNull();
    const code = callback.searchParams.get('code') ?? '';
    expect(code).toBeTruthy();

    const tokenRes = await postForm(
      `${issuer}/token`,
      { grant_type: 'authorization_code', code, redirect_uri: GITEA_REDIRECT },
      auth,
    );
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as { access_token: string };
    expect(tokens.access_token.split('.')).toHaveLength(1); // opaque, not a JWT

    const me = await fetch(`${issuer}/me`, { headers: { authorization: `Bearer ${tokens.access_token}` } });
    expect(me.status).toBe(200);
    const claims = (await me.json()) as Record<string, unknown>;
    expect(claims['sub']).toBe(userId);
    expect(claims['email']).toBe('oidcgit@example.com');
    expect(claims['email_verified']).toBe(true);
    expect(claims['preferred_username']).toBe('oidcgit');

    const introspect = async () =>
      (await (await postForm(`${issuer}/token/introspection`, { token: tokens.access_token }, auth)).json()) as Record<
        string,
        unknown
      >;
    const active = await introspect();
    expect(active['active']).toBe(true);
    expect(active['client_id']).toBe('quantgit');
    expect(active['sub']).toBe(userId);

    const revoke = await postForm(`${issuer}/token/revocation`, { token: tokens.access_token }, auth);
    expect(revoke.status).toBe(200);
    expect((await introspect())['active']).toBe(false);

    // The Gitea exemption does not extend to a bad client secret.
    const badSecret = await postForm(
      `${issuer}/token/introspection`,
      { token: tokens.access_token },
      basicAuth('quantgit', 'test-only-wrong-secret-value-0000000000'),
    );
    expect(badSecret.status).toBe(401);
  }, 30_000);

  it('rejects a wrong password and a cross-origin login post', async () => {
    const base = await startServer();
    await signup(base, 'oidcbad');
    const { challenge } = pkcePair();
    await expect(
      authorize(base, publicAuthParams(challenge), { identifier: 'oidcbad', password: 'not-the-password', redirectUri: PUBLIC_REDIRECT }),
    ).rejects.toThrow(/unexpected 401/);

    const start = await fetch(`${base}/oidc/auth?${new URLSearchParams(publicAuthParams(challenge)).toString()}`, {
      redirect: 'manual',
    });
    const interactionUrl = new URL(start.headers.get('location') ?? '', base);
    const jar = new CookieJar();
    jar.store(start);
    const crossOrigin = await fetch(`${interactionUrl.href}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://evil.test',
        cookie: jar.header(),
      },
      body: new URLSearchParams({ identifier: 'oidcbad', password: PASSWORD }).toString(),
    });
    expect(crossOrigin.status).toBe(403);
  }, 30_000);

  it('locks out an account after repeated failed logins, before checking the password (S1)', async () => {
    const base = await startServer({
      requireAuth: true,
      quantId: { ...quantIdOptions, loginLimits: { perAccount: 3, perIp: 100 } },
    });
    await signup(base, 'oidclock');
    const { challenge } = pkcePair();
    const { loginUrl, jar } = await startInteraction(base, publicAuthParams(challenge));
    const attempt = (identifier: string, password: string) =>
      fetch(loginUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: new URL(base).origin, cookie: jar.header() },
        body: new URLSearchParams({ identifier, password }).toString(),
      });

    // Email and handle share one budget because both resolve to the same account.
    expect((await attempt('oidclock', 'wrong-password-1')).status).toBe(401);
    expect((await attempt('oidclock@example.com', 'wrong-password-2')).status).toBe(401);
    expect((await attempt('oidclock', 'wrong-password-3')).status).toBe(401);
    const locked = await attempt('oidclock', PASSWORD);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await locked.text()).toContain('Too many sign-in attempts');
  }, 30_000);

  it('limits login attempts per client IP across accounts (S1)', async () => {
    const base = await startServer({
      requireAuth: true,
      quantId: { ...quantIdOptions, loginLimits: { perAccount: 100, perIp: 2 } },
    });
    const { challenge } = pkcePair();
    const { loginUrl, jar } = await startInteraction(base, publicAuthParams(challenge));
    const statuses: number[] = [];
    for (const identifier of ['nobody-1', 'nobody-2', 'nobody-3']) {
      const res = await fetch(loginUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: new URL(base).origin, cookie: jar.header() },
        body: new URLSearchParams({ identifier, password: 'whatever-password' }).toString(),
      });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([401, 401, 429]);
  }, 30_000);

  it('revokes Quant ID sessions and tokens when the password changes (S4)', async () => {
    const base = await startServer();
    const issuer = `${base}/oidc`;
    await signup(base, 'oidcpw');
    const auth = basicAuth('quantgit', GITEA_SECRET);
    const callback = await authorize(
      base,
      { client_id: 'quantgit', response_type: 'code', redirect_uri: GITEA_REDIRECT, scope: 'openid email', state: 's' },
      { identifier: 'oidcpw', redirectUri: GITEA_REDIRECT },
    );
    const tokenRes = await postForm(
      `${issuer}/token`,
      { grant_type: 'authorization_code', code: callback.searchParams.get('code') ?? '', redirect_uri: GITEA_REDIRECT },
      auth,
    );
    expect(tokenRes.status).toBe(200);
    const { access_token: accessToken } = (await tokenRes.json()) as { access_token: string };
    const me = () => fetch(`${issuer}/me`, { headers: { authorization: `Bearer ${accessToken}` } });
    expect((await me()).status).toBe(200);

    const login = (await (await postJson(base, '/v1/auth/login', { identifier: 'oidcpw', password: PASSWORD })).json()) as {
      token: string;
    };
    const change = await fetch(`${base}/v1/auth/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${login.token}` },
      body: JSON.stringify({ currentPassword: PASSWORD, newPassword: 'A-New-Password-For-2027' }),
    });
    expect(change.status).toBe(204);

    expect((await me()).status).toBe(401);
    const introspection = (await (await postForm(`${issuer}/token/introspection`, { token: accessToken }, auth)).json()) as {
      active: boolean;
    };
    expect(introspection.active).toBe(false);
  }, 30_000);

  it('only lets a client introspect its own tokens (S5)', async () => {
    const base = await startServer();
    const issuer = `${base}/oidc`;
    await signup(base, 'oidcintro');
    const auth = basicAuth('quantgit', GITEA_SECRET);
    const callback = await authorize(
      base,
      { client_id: 'quantgit', response_type: 'code', redirect_uri: GITEA_REDIRECT, scope: 'openid', state: 's' },
      { identifier: 'oidcintro', redirectUri: GITEA_REDIRECT },
    );
    const tokenRes = await postForm(
      `${issuer}/token`,
      { grant_type: 'authorization_code', code: callback.searchParams.get('code') ?? '', redirect_uri: GITEA_REDIRECT },
      auth,
    );
    expect(tokenRes.status).toBe(200);
    // Opaque token: JWT access tokens are never introspectable, so they cannot show the policy.
    const { access_token: accessToken } = (await tokenRes.json()) as { access_token: string };
    expect(accessToken.split('.')).toHaveLength(1);

    const introspectAs = async (authorization: string) =>
      (await (await postForm(`${issuer}/token/introspection`, { token: accessToken }, authorization)).json()) as Record<
        string,
        unknown
      >;
    expect((await introspectAs(auth))['active']).toBe(true);
    expect(await introspectAs(basicAuth('other-rp', OTHER_SECRET))).toEqual({ active: false });
  }, 30_000);

  it('issues offline_access refresh tokens and profile/email ID token claims without prompt=consent', async () => {
    const base = await startServer();
    const issuer = `${base}/oidc`;
    const userId = await signup(base, 'quantyoidc');
    const { verifier, challenge } = pkcePair();
    const redirectUri = 'https://quanty.test/auth/callback';

    const callback = await authorize(
      base,
      {
        client_id: 'quanty-agent',
        response_type: 'code',
        redirect_uri: redirectUri,
        scope: 'openid profile email offline_access',
        state: 'state-q',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      },
      { identifier: 'quantyoidc', redirectUri },
    );
    expect(callback.searchParams.get('error')).toBeNull();
    const code = callback.searchParams.get('code') ?? '';
    expect(code).toBeTruthy();

    const tokenRes = await postForm(`${issuer}/token`, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: 'quanty-agent',
      code_verifier: verifier,
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      id_token: string;
      refresh_token?: string;
      token_type: string;
    };
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.refresh_token).toBeTruthy();

    const idPayload = decodeJwt(tokens.id_token).payload;
    expect(idPayload['sub']).toBe(userId);
    expect(idPayload['email']).toBe('quantyoidc@example.com');
    expect(idPayload['email_verified']).toBe(true);
    expect(idPayload['preferred_username']).toBe('quantyoidc');
    expect(idPayload['name']).toBe('quantyoidc');

    const refreshRes = await postForm(`${issuer}/token`, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token ?? '',
      client_id: 'quanty-agent',
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as { access_token: string; id_token: string; refresh_token?: string };
    expect(refreshed.access_token).toBeTruthy();
    expect(refreshed.refresh_token).toBeTruthy();
    expect(refreshed.refresh_token).not.toBe(tokens.refresh_token);
    const refreshedPayload = decodeJwt(refreshed.id_token).payload;
    expect(refreshedPayload['sub']).toBe(userId);
    expect(refreshedPayload['email']).toBe('quantyoidc@example.com');
    expect(refreshedPayload['name']).toBe('quantyoidc');
  }, 30_000);

  it('accepts only the exact registered search redirect URI for quanty-agent', async () => {
    const SEARCH_REDIRECT = 'https://search.quantrinity.in/';
    const searchOptions = {
      ...quantIdOptions,
      clients: quantIdOptions.clients.map((c) =>
        c.client_id === 'quanty-agent' ? { ...c, redirect_uris: ['https://quanty.test/auth/callback', SEARCH_REDIRECT] } : c,
      ),
    };
    const base = await startServer({ requireAuth: true, quantId: searchOptions });
    await signup(base, 'quantsearch');
    const { challenge } = pkcePair();
    const authParams = (redirectUri: string) => ({
      client_id: 'quanty-agent',
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: 'openid profile',
      state: 'state-s',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });

    const callback = await authorize(base, authParams(SEARCH_REDIRECT), {
      identifier: 'quantsearch',
      redirectUri: SEARCH_REDIRECT,
    });
    expect(callback.searchParams.get('error')).toBeNull();
    expect(callback.searchParams.get('code')).toBeTruthy();

    const lookalikes = [
      'https://search.quantrinity.in',
      'https://search.quantrinity.in/callback',
      'https://search.quantrinity.in/?next=1',
      'https://search.quantrinity.in:8443/',
      'https://search.quantrinity.in.evil.test/',
      'https://evil.search.quantrinity.in/',
      'https://search.quantrinity.in@evil.test/',
      'http://search.quantrinity.in/',
    ];
    for (const uri of lookalikes) {
      const res = await fetch(`${base}/oidc/auth?${new URLSearchParams(authParams(uri)).toString()}`, {
        redirect: 'manual',
      });
      expect(res.status, uri).toBe(400);
      expect(res.headers.get('location'), uri).toBeNull();
    }
  }, 30_000);

  it('renders the interaction page as clean UTF-8 without double-encoded mojibake', async () => {
    const base = await startServer();
    const { challenge } = pkcePair();
    const { pageUrl, jar } = await startInteraction(base, publicAuthParams(challenge));
    const res = await fetch(pageUrl, { headers: { cookie: jar.header() } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('charset=utf-8');
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.includes(Buffer.from([0xc3, 0x82, 0xc2, 0xb7]))).toBe(false);
    expect(bytes.includes(Buffer.from([0xc3, 0x82]))).toBe(false);
    expect(bytes.includes(Buffer.from([0xc3, 0xa2, 0xe2, 0x82, 0xac]))).toBe(false);
    const html = bytes.toString('utf8');
    expect(html).toContain('qid-footer');
    expect(html).toContain('&middot;');
  }, 30_000);

  it('uses client_name on the login page and sends no body for HEAD', async () => {
    const named = {
      ...quantIdOptions,
      clients: quantIdOptions.clients.map((c) => (c.client_id === 'zing-web' ? { ...c, client_name: 'Quant <Zing>' } : c)),
    };
    const base = await startServer({ requireAuth: true, quantId: named });
    const { challenge } = pkcePair();
    const { pageUrl, jar } = await startInteraction(base, publicAuthParams(challenge));
    const page = await fetch(pageUrl, { headers: { cookie: jar.header() } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Quant &#60;Zing&#62;');
    const head = await fetch(pageUrl, { method: 'HEAD', headers: { cookie: jar.header() } });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  }, 30_000);

  it('returns 404 for /oidc when the flag is off', async () => {
    const unset = await startServer({ requireAuth: false });
    expect((await fetch(`${unset}/oidc/.well-known/openid-configuration`)).status).toBe(404);
    expect((await fetch(`${unset}/oidc`)).status).toBe(404);

    const disabled = await startServer({ requireAuth: false, quantId: { ...quantIdOptions, enabled: false } });
    expect((await fetch(`${disabled}/oidc/.well-known/openid-configuration`)).status).toBe(404);
  }, 30_000);
});

describe('Quant ID config and adapter', () => {
  it('refuses to start in production without issuer, keys and storage', () => {
    expect(() => resolveQuantIdConfig({}, { NODE_ENV: 'production' })).toThrow(/QUANTID_ISSUER is required/);
    expect(() =>
      resolveQuantIdConfig({ dev: true, clients: [{ client_id: 'pub', redirect_uris: [PUBLIC_REDIRECT], pkceExempt: true }] }, {}),
    ).toThrow(/public clients cannot be exempt from PKCE/);
    expect(resolveQuantIdConfig(undefined, {})).toBeNull();
  });

  it('refuses a client configured for the implicit grant', () => {
    expect(() =>
      resolveQuantIdConfig(
        { dev: true, clients: [{ client_id: 'imp', redirect_uris: [PUBLIC_REDIRECT], grant_types: ['implicit'] }] },
        {},
      ),
    ).toThrow(/client imp has unsupported grant_types/);
  });

  it('applies production rules unless dev mode is explicitly enabled (S2)', () => {
    // Unset, staging and test NODE_ENV are all strict.
    for (const env of [{}, { NODE_ENV: 'staging' }, { NODE_ENV: 'test' }, { NODE_ENV: 'development' }]) {
      expect(() => resolveQuantIdConfig({}, env)).toThrow(/QUANTID_ISSUER is required.*QUANTID_DEV=1/);
    }
    expect(() => resolveQuantIdConfig({}, { NODE_ENV: 'staging' })).toThrow(/QUANTID_KEY_SECRET is required/);
    expect(() => resolveQuantIdConfig({ issuer: 'http://id.test/oidc' }, {})).toThrow(/must use https/);

    expect(resolveQuantIdConfig({ dev: true }, {})?.production).toBe(false);
    expect(resolveQuantIdConfig({}, { QUANTID_DEV: '1' })?.production).toBe(false);
    expect(() => resolveQuantIdConfig({}, { QUANTID_DEV: '1', NODE_ENV: 'production' })).toThrow(
      /QUANTID_DEV cannot be enabled when NODE_ENV=production/,
    );
  });

  it('accepts a complete production config and enforces proxy and redirect rules', () => {
    const base = {
      issuer: 'https://id.quantmail.in/oidc',
      dbPath: '/var/lib/quant-id/quant-id.sqlite',
      keySecret: KEY_SECRET,
      cookieKeys: [KEY_SECRET],
    };
    expect(() => resolveQuantIdConfig(base, { NODE_ENV: 'production' })).toThrow(/QUANTID_TRUST_PROXY must be set/);
    const ok = resolveQuantIdConfig({ ...base, trustProxy: true }, { NODE_ENV: 'production' });
    expect(ok?.production).toBe(true);
    expect(ok?.issuer).toBe('https://id.quantmail.in/oidc');

    const withRedirect = (uri: string) =>
      resolveQuantIdConfig(
        { ...base, trustProxy: true, clients: [{ client_id: 'app', redirect_uris: [uri], token_endpoint_auth_method: 'none' }] },
        { NODE_ENV: 'production' },
      );
    expect(() => withRedirect('http://client.test/cb')).toThrow(/http redirect_uri that is not loopback/);
    expect(withRedirect('http://127.0.0.1:8123/cb')?.clients).toHaveLength(1);
    expect(withRedirect('in.quantmail.app:/oauth')?.clients).toHaveLength(1);
  });

  it('fails startup when a confidential client secret is missing or short (S3)', () => {
    const client = {
      client_id: 'quantgit',
      secretEnv: 'QUANTID_TEST_GITEA_SECRET',
      redirect_uris: [GITEA_REDIRECT],
      token_endpoint_auth_method: 'client_secret_basic' as const,
    };
    expect(() => resolveQuantIdConfig({ dev: true, clients: [client] }, {})).toThrow(
      /client quantgit: QUANTID_TEST_GITEA_SECRET is not set/,
    );
    expect(() => resolveQuantIdConfig({ dev: true, clients: [client] }, { QUANTID_TEST_GITEA_SECRET: 'short' })).toThrow(
      /secret must be at least 32 characters/,
    );
    const ok = resolveQuantIdConfig({ dev: true, clients: [client] }, { QUANTID_TEST_GITEA_SECRET: GITEA_SECRET });
    expect(ok?.clients[0]?.clientSecret).toBe(GITEA_SECRET);
    expect(ok?.clients[0]?.clientName).toBe('quantgit');
  });

  it('revokes every row of an account and leaves other accounts alone', () => {
    const db = openQuantIdDatabase(':memory:');
    createQuantIdAdapterClass(db);
    const insert = db.prepare('INSERT INTO oidc_models (model, id, payload, grant_id) VALUES (?, ?, ?, ?)');
    insert.run('Grant', 'g-a', JSON.stringify({ accountId: 'usr_a', clientId: 'c' }), null);
    insert.run('RefreshToken', 'rt-a', JSON.stringify({ accountId: 'usr_a', grantId: 'g-a' }), 'g-a');
    insert.run('AccessToken', 'at-a', JSON.stringify({ grantId: 'g-a' }), 'g-a');
    insert.run('Session', 's-a', JSON.stringify({ accountId: 'usr_a' }), null);
    insert.run('Interaction', 'i-a', JSON.stringify({ result: { login: { accountId: 'usr_a' } } }), null);
    insert.run('Grant', 'g-b', JSON.stringify({ accountId: 'usr_b', clientId: 'c' }), null);
    insert.run('Session', 's-b', JSON.stringify({ accountId: 'usr_b' }), null);

    expect(revokeAccountEverywhere(db, 'usr_a')).toBe(5);
    const left = (db.prepare('SELECT id FROM oidc_models ORDER BY id').all() as { id: string }[]).map((r) => r.id);
    expect(left).toEqual(['g-b', 's-b']);
    db.close();
  });

  it('flags a second consume of a single-use model', async () => {
    const db = openQuantIdDatabase(':memory:');
    const consumed: string[] = [];
    const Adapter = createQuantIdAdapterClass(db, {
      onConsumed(model, id) {
        consumed.push(`${model}:${id}`);
      },
    });
    const codes = new Adapter('AuthorizationCode');
    await codes.upsert('code-1', { grantId: 'grant-1' }, 60);
    await codes.consume('code-1');
    expect(consumed).toEqual([]);
    expect((await codes.find('code-1'))?.consumed).toBeTypeOf('number');
    await codes.consume('code-1');
    expect(consumed).toEqual(['AuthorizationCode:code-1']);

    await codes.revokeByGrantId('grant-1');
    expect(await codes.find('code-1')).toBeUndefined();
    db.close();
  });
});
