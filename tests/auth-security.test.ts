import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryMoxClient, createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';
import { isSessionRevokedInStore } from '../src/auth-security.js';
import { AuthSecurityStore } from '../src/auth-security-store.js';
import { toBase64url } from '../src/webauthn.js';

const AUTH_SECRET = 'test-auth-secret-1234567890123456';
const PASSWORD = 'Correct-Horse-Battery-Staple-2026';
const ORIGIN = 'http://localhost:5173';
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

interface Harness {
  url: string;
  mox: InMemoryMoxClient;
  app: QuantMailServerInstance;
}

interface LoginBody {
  token: string;
  user: { id: string; email: string; handle: string };
}

interface ErrorBody {
  error: { code: string; message: string; retryAfterSeconds?: number };
}

interface ForgotBody {
  ok: boolean;
  expiresInMinutes: number;
  resetId: string;
}

const servers: QuantMailServerInstance[] = [];
const securityStores: AuthSecurityStore[] = [];

afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.close();
  while (securityStores.length > 0) securityStores.pop()?.close();
});

async function start(): Promise<Harness> {
  const mox = new InMemoryMoxClient();
  const app = createQuantMailServer({ authSecret: AUTH_SECRET, moxClient: mox });
  servers.push(app);
  const { url } = await app.listen(0, '127.0.0.1');
  return { url, mox, app };
}

function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

