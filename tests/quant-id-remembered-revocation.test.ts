/**
 * A remembered account ("Choose an account") signs in without a password. That must stop as soon
 * as the account's sessions are revoked, even in a browser that still holds its cookie.
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { InMemoryMoxClient, createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';

const AUTH_SECRET = 'test-auth-secret-1234567890123456';
const PASSWORD = 'Correct-Horse-Battery-Staple-2026';
const NEW_PASSWORD = 'A-Second-Long-Test-Password-2026';
const REDIRECT = 'https://client.test/cb';
const HANDLE = 'rhea';

const quantId = {
  dev: true,
  keySecret: 'test-only-quant-id-key-secret-not-real-0001',
  dbPath: ':memory:',
  clients: [
    {
      client_id: 'rp',
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none' as const,
      grant_types: ['authorization_code'],
    },
  ],
};

const servers: QuantMailServerInstance[] = [];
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
  while (servers.length > 0) await servers.pop()?.close();
});

interface World {
  url: string;
  mox: InMemoryMoxClient;
  userId: string;
  token: string;
  /** Only the remembered-accounts cookie of a browser that signed in before the revocation. */
  remembered: string;
  /** Every cookie that browser holds, including its Quant ID session. */
  browser: Map<string, string>;
}

const postJson = (url: string, body: unknown, token?: string) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

function store(jar: Map<string, string>, res: Response): void {
  for (const header of res.headers.getSetCookie()) {
    const pair = header.split(';')[0] ?? '';
    const eq = pair.indexOf('=');
    const name = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (value) jar.set(name, value);
    else jar.delete(name);
  }
}

const cookieHeader = (jar: Map<string, string>) => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

/** Opens a new authorization request with prompt=select_account and returns its interaction page. */
async function openChooser(base: string, jar: Map<string, string>): Promise<{ pageUrl: string; html: string }> {
  const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url');
  const params = new URLSearchParams({
    client_id: 'rp',
    response_type: 'code',
    redirect_uri: REDIRECT,
    scope: 'openid email',
    state: 's',
    prompt: 'select_account',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  const start = await fetch(`${base}/oidc/auth?${params}`, { redirect: 'manual', headers: { cookie: cookieHeader(jar) } });
  store(jar, start);
  const pageUrl = new URL(start.headers.get('location') ?? '', base).href;
  const page = await fetch(pageUrl, { redirect: 'manual', headers: { cookie: cookieHeader(jar) } });
  store(jar, page);
  return { pageUrl, html: await page.text() };
}

/** A prompt=none request answers `login_required` exactly when this browser is not signed in. */
async function silentError(base: string, jar: Map<string, string>): Promise<string | null> {
  const params = new URLSearchParams({
    client_id: 'rp',
    response_type: 'code',
    redirect_uri: REDIRECT,
    scope: 'openid',
    state: 's',
    prompt: 'none',
    code_challenge: createHash('sha256').update('v').digest('base64url'),
    code_challenge_method: 'S256',
  });
  const res = await fetch(`${base}/oidc/auth?${params}`, { redirect: 'manual', headers: { cookie: cookieHeader(jar) } });
  return new URL(res.headers.get('location') ?? '', base).searchParams.get('error');
}

async function postForm(base: string, url: string, jar: Map<string, string>, fields: Record<string, string>) {
  const res = await fetch(url, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: new URL(base).origin,
      cookie: cookieHeader(jar),
    },
    body: new URLSearchParams(fields).toString(),
  });
  store(jar, res);
  return res;
}

async function choose(base: string, userId: string, remembered: string) {
  const jar = new Map([['__Host-qid_accounts', remembered]]);
  const { pageUrl, html } = await openChooser(base, jar);
  const uid = new URL(pageUrl).pathname.split('/').pop() ?? '';
  const res = await postForm(base, `${new URL(pageUrl).origin}/oidc/interaction/${uid}/choose`, jar, {
    uid,
    account: userId,
  });
  return { chooserHtml: html, status: res.status, body: await res.text() };
}

