import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  createQuantMailServer,
  type QuantMailServerDeps,
  type QuantMailServerInstance,
} from '../src/index.js';
import { createAuthSecurity } from '../src/auth-security.js';
import { AuthSecurityStore } from '../src/auth-security-store.js';
import { toBase64url } from '../src/webauthn.js';

const PASSWORD = 'Correct-Horse-Battery-Staple-2026';
const ZING = 'https://zing.quantmail.in';
const PUBLIC_REDIRECT = 'https://client.test/cb';
const KEY_SECRET = 'test-only-quant-id-key-secret-not-real-0001';

const quantIdOptions = {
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
      scope: 'openid zing.read',
    },
  ],
};

const activeServers: QuantMailServerInstance[] = [];
const stores: AuthSecurityStore[] = [];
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
  while (stores.length > 0) {
    stores.pop()?.close();
  }
});

async function startServer(deps: QuantMailServerDeps = { requireAuth: true, quantId: quantIdOptions }): Promise<{ url: string; port: string }> {
  const app = createQuantMailServer(deps);
  activeServers.push(app);
  const { url } = await app.listen(0, '127.0.0.1');
  const parsed = new URL(url);
  return { url, port: parsed.port };
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  store(res: Response): void {
    const headers = res.headers as Headers & { getSetCookie?: () => string[] };
    const list = headers.getSetCookie ? headers.getSetCookie() : [];
    for (const raw of list) {
      const pair = raw.split(';', 1)[0] ?? '';
      const eq = pair.indexOf('=');
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }

  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;

function cborHead(major: number, value: number): number[] {
  if (value < 24) return [(major << 5) | value];
  if (value < 0x100) return [(major << 5) | 24, value];
  return [(major << 5) | 25, value >> 8, value & 0xff];
}

function encodeCbor(value: Cbor): Uint8Array {
  const out: number[] = [];
  const write = (v: Cbor): void => {
    if (typeof v === 'number') out.push(...(v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v)));
    else if (typeof v === 'string') {
      const bytes = Buffer.from(v, 'utf8');
      out.push(...cborHead(3, bytes.length), ...bytes);
    } else if (v instanceof Uint8Array) out.push(...cborHead(2, v.length), ...v);
    else {
      out.push(...cborHead(5, v.size));
      for (const [k, item] of v) {
        write(k);
        write(item);
      }
    }
  };
  write(value);
  return Uint8Array.from(out);
}

const sha256 = (data: Uint8Array | string): Buffer => createHash('sha256').update(data).digest();

class FakeAuthenticator {
  readonly credentialId = toBase64url(Uint8Array.from({ length: 16 }, (_, i) => 150 + i));
  private readonly privateKey: KeyObject;
  private readonly cose: Uint8Array;
  private counter = 0;

  constructor(private readonly rpId: string, private readonly defaultOrigin: string) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    this.privateKey = privateKey;
    this.cose = encodeCbor(
      new Map<number, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, 'base64url')],
        [-3, Buffer.from(jwk.y!, 'base64url')],
      ]),
    );
  }

  private authData(flags: number, attested: boolean): Buffer {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const parts: Uint8Array[] = [sha256(this.rpId), Uint8Array.of(flags), count];
    if (attested) {
      const rawId = Buffer.from(this.credentialId, 'base64url');
      const len = Buffer.alloc(2);
      len.writeUInt16BE(rawId.length);
      parts.push(new Uint8Array(16), len, rawId, this.cose);
    }
    return Buffer.concat(parts);
  }

  private clientData(type: string, challenge: string, origin: string): string {
    return toBase64url(Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false })));
  }

  create(challenge: string, origin = this.defaultOrigin): Record<string, unknown> {
    const attestationObject = encodeCbor(
      new Map<string, Cbor>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', this.authData(0x01 | 0x04 | 0x08 | 0x10 | 0x40, true)],
      ]),
    );
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      response: {
        clientDataJSON: this.clientData('webauthn.create', challenge, origin),
        attestationObject: toBase64url(attestationObject),
        transports: ['internal', 'hybrid'],
      },
    };
  }

  get(challenge: string, userHandle: string, origin = this.defaultOrigin): Record<string, unknown> {
    this.counter += 1;
    const auth = this.authData(0x01 | 0x04 | 0x08 | 0x10, false);
    const clientDataJSON = this.clientData('webauthn.get', challenge, origin);
    const signature = sign('sha256', Buffer.concat([auth, sha256(Buffer.from(clientDataJSON, 'base64url'))]), {
      key: this.privateKey,
      dsaEncoding: 'der',
    });
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      response: {
        clientDataJSON,
        authenticatorData: toBase64url(auth),
        signature: toBase64url(signature),
        userHandle,
      },
    };
  }
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function signup(base: string, handle: string): Promise<{ token: string; userId: string }> {
  const email = `${handle}@example.com`;
  const startRes = await fetch(`${base}/v1/auth/signup/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const start = (await startRes.json()) as { code: string };
  const verifyRes = await fetch(`${base}/v1/auth/signup/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, code: start.code }),
  });
  const verify = (await verifyRes.json()) as { verificationToken: string };
  const finishRes = await fetch(`${base}/v1/auth/signup/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ verificationToken: verify.verificationToken, handle, password: PASSWORD, displayName: handle }),
  });
  expect(finishRes.status).toBe(200);
  const finish = (await finishRes.json()) as { token: string; user: { id: string } };
  return { token: finish.token, userId: finish.user.id };
}

describe('Quant ID passkey interaction & Obsidian Dark UI', () => {
  it('serves /oidc/passkey.js with strict script headers and renders Obsidian Dark interaction UI', async () => {
    const { url } = await startServer();

    const scriptRes = await fetch(`${url}/oidc/passkey.js`);
    expect(scriptRes.status).toBe(200);
    expect(scriptRes.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    expect(scriptRes.headers.get('x-content-type-options')).toBe('nosniff');
    const scriptBody = await scriptRes.text();
    expect(scriptBody).toContain('navigator.credentials.get');
    expect(scriptBody).toContain('data-quantid="passkey-button"');

    const headRes = await fetch(`${url}/oidc/passkey.js`, { method: 'HEAD' });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe('');

    const badMethodRes = await fetch(`${url}/oidc/passkey.js`, { method: 'POST' });
    expect(badMethodRes.status).toBe(405);

    const { challenge } = pkcePair();
    const authRes = await fetch(
      `${url}/oidc/auth?${new URLSearchParams({
        client_id: 'zing-web',
        response_type: 'code',
        redirect_uri: PUBLIC_REDIRECT,
        scope: 'openid zing.read',
        resource: ZING,
        state: 'ui-check',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString()}`,
      { redirect: 'manual' },
    );
    expect(authRes.status).toBe(303);
    const jar = new CookieJar();
    jar.store(authRes);
    const interactionUrl = new URL(authRes.headers.get('location') ?? '', url).href;

    const pageRes = await fetch(interactionUrl, { headers: { cookie: jar.header() } });
    expect(pageRes.status).toBe(200);
    const csp = pageRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");

    const html = await pageRes.text();
    expect(html).toContain('background:#0B0D12');
    expect(html).toContain('background:#141821');
    expect(html).toContain('#3B82F6');
    expect(html).toContain('data-quantid="login-form"');
    expect(html).toContain('data-quantid="passkey-button"');
    expect(html).toContain('data-quantid="passkey-form"');
    expect(html).toContain('Continue with Passkey');
    expect(html).toContain('<script src="/oidc/passkey.js" defer></script>');
    expect(html).toContain('id="identifier"');
    expect(html).toContain('id="password"');
  }, 30_000);

  it('completes OIDC login -> consent -> token exchange using a registered passkey', async () => {
    const { port } = await startServer();
    const base = `http://localhost:${port}`;
    const origin = base;
    const { token, userId } = await signup(base, 'passkeyuser');
    const auth = new FakeAuthenticator('localhost', origin);

    const regOpts = (await (
      await fetch(`${base}/v1/auth/passkeys/register/options`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, origin, 'content-type': 'application/json' },
        body: '{}',
      })
    ).json()) as {
      challengeId: string;
      publicKey: { challenge: string; user: { id: string } };
    };
    const regVerify = await fetch(`${base}/v1/auth/passkeys/register/verify`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        challengeId: regOpts.challengeId,
        credential: auth.create(regOpts.publicKey.challenge),
      }),
    });
    expect(regVerify.status).toBe(200);

    const { verifier, challenge } = pkcePair();
    const authRes = await fetch(
      `${base}/oidc/auth?${new URLSearchParams({
        client_id: 'zing-web',
        response_type: 'code',
        redirect_uri: PUBLIC_REDIRECT,
        scope: 'openid zing.read',
        resource: ZING,
        state: 'pk-1',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString()}`,
      { redirect: 'manual' },
    );
    const jar = new CookieJar();
    jar.store(authRes);
    const interactionUrl = new URL(authRes.headers.get('location') ?? '', base).href;

    const getLogin = await fetch(interactionUrl, { headers: { cookie: jar.header() } });
    expect(getLogin.status).toBe(200);
    jar.store(getLogin);

    // Cross-origin passkey options request is rejected with 403.
    const evilOpts = await fetch(`${interactionUrl}/passkey/options`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', cookie: jar.header() },
    });
    expect(evilOpts.status).toBe(403);

    // Same-origin passkey options request succeeds.
    const pkOptsRes = await fetch(`${interactionUrl}/passkey/options`, {
      method: 'POST',
      headers: { origin, cookie: jar.header(), accept: 'application/json' },
    });
    expect(pkOptsRes.status).toBe(200);
    const pkOpts = (await pkOptsRes.json()) as {
      challengeId: string;
      publicKey: { challenge: string; rpId: string; userVerification: string; allowCredentials: unknown[] };
    };
    expect(pkOpts.publicKey.rpId).toBe('localhost');
    expect(pkOpts.publicKey.userVerification).toBe('required');
    expect(pkOpts.publicKey.allowCredentials).toEqual([]);

    const assertion = auth.get(pkOpts.publicKey.challenge, regOpts.publicKey.user.id);
    const submitRes = await fetch(`${interactionUrl}/passkey`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        origin,
        cookie: jar.header(),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        challengeId: pkOpts.challengeId,
        credentialJson: JSON.stringify(assertion),
      }).toString(),
    });
    expect(submitRes.status).toBe(303);
    jar.store(submitRes);

    // Replaying the consumed challenge fails cleanly with login-error on the login page.
    const replayRes = await fetch(`${interactionUrl}/passkey`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        origin,
        cookie: jar.header(),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        challengeId: pkOpts.challengeId,
        credentialJson: JSON.stringify(assertion),
      }).toString(),
    });
    expect(replayRes.status).toBe(401);
    expect(await replayRes.text()).toContain('data-quantid="login-error"');

    // Resume OIDC authorization flow -> Obsidian Dark consent page -> allow -> exchange code.
    const resumeAuth = await fetch(new URL(submitRes.headers.get('location') ?? '', base).href, {
      redirect: 'manual',
      headers: { cookie: jar.header() },
    });
    jar.store(resumeAuth);
    const consentUrl = new URL(resumeAuth.headers.get('location') ?? '', base).href;
    const consentHtml = await (await fetch(consentUrl, { headers: { cookie: jar.header() } })).text();
    expect(consentHtml).toContain('data-quantid="consent-form"');
    expect(consentHtml).toContain('background:#0B0D12');

    const confirmRes = await fetch(`${consentUrl}/confirm`, {
      method: 'POST',
      redirect: 'manual',
      headers: { origin, cookie: jar.header(), 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
    });
    expect(confirmRes.status).toBe(303);
    jar.store(confirmRes);

    const callbackRes = await fetch(new URL(confirmRes.headers.get('location') ?? '', base).href, {
      redirect: 'manual',
      headers: { cookie: jar.header() },
    });
    const callbackUrl = new URL(callbackRes.headers.get('location') ?? '');
    expect(callbackUrl.href.startsWith(PUBLIC_REDIRECT)).toBe(true);
    const code = callbackUrl.searchParams.get('code');
    expect(code).toBeTruthy();

    const tokenRes = await fetch(`${base}/oidc/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'zing-web',
        code: code!,
        redirect_uri: PUBLIC_REDIRECT,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as { id_token: string };
    const idPayload = JSON.parse(Buffer.from(tokens.id_token.split('.')[1]!, 'base64url').toString('utf8')) as { sub: string };
    expect(idPayload.sub).toBe(userId);
  }, 30_000);

  it('verifies passkeys registered on quantmail.in (rpId: quantmail.in) on https://id.quantmail.in', async () => {
    const store = new AuthSecurityStore();
    stores.push(store);
    const users = new Map<string, { id: string; email: string; handle: string; displayName: string }>([
      ['user-prod-1', { id: 'user-prod-1', email: 'alice@quantmail.in', handle: 'alice', displayName: 'Alice' }],
    ]);

    let regChallenge = '';
    const authSecurity = createAuthSecurity({
      store,
      secret: 'test-only-cross-subdomain-secret-0001',
      getUserById: (id) => users.get(id) ?? null,
      getUserByEmail: () => null,
      getUserByHandle: () => null,
      setPassword: () => {},
      issueLogin: (u) => ({ token: `tok.${u.id}`, body: { token: `tok.${u.id}` } }),
      sendMail: async () => {},
      mailFrom: 'no-reply@quantmail.in',
      clientKey: () => '203.0.113.10',
      readBody: async () => ({}),
      sendJson: (_res, _status, payload) => {
        const rec = payload as { publicKey?: { challenge?: string } };
        if (rec.publicKey?.challenge) regChallenge = rec.publicKey.challenge;
      },
      sendNoContent: () => {},
      webauthn: {
        origins: ['https://quantmail.in'],
        rpId: 'quantmail.in',
        allowLocalhost: false,
      },
    });

    const userHandle = store.getOrCreateUserHandle('user-prod-1', () => toBase64url(randomBytes(32)));
    const authenticator = new FakeAuthenticator('quantmail.in', 'https://quantmail.in');
    // Seed a passkey registered on https://quantmail.in with rpId: "quantmail.in".
    store.putChallenge({
      id: 'reg-1',
      kind: 'register',
      challenge: 'seed-challenge',
      ownerId: 'user-prod-1',
      origin: 'https://quantmail.in',
      rpId: 'quantmail.in',
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    });
    const createdPasskey = authenticator.create('seed-challenge', 'https://quantmail.in');
    expect(regChallenge).toBe('');

    const regReq = {
      headers: { origin: 'https://quantmail.in', host: 'quantmail.in' },
      socket: { remoteAddress: '127.0.0.1' },
    } as never;
    const dummyRes = { setHeader: () => {}, statusCode: 200, end: () => {} } as never;

    const regAuthSecurity = createAuthSecurity({
      store,
      secret: 'test-only-cross-subdomain-secret-0001',
      getUserById: (id) => users.get(id) ?? null,
      getUserByEmail: () => null,
      getUserByHandle: () => null,
      setPassword: () => {},
      issueLogin: (u) => ({ token: `tok.${u.id}`, body: { token: `tok.${u.id}` } }),
      sendMail: async () => {},
      mailFrom: 'no-reply@quantmail.in',
      clientKey: () => '203.0.113.10',
      readBody: async () => ({ challengeId: 'reg-1', credential: createdPasskey }),
      sendJson: () => {},
      sendNoContent: () => {},
      webauthn: { origins: ['https://quantmail.in'], rpId: 'quantmail.in', allowLocalhost: false },
    });
    await regAuthSecurity.handle({
      method: 'POST',
      pathname: '/v1/auth/passkeys/register/verify',
      req: regReq,
      res: dummyRes,
      ownerId: 'user-prod-1',
      apiKey: false,
      sessionToken: 'tok',
    });

    // Now trigger QuantID options + verify from https://id.quantmail.in (passkey signed for rpId "quantmail.in").
    const quantIdReq = {
      headers: { origin: 'https://id.quantmail.in', host: 'id.quantmail.in' },
      socket: { remoteAddress: '127.0.0.1' },
    } as never;
    const opts = authSecurity.createPasskeyLoginOptions(quantIdReq, 'https://id.quantmail.in');
    expect(opts.ok).toBe(true);
    if (!opts.ok) throw new Error('expected ok');
    expect(opts.data.publicKey.rpId).toBe('quantmail.in');

    const assertion = authenticator.get(opts.data.publicKey.challenge, userHandle, 'https://id.quantmail.in');
    const verified = authSecurity.verifyPasskeyLogin(quantIdReq, opts.data.challengeId, assertion, 'https://id.quantmail.in');
    expect(verified).toEqual({
      ok: true,
      user: { id: 'user-prod-1', email: 'alice@quantmail.in', handle: 'alice', displayName: 'Alice' },
    });

    // Rejects mismatched attacker origin even if Host matches id.quantmail.in.
    const evilReq = {
      headers: { origin: 'https://evil.example', host: 'id.quantmail.in' },
      socket: { remoteAddress: '127.0.0.1' },
    } as never;
    const rejected = authSecurity.createPasskeyLoginOptions(evilReq, 'https://id.quantmail.in');
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.status).toBe(400);
  });
});