async function signUp(url: string, handle: string): Promise<LoginBody> {
  const email = `${handle}.owner@example.com`;
  const startBody = (await (await post(`${url}/v1/auth/signup/start`, { email })).json()) as { code: string };
  const verifyBody = (await (await post(`${url}/v1/auth/signup/verify`, { email, code: startBody.code })).json()) as {
    verificationToken: string;
  };
  const res = await post(`${url}/v1/auth/signup/complete`, {
    verificationToken: verifyBody.verificationToken,
    handle,
    displayName: handle,
    password: PASSWORD,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as LoginBody;
}

async function login(url: string, identifier: string, password: string, headers: Record<string, string> = {}): Promise<Response> {
  return post(`${url}/v1/auth/login`, { identifier, password }, headers);
}

function resetCodeFrom(mox: InMemoryMoxClient): string {
  const mail = mox.deliveries.filter((d) => d.request.subject === 'Your QuantMail password reset code').at(-1);
  const code = /\b(\d{6})\b/.exec(mail?.request.text ?? '')?.[1];
  if (!code) throw new Error('no reset email captured');
  return code;
}

/** The reset email is sent without awaiting, so give the microtask a turn. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

function createSecurityStore(): AuthSecurityStore {
  const store = new AuthSecurityStore();
  securityStores.push(store);
  return store;
}

/** Encodes claims for the revocation helper, whose input has already passed signature verification. */
function tokenWithClaims(claims: { ownerId?: string; jti?: string; iat?: number; exp?: number }): string {
  return `${Buffer.from(JSON.stringify(claims)).toString('base64url')}.test-signature`;
}

function registerSession(store: AuthSecurityStore, id: string, ownerId: string, createdAt: number): void {
  store.recordSession({ id, ownerId, createdAt, expiresAt: createdAt + 3600, userAgent: null, clientLabel: null });
}

// ---------------------------------------------------------------------------
// Fake ES256 platform authenticator
// ---------------------------------------------------------------------------

type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;

function head(major: number, value: number): number[] {
  if (value < 24) return [(major << 5) | value];
  if (value < 0x100) return [(major << 5) | 24, value];
  return [(major << 5) | 25, value >> 8, value & 0xff];
}

function cbor(value: Cbor): Uint8Array {
  const out: number[] = [];
  const write = (v: Cbor): void => {
    if (typeof v === 'number') out.push(...(v >= 0 ? head(0, v) : head(1, -1 - v)));
    else if (typeof v === 'string') {
      const bytes = Buffer.from(v, 'utf8');
      out.push(...head(3, bytes.length), ...bytes);
    } else if (v instanceof Uint8Array) out.push(...head(2, v.length), ...v);
    else {
      out.push(...head(5, v.size));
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
  readonly credentialId = toBase64url(Uint8Array.from({ length: 16 }, (_, i) => 200 - i));
  private readonly privateKey: KeyObject;
  private readonly cose: Uint8Array;
  private counter = 0;

  constructor(private readonly rpId = 'localhost') {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    this.privateKey = privateKey;
    this.cose = cbor(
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

  create(challenge: string, origin = ORIGIN): Record<string, unknown> {
    // UP | UV | BE | BS | AT
    const attestationObject = cbor(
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

  get(challenge: string, userHandle: string, origin = ORIGIN): Record<string, unknown> {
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('password reset', () => {
  it('emails a code, resets the password and signs out every old session', async () => {
    const { url, mox } = await start();
    const account = await signUp(url, 'rosa');

    const unknown = await post(`${url}/v1/auth/password/forgot`, { identifier: 'nobody-here@example.com' });
    const known = await post(`${url}/v1/auth/password/forgot`, { identifier: '@Rosa' });
    expect(unknown.status).toBe(200);
    expect(known.status).toBe(200);
    // Same shape whether or not the account exists, and the code is never in the response.
    const knownBody = (await known.json()) as ForgotBody;
    const unknownBody = (await unknown.json()) as ForgotBody;
    expect(Object.keys(unknownBody).sort()).toEqual(Object.keys(knownBody).sort());
    expect(knownBody).toMatchObject({ ok: true, expiresInMinutes: 15 });
    expect(knownBody.resetId).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(unknownBody.resetId).toMatch(/^[A-Za-z0-9_-]{24}$/);
    const { resetId } = knownBody;

    await flush();
    const code = resetCodeFrom(mox);
    const mail = mox.deliveries.at(-1)!.request;
    expect(mail.to).toEqual([account.user.email]);
    expect(JSON.stringify(knownBody)).not.toContain(code);

    const wrong = await post(`${url}/v1/auth/password/reset`, {
      identifier: 'rosa',
      resetId,
      code: code === '000000' ? '111111' : '000000',
      newPassword: 'a-brand-new-password',
    });
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as ErrorBody).error.code).toBe('INVALID_CODE');

    const weak = await post(`${url}/v1/auth/password/reset`, { identifier: 'rosa', resetId, code, newPassword: 'short' });
    expect(((await weak.json()) as ErrorBody).error.code).toBe('WEAK_PASSWORD');

    // The right code without its request id does not work.
    const noId = await post(`${url}/v1/auth/password/reset`, { identifier: 'rosa', code, newPassword: 'a-brand-new-password' });
    expect(((await noId.json()) as ErrorBody).error.code).toBe('INVALID_CODE');

    const reset = await post(`${url}/v1/auth/password/reset`, { identifier: 'rosa', resetId, code, newPassword: 'a-brand-new-password' });
    expect(reset.status).toBe(200);
    const resetBody = (await reset.json()) as LoginBody;
    expect(resetBody.user.id).toBe(account.user.id);

    // The signup token is dead, the new one works.
    expect((await fetch(`${url}/v1/auth/me`, { headers: bearer(account.token) })).status).toBe(401);
    expect((await fetch(`${url}/v1/auth/me`, { headers: bearer(resetBody.token) })).status).toBe(200);

    // The code is single use, and only the new password signs in.
    const reuse = await post(`${url}/v1/auth/password/reset`, { identifier: 'rosa', resetId, code, newPassword: 'another-password-1' });
    expect(((await reuse.json()) as ErrorBody).error.code).toBe('INVALID_CODE');
    expect((await login(url, 'rosa', PASSWORD)).status).toBe(401);
    expect((await login(url, 'rosa', 'a-brand-new-password')).status).toBe(200);
  });

  it('burns the code after five wrong guesses on its own request', async () => {
    const { url, mox } = await start();
    await signUp(url, 'tomas');
    const { resetId } = (await (await post(`${url}/v1/auth/password/forgot`, { identifier: 'tomas' })).json()) as ForgotBody;
    await flush();
    const code = resetCodeFrom(mox);
    const wrongCode = code === '123456' ? '654321' : '123456';
    for (let i = 0; i < 5; i += 1) {
      await post(`${url}/v1/auth/password/reset`, { identifier: 'tomas', resetId, code: wrongCode, newPassword: 'new-password-1' });
    }
    const late = await post(`${url}/v1/auth/password/reset`, { identifier: 'tomas', resetId, code, newPassword: 'new-password-1' });
    expect(((await late.json()) as ErrorBody).error.code).toBe('INVALID_CODE');
  });

  it("a stranger's guesses and requests cannot burn the owner's code", async () => {
    const { url, mox } = await start();
    await signUp(url, 'una');
    const { resetId } = (await (await post(`${url}/v1/auth/password/forgot`, { identifier: 'una' })).json()) as ForgotBody;
    await flush();
    const code = resetCodeFrom(mox);
    const wrongCode = code === '123456' ? '654321' : '123456';

    // The attacker asks for their own code (they never see it) and guesses against it,
    // and also guesses with made-up request ids and with no request id at all.
    const attacker = { 'x-forwarded-for': '203.0.113.9' };
    const own = (await (await post(`${url}/v1/auth/password/forgot`, { identifier: 'una' }, attacker)).json()) as ForgotBody;
    for (const id of [own.resetId, 'A'.repeat(24), undefined]) {
      for (let i = 0; i < 5; i += 1) {
        await post(`${url}/v1/auth/password/reset`, { identifier: 'una', resetId: id, code: wrongCode, newPassword: 'evil-password-1' }, attacker);
      }
    }

    // The owner's first code still works.
    const reset = await post(`${url}/v1/auth/password/reset`, { identifier: 'una', resetId, code, newPassword: 'new-password-1' });
    expect(reset.status).toBe(200);
    expect((await login(url, 'una', 'new-password-1')).status).toBe(200);
  });

  it('rejects a request id used with another account', async () => {
    const { url, mox } = await start();
    await signUp(url, 'vera');
    await signUp(url, 'walt');
    const { resetId } = (await (await post(`${url}/v1/auth/password/forgot`, { identifier: 'vera' })).json()) as ForgotBody;
    await flush();
    const code = resetCodeFrom(mox);
    const swapped = await post(`${url}/v1/auth/password/reset`, { identifier: 'walt', resetId, code, newPassword: 'new-password-1' });
    expect(((await swapped.json()) as ErrorBody).error.code).toBe('INVALID_CODE');
    expect((await login(url, 'walt', PASSWORD)).status).toBe(200);
  });

  it('a successful reset cancels every other outstanding code', async () => {
    const { url, mox } = await start();
    await signUp(url, 'xena');
    const first = (await (await post(`${url}/v1/auth/password/forgot`, { identifier: 'xena' })).json()) as ForgotBody;
    await flush();
    const firstCode = resetCodeFrom(mox);
    const second = (await (await post(`${url}/v1/auth/password/forgot`, { identifier: 'xena' })).json()) as ForgotBody;
    await flush();
    const secondCode = resetCodeFrom(mox);

    const ok = await post(`${url}/v1/auth/password/reset`, { identifier: 'xena', resetId: second.resetId, code: secondCode, newPassword: 'new-password-1' });
    expect(ok.status).toBe(200);
    const stale = await post(`${url}/v1/auth/password/reset`, { identifier: 'xena', resetId: first.resetId, code: firstCode, newPassword: 'new-password-2' });
    expect(((await stale.json()) as ErrorBody).error.code).toBe('INVALID_CODE');
  });

  it('limits reset emails per account', async () => {
    const { url, mox } = await start();
    await signUp(url, 'ivy');
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await post(`${url}/v1/auth/password/forgot`, { identifier: 'ivy' })).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    await flush();
    expect(mox.deliveries.filter((d) => d.request.subject.includes('password reset')).length).toBe(3);
  });

  it("one client spamming an account's reset does not block the owner", async () => {
    const { url, mox } = await start();
    await signUp(url, 'yuri');
    const attacker = { 'x-forwarded-for': '198.51.100.7' };
    const statuses: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      statuses.push((await post(`${url}/v1/auth/password/forgot`, { identifier: 'yuri' }, attacker)).status);
    }
    expect(statuses.filter((s) => s === 200).length).toBe(3);

    const owner = await post(`${url}/v1/auth/password/forgot`, { identifier: 'yuri' });
    expect(owner.status).toBe(200);
    const { resetId } = (await owner.json()) as ForgotBody;
    await flush();
    const reset = await post(`${url}/v1/auth/password/reset`, { identifier: 'yuri', resetId, code: resetCodeFrom(mox), newPassword: 'new-password-1' });
    expect(reset.status).toBe(200);
  });
});

describe('sign-in throttling', () => {
  it('locks an identifier after ten failures, for real and unknown accounts alike', async () => {
    const { url } = await start();
    await signUp(url, 'nora');

    for (let i = 0; i < 10; i += 1) expect((await login(url, 'nora', 'wrong-password')).status).toBe(401);
    const locked = await login(url, 'nora@quantmail.in', PASSWORD);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
    const body = (await locked.json()) as ErrorBody;
    expect(body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect(body.error.retryAfterSeconds).toBeGreaterThan(0);

    const other = { 'x-forwarded-for': '203.0.113.9' };
    for (let i = 0; i < 10; i += 1) await login(url, 'ghost-account', 'wrong-password', other);
    expect((await login(url, 'ghost-account', 'wrong-password', other)).status).toBe(429);
  }, 30_000);
});

describe('sessions', () => {
  it('lists, revokes and signs out sessions', async () => {
    const { url, app } = await start();
    const signup = await signUp(url, 'mira');
    const webRes = await login(url, 'mira', PASSWORD, { 'user-agent': CHROME_UA, 'x-quantmail-client': 'QuantMail web' });
    const web = (await webRes.json()) as LoginBody;
    const phone = (await (await login(url, 'mira', PASSWORD, { 'user-agent': 'okhttp/4.12', 'x-quantmail-client': 'QuantMail for Android' })).json()) as LoginBody;

    const listRes = await fetch(`${url}/v1/auth/sessions`, { headers: bearer(web.token) });
    expect(listRes.status).toBe(200);
    const { sessions } = (await listRes.json()) as {
      sessions: Array<{ id: string; deviceLabel: string; current: boolean; createdAt: string }>;
    };
    expect(sessions).toHaveLength(3);
    expect(sessions[0]).toMatchObject({ current: true, deviceLabel: 'Chrome on Windows' });
    expect(sessions.map((s) => s.deviceLabel)).toContain('QuantMail for Android');
    expect(Number.isNaN(Date.parse(sessions[0]!.createdAt))).toBe(false);

    // Revoke the phone session by id.
    const phoneSession = sessions.find((s) => s.deviceLabel === 'QuantMail for Android')!;
    expect((await fetch(`${url}/v1/auth/sessions/${phoneSession.id}`, { method: 'DELETE', headers: bearer(web.token) })).status).toBe(204);
    expect((await fetch(`${url}/v1/auth/me`, { headers: bearer(phone.token) })).status).toBe(401);
    expect((await fetch(`${url}/v1/auth/sessions/${phoneSession.id}`, { method: 'DELETE', headers: bearer(web.token) })).status).toBe(404);

    // Revoke every other session; the caller stays signed in.
    const others = await post(`${url}/v1/auth/sessions/revoke-others`, {}, bearer(web.token));
    expect(await others.json()).toEqual({ revoked: 1 });
    expect((await fetch(`${url}/v1/auth/me`, { headers: bearer(signup.token) })).status).toBe(401);
    expect((await fetch(`${url}/v1/auth/me`, { headers: bearer(web.token) })).status).toBe(200);

    // API keys cannot manage sessions.
    const apiKey = app.developerApi.createApiKey(web.user.id, { name: 'test key' }).token;
    expect((await fetch(`${url}/v1/auth/sessions`, { headers: bearer(apiKey) })).status).toBe(401);

    // Sign out everywhere ends the current session too.
    expect((await post(`${url}/v1/auth/sign-out-everywhere`, {}, bearer(web.token))).status).toBe(200);
    expect((await fetch(`${url}/v1/auth/me`, { headers: bearer(web.token) })).status).toBe(401);
    expect((await fetch(`${url}/v1/auth/sessions`, { headers: bearer(web.token) })).status).toBe(401);
  });

  it('removes a session on logout and rejects other owners', async () => {
    const { url } = await start();
    const a = await signUp(url, 'lena');
    const b = await signUp(url, 'omar');
    const bSessions = (await (await fetch(`${url}/v1/auth/sessions`, { headers: bearer(b.token) })).json()) as {
      sessions: Array<{ id: string }>;
    };
    // Lena cannot revoke Omar's session.
    const cross = await fetch(`${url}/v1/auth/sessions/${bSessions.sessions[0]!.id}`, { method: 'DELETE', headers: bearer(a.token) });
    expect(cross.status).toBe(404);
    expect((await fetch(`${url}/v1/auth/me`, { headers: bearer(b.token) })).status).toBe(200);

    expect((await post(`${url}/v1/auth/logout`, {}, bearer(a.token))).status).toBe(200);
    const relogin = (await (await login(url, 'lena', PASSWORD)).json()) as LoginBody;
    const list = (await (await fetch(`${url}/v1/auth/sessions`, { headers: bearer(relogin.token) })).json()) as {
      sessions: unknown[];
    };
    expect(list.sessions).toHaveLength(1);
  });
});

describe('session revocation cutoffs', () => {
  const t = 1_800_000_000;
  const ownerId = 'user-1';

  it('rejects unregistered legacy tokens at and before the cutoff', () => {
    const store = createSecurityStore();
    store.setSessionsValidAfter(ownerId, t);

    const rejected = [
      tokenWithClaims({ ownerId, jti: 'legacy-same-second', iat: t }),
      tokenWithClaims({ ownerId, jti: 'legacy-older', iat: t - 1 }),
      tokenWithClaims({ ownerId, jti: 'legacy-no-iat' }),
      tokenWithClaims({ ownerId, iat: t }),
      tokenWithClaims({ ownerId, iat: t - 1 }),
    ];
    for (const token of rejected) expect(isSessionRevokedInStore(store, token, t)).toBe(true);
    expect(store.getSession('legacy-same-second')).toBeUndefined();
  });

  it('keeps a freshly registered reset or login session alive at the same-second cutoff', () => {
    const store = createSecurityStore();
    store.setSessionsValidAfter(ownerId, t);
    store.revokeAllSessions(ownerId, t);
    registerSession(store, 'fresh-reset-session', ownerId, t);
    const fresh = tokenWithClaims({ ownerId, jti: 'fresh-reset-session', iat: t, exp: t + 3600 });

    expect(isSessionRevokedInStore(store, fresh, t)).toBe(false);
  });

  it('revokes auto-registered legacy rows on sign-out-everywhere, including in the same second', () => {
    const store = createSecurityStore();
    const earlier = tokenWithClaims({ ownerId, jti: 'legacy-earlier', iat: t - 1 });
    const sameSecond = tokenWithClaims({ ownerId, jti: 'legacy-registered-same-second', iat: t });

    // The auth gate registers an otherwise live legacy token before the route handler runs.
    expect(isSessionRevokedInStore(store, earlier, t - 1)).toBe(false);
    expect(isSessionRevokedInStore(store, sameSecond, t)).toBe(false);
    store.setSessionsValidAfter(ownerId, t);
    store.revokeAllSessions(ownerId, t);

    expect(isSessionRevokedInStore(store, earlier, t)).toBe(true);
    expect(isSessionRevokedInStore(store, sameSecond, t)).toBe(true);
  });

  it('revoke-others keeps the current row but rejects registered and unregistered same-second peers', () => {
    const store = createSecurityStore();
    const current = tokenWithClaims({ ownerId, jti: 'current', iat: t });
    const registeredPeer = tokenWithClaims({ ownerId, jti: 'registered-peer', iat: t });
    const unregisteredPeer = tokenWithClaims({ ownerId, jti: 'unregistered-peer', iat: t });

    // These checks model the server auth gate, which runs before revoke-others.
    expect(isSessionRevokedInStore(store, current, t)).toBe(false);
    expect(isSessionRevokedInStore(store, registeredPeer, t)).toBe(false);
    store.setSessionsValidAfter(ownerId, t);
    store.revokeOtherSessions(ownerId, 'current', t);

    expect(isSessionRevokedInStore(store, current, t)).toBe(false);
    expect(isSessionRevokedInStore(store, registeredPeer, t)).toBe(true);
    expect(isSessionRevokedInStore(store, unregisteredPeer, t)).toBe(true);
  });

  it('registers newer unregistered tokens and still admits legacy tokens before any cutoff', () => {
    const store = createSecurityStore();
    store.setSessionsValidAfter(ownerId, t);
    const newer = tokenWithClaims({ ownerId, jti: 'newer-legacy', iat: t + 1 });
    const noJti = tokenWithClaims({ ownerId, iat: t + 1 });
    const beforeCutoffs = tokenWithClaims({ ownerId: 'user-2', jti: 'no-cutoff-no-iat' });

    expect(isSessionRevokedInStore(store, newer, t)).toBe(false);
    expect(store.getSession('newer-legacy')).toBeDefined();
    expect(isSessionRevokedInStore(store, noJti, t)).toBe(false);
    expect(isSessionRevokedInStore(store, beforeCutoffs, t)).toBe(false);
    expect(store.getSession('no-cutoff-no-iat')).toBeDefined();
  });
});

describe('passkeys', () => {
  it('registers a passkey, signs in with it once per challenge, renames and removes it', async () => {
    const { url } = await start();
    const account = await signUp(url, 'kai');
    const authenticator = new FakeAuthenticator();
    const session = { ...bearer(account.token), origin: ORIGIN, 'user-agent': CHROME_UA };

    const optionsRes = await post(`${url}/v1/auth/passkeys/register/options`, {}, session);
    expect(optionsRes.status).toBe(200);
    const options = (await optionsRes.json()) as {
      challengeId: string;
      publicKey: { challenge: string; rp: { id: string }; user: { id: string }; authenticatorSelection: { userVerification: string } };
    };
    expect(options.publicKey.rp.id).toBe('localhost');
    expect(options.publicKey.authenticatorSelection.userVerification).toBe('required');

    const verifyRes = await post(
      `${url}/v1/auth/passkeys/register/verify`,
      { challengeId: options.challengeId, credential: authenticator.create(options.publicKey.challenge) },
      session,
    );
    expect(verifyRes.status).toBe(200);
    const { passkey } = (await verifyRes.json()) as { passkey: { id: string; name: string; backedUp: boolean; deviceType: string } };
    expect(passkey).toMatchObject({ id: authenticator.credentialId, name: 'Chrome on Windows', backedUp: true, deviceType: 'multiDevice' });

    // The challenge is single use.
    const again = await post(
      `${url}/v1/auth/passkeys/register/verify`,
      { challengeId: options.challengeId, credential: authenticator.create(options.publicKey.challenge) },
      session,
    );
    expect(again.status).toBe(400);

    // Sign in with the passkey (no session header).
    const loginOptions = (await (await post(`${url}/v1/auth/passkeys/login/options`, {}, { origin: ORIGIN })).json()) as {
      challengeId: string;
      publicKey: { challenge: string; allowCredentials: unknown[] };
    };
    expect(loginOptions.publicKey.allowCredentials).toEqual([]);
    const assertion = authenticator.get(loginOptions.publicKey.challenge, options.publicKey.user.id);
    const passkeyLogin = await post(
      `${url}/v1/auth/passkeys/login/verify`,
      { challengeId: loginOptions.challengeId, credential: assertion },
      { origin: ORIGIN },
    );
    expect(passkeyLogin.status).toBe(200);
    const loggedIn = (await passkeyLogin.json()) as LoginBody;
    expect(loggedIn.user.id).toBe(account.user.id);
    expect((await fetch(`${url}/v1/auth/me`, { headers: bearer(loggedIn.token) })).status).toBe(200);

    // Replaying the same assertion fails.
    const replay = await post(
      `${url}/v1/auth/passkeys/login/verify`,
      { challengeId: loginOptions.challengeId, credential: assertion },
      { origin: ORIGIN },
    );
    expect(replay.status).toBe(401);

    // A different origin is refused.
    const evil = await post(`${url}/v1/auth/passkeys/login/options`, {}, { origin: 'https://evil.example' });
    expect(((await evil.json()) as ErrorBody).error.code).toBe('ORIGIN_NOT_ALLOWED');

    const encodedId = encodeURIComponent(passkey.id);
    const rename = await fetch(`${url}/v1/auth/passkeys/${encodedId}`, {
      method: 'PATCH',
      headers: { ...bearer(account.token), 'content-type': 'application/json' },
      body: JSON.stringify({ name: '  Work laptop  ' }),
    });
    expect(((await rename.json()) as { passkey: { name: string } }).passkey.name).toBe('Work laptop');

    const list = (await (await fetch(`${url}/v1/auth/passkeys`, { headers: bearer(account.token) })).json()) as {
      passkeys: Array<{ lastUsedAt: string | null }>;
    };
    expect(list.passkeys).toHaveLength(1);
    expect(list.passkeys[0]!.lastUsedAt).not.toBeNull();

    expect((await fetch(`${url}/v1/auth/passkeys/${encodedId}`, { method: 'DELETE', headers: bearer(account.token) })).status).toBe(204);

    // A removed passkey cannot sign in.
    const next = (await (await post(`${url}/v1/auth/passkeys/login/options`, {}, { origin: ORIGIN })).json()) as {
      challengeId: string;
      publicKey: { challenge: string };
    };
    const removed = await post(
      `${url}/v1/auth/passkeys/login/verify`,
      { challengeId: next.challengeId, credential: authenticator.get(next.publicKey.challenge, options.publicKey.user.id) },
      { origin: ORIGIN },
    );
    expect(removed.status).toBe(401);
  });

  it('requires a user session to register', async () => {
    const { url, app } = await start();
    const account = await signUp(url, 'zane');
    expect((await post(`${url}/v1/auth/passkeys/register/options`, {}, { origin: ORIGIN })).status).toBe(401);
    const apiKey = app.developerApi.createApiKey(account.user.id, { name: 'k' }).token;
    expect((await post(`${url}/v1/auth/passkeys/register/options`, {}, { ...bearer(apiKey), origin: ORIGIN })).status).toBe(401);
  });

  it('rejects an assertion for another account', async () => {
    const { url } = await start();
    const owner = await signUp(url, 'ana');
    await signUp(url, 'ben');
    const authenticator = new FakeAuthenticator();
    const session = { ...bearer(owner.token), origin: ORIGIN };
    const options = (await (await post(`${url}/v1/auth/passkeys/register/options`, {}, session)).json()) as {
      challengeId: string;
      publicKey: { challenge: string };
    };
    await post(
      `${url}/v1/auth/passkeys/register/verify`,
      { challengeId: options.challengeId, credential: authenticator.create(options.publicKey.challenge) },
      session,
    );
    const loginOptions = (await (await post(`${url}/v1/auth/passkeys/login/options`, {}, { origin: ORIGIN })).json()) as {
      challengeId: string;
      publicKey: { challenge: string };
    };
    const forged = await post(
      `${url}/v1/auth/passkeys/login/verify`,
      { challengeId: loginOptions.challengeId, credential: authenticator.get(loginOptions.publicKey.challenge, toBase64url(Buffer.from('ben'))) },
      { origin: ORIGIN },
    );
    expect(forged.status).toBe(401);
  });

  it('only tells the owner that a passkey is already saved', async () => {
    const { url } = await start();
    const owner = await signUp(url, 'cleo');
    const other = await signUp(url, 'dev');
    const authenticator = new FakeAuthenticator();
    const register = async (token: string): Promise<Response> => {
      const session = { ...bearer(token), origin: ORIGIN };
      const options = (await (await post(`${url}/v1/auth/passkeys/register/options`, {}, session)).json()) as {
        challengeId: string;
        publicKey: { challenge: string };
      };
      return post(
        `${url}/v1/auth/passkeys/register/verify`,
        { challengeId: options.challengeId, credential: authenticator.create(options.publicKey.challenge) },
        session,
      );
    };
    expect((await register(owner.token)).status).toBe(200);
    const duplicate = await register(owner.token);
    expect(duplicate.status).toBe(409);
    expect(((await duplicate.json()) as ErrorBody).error.code).toBe('PASSKEY_EXISTS');
    const foreign = await register(other.token);
    expect(foreign.status).toBe(400);
    expect(((await foreign.json()) as ErrorBody).error.code).toBe('PASSKEY_VERIFICATION_FAILED');
  });

  it('rate limits passkey sign-in verification per client', async () => {
    const { url } = await start();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i += 1) {
      statuses.push((await post(`${url}/v1/auth/passkeys/login/verify`, { challengeId: 'nope', credential: {} }, { origin: ORIGIN })).status);
    }
    expect(statuses.slice(0, 60).every((s) => s === 401)).toBe(true);
    const limited = statuses.at(-1);
    expect(limited).toBe(429);
  });
});

describe('security route hardening', () => {
  it('requires a session and sends security headers on 204 responses', async () => {
    const { url } = await start();
    expect((await fetch(`${url}/v1/auth/sessions`)).status).toBe(401);
    expect((await post(`${url}/v1/auth/sessions/revoke-others`, {})).status).toBe(401);
    expect((await post(`${url}/v1/auth/sign-out-everywhere`, {})).status).toBe(401);

    await signUp(url, 'pia');
    const second = (await (await login(url, 'pia', PASSWORD)).json()) as LoginBody;
    const { sessions } = (await (await fetch(`${url}/v1/auth/sessions`, { headers: bearer(second.token) })).json()) as {
      sessions: Array<{ id: string; current: boolean }>;
    };
    const other = sessions.find((s) => !s.current)!;
    const removed = await fetch(`${url}/v1/auth/sessions/${other.id}`, { method: 'DELETE', headers: bearer(second.token) });
    expect(removed.status).toBe(204);
    expect(removed.headers.get('x-content-type-options')).toBe('nosniff');
    expect(removed.headers.get('x-frame-options')).toBe('DENY');
  });
});