async function setUp(): Promise<World> {
  const mox = new InMemoryMoxClient();
  const app = createQuantMailServer({ authSecret: AUTH_SECRET, moxClient: mox, requireAuth: true, quantId });
  servers.push(app);
  const { url } = await app.listen(0, '127.0.0.1');

  const email = `${HANDLE}@example.com`;
  const start = (await (await postJson(`${url}/v1/auth/signup/start`, { email })).json()) as { code: string };
  const verify = (await (await postJson(`${url}/v1/auth/signup/verify`, { email, code: start.code })).json()) as {
    verificationToken: string;
  };
  const done = (await (
    await postJson(`${url}/v1/auth/signup/complete`, {
      verificationToken: verify.verificationToken,
      handle: HANDLE,
      displayName: HANDLE,
      password: PASSWORD,
    })
  ).json()) as { token: string; user: { id: string } };

  // The "other" browser signs in to Quant ID with the password and keeps the remembered account.
  const jar = new Map<string, string>();
  const first = await openChooser(url, jar);
  const login = await postForm(url, `${first.pageUrl.split('?')[0]}/login`, jar, {
    identifier: HANDLE,
    password: PASSWORD,
  });
  expect(login.status).toBe(303);
  // Follow the resume redirect so the provider session is really established.
  store(jar, await fetch(new URL(login.headers.get('location') ?? '', url), { redirect: 'manual', headers: { cookie: cookieHeader(jar) } }));
  expect(await silentError(url, new Map(jar))).not.toBe('login_required');
  const remembered = jar.get('__Host-qid_accounts') ?? '';
  expect(remembered).not.toBe('');

  // Control: before any revocation the remembered account signs in without a password.
  const before = await choose(url, done.user.id, remembered);
  expect(before.status).toBe(303);

  return { url, mox, userId: done.user.id, token: done.token, remembered, browser: jar };
}

async function expectPasswordRequired(world: World): Promise<void> {
  const after = await choose(world.url, world.userId, world.remembered);
  expect(after.status).toBe(200);
  expect(after.body).toContain('data-quantid="login-form"');
  expect(after.chooserHtml).toContain('Signed out');
  expect(after.chooserHtml).not.toContain('>Active<');
  // The browser's existing Quant ID and SSO cookies no longer sign in either.
  expect(await silentError(world.url, new Map(world.browser))).toBe('login_required');
}

// The first test also pays for loading oidc-provider, which takes seconds on a busy machine.
describe('QuantID remembered account after revocation', { timeout: 30_000 }, () => {
  it('asks for the password after a password change', async () => {
    const world = await setUp();
    const res = await postJson(
      `${world.url}/v1/auth/password`,
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      world.token,
    );
    expect(res.status).toBe(204);
    await expectPasswordRequired(world);
  });

  it('asks for the password after sign-out-everywhere', async () => {
    const world = await setUp();
    const res = await postJson(`${world.url}/v1/auth/sign-out-everywhere`, {}, world.token);
    expect(res.status).toBe(200);
    await expectPasswordRequired(world);
  });

  it('asks for the password after signing out other sessions', async () => {
    const world = await setUp();
    const res = await postJson(`${world.url}/v1/auth/sessions/revoke-others`, {}, world.token);
    expect(res.status).toBe(200);
    await expectPasswordRequired(world);
  });

  it('asks for the password after a password reset', async () => {
    const world = await setUp();
    const forgot = (await (await postJson(`${world.url}/v1/auth/password/forgot`, { identifier: HANDLE })).json()) as {
      resetId: string;
    };
    await new Promise((resolve) => setTimeout(resolve, 20));
    const mail = world.mox.deliveries.filter((d) => d.request.subject === 'Your QuantMail password reset code').at(-1);
    const code = /\b(\d{6})\b/.exec(mail?.request.text ?? '')?.[1] ?? '';
    const res = await postJson(`${world.url}/v1/auth/password/reset`, {
      identifier: HANDLE,
      resetId: forgot.resetId,
      code,
      newPassword: NEW_PASSWORD,
    });
    expect(res.status).toBe(200);
    await expectPasswordRequired(world);
  });
});
