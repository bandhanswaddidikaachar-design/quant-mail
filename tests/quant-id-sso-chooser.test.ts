/**
 * "Sign in with QuantID": chooser, consent, switching, cancel, create account and sign-out, driven
 * through the real server with the cookies one browser would hold.
 */
import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';

const PASSWORD = 'Correct-Horse-Battery-Staple-2026';
const REDIRECT = 'https://client.test/cb';
const VERIFIER = 'v'.repeat(64);

const quantId = {
  dev: true,
  keySecret: 'test-only-quant-id-key-secret-not-real-0001',
  dbPath: ':memory:',
  webOrigin: 'http://web.test',
  clients: [
    {
      client_id: 'rp',
      client_name: 'Test App',
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none' as const,
      grant_types: ['authorization_code'],
    },
    {
      client_id: 'rp2',
      client_name: 'Second App',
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

async function start(): Promise<string> {
  const app = createQuantMailServer({ authSecret: 'test-auth-secret-1234567890123456', requireAuth: true, quantId });
  servers.push(app);
  return (await app.listen(0, '127.0.0.1')).url;
}

class Browser {
  readonly cookies = new Map<string, string>();
  constructor(readonly base: string) {}

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(new URL(path, this.base), {
      ...init,
      redirect: 'manual',
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
      },
    });
    for (const header of res.headers.getSetCookie()) {
      const pair = header.split(';')[0] ?? '';
      const eq = pair.indexOf('=');
      const value = pair.slice(eq + 1);
      if (value) this.cookies.set(pair.slice(0, eq), value);
      else this.cookies.delete(pair.slice(0, eq));
    }
    return res;
  }

  form(path: string, fields: Record<string, string> = {}): Promise<Response> {
    return this.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: new URL(this.base).origin },
      body: new URLSearchParams(fields).toString(),
    });
  }

  json(path: string, body: unknown, token?: string): Promise<Response> {
    return this.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  }

  /** Signs up in QuantMail, which also signs this browser in. */
  async signUp(handle: string): Promise<{ id: string; token: string }> {
    const email = `${handle}@example.com`;
    const started = (await (await this.json('/v1/auth/signup/start', { email })).json()) as { code: string };
    const verified = (await (await this.json('/v1/auth/signup/verify', { email, code: started.code })).json()) as {
      verificationToken: string;
    };
    const res = await this.json('/v1/auth/signup/complete', {
      verificationToken: verified.verificationToken,
      handle,
      displayName: handle,
      password: PASSWORD,
    });
    const done = (await res.json()) as { token: string; user: { id: string } };
    return { id: done.user.id, token: done.token };
  }

  async loginPassword(identifier: string): Promise<{ id: string; token: string }> {
    const res = await this.json('/v1/auth/login', { identifier, password: PASSWORD });
    expect(res.status).toBe(200);
    const done = (await res.json()) as { token: string; user: { id: string } };
    return { id: done.user.id, token: done.token };
  }

  /** Follows redirects until a page is shown or the app's redirect_uri is reached. */
  async follow(res: Response): Promise<{ url: URL; html: string; status: number }> {
    let current = res;
    let url = new URL(current.url);
    for (let hop = 0; hop < 10; hop += 1) {
      const location = current.headers.get('location');
      if (!location) return { url, html: await current.text(), status: current.status };
      url = new URL(location, url);
      if (url.href.startsWith(REDIRECT)) return { url, html: '', status: current.status };
      current = await this.request(url.href);
    }
    throw new Error('too many redirects');
  }

  async authorize(extra: Record<string, string> = {}) {
    const params = new URLSearchParams({
      client_id: 'rp',
      response_type: 'code',
      redirect_uri: REDIRECT,
      scope: 'openid email',
      state: 'st',
      code_challenge: createHash('sha256').update(VERIFIER).digest('base64url'),
      code_challenge_method: 'S256',
      ...extra,
    });
    return this.follow(await this.request(`/oidc/auth?${params}`));
  }

  async choose(page: { url: URL }, account: string, extra: Record<string, string> = {}) {
    const uid = page.url.pathname.split('/')[3] ?? '';
    return this.follow(await this.form(`/oidc/interaction/${uid}/choose`, { uid, account, ...extra }));
  }

  async act(page: { url: URL }, action: 'confirm' | 'abort' | 'switch') {
    const uid = page.url.pathname.split('/')[3] ?? '';
    return this.follow(await this.form(`/oidc/interaction/${uid}/${action}`));
  }

  async loginForm(page: { url: URL }, identifier: string, password = PASSWORD) {
    const uid = page.url.pathname.split('/')[3] ?? '';
    return this.follow(await this.form(`/oidc/interaction/${uid}/login`, { identifier, password }));
  }

  /** The `sub` and decoded payload of the ID token the app gets for this code. */
  async tokenPayload(callback: URL, extra: { clientId?: string; verifier?: string } = {}): Promise<{ status: number; payload?: Record<string, unknown> }> {
    const res = await fetch(`${this.base}/oidc/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: extra.clientId ?? 'rp',
        code: callback.searchParams.get('code') ?? '',
        redirect_uri: REDIRECT,
        code_verifier: extra.verifier ?? VERIFIER,
      }).toString(),
    });
    if (res.status !== 200) return { status: res.status };
    const { id_token: idToken } = (await res.json()) as { id_token: string };
    return {
      status: res.status,
      payload: JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>,
    };
  }

  /** The `sub` of the ID token the app gets for this code. */
  async subject(callback: URL): Promise<string> {
    const result = await this.tokenPayload(callback);
    expect(result.status).toBe(200);
    return String(result.payload?.['sub'] ?? '');
  }
}

describe('QuantID account chooser and consent', { timeout: 30_000 }, () => {
  it('skips the redundant single-account chooser after fresh login, shows canonical QuantMail on consent, and preserves explicit prompt/state/nonce/PKCE', async () => {
    const browser = new Browser(await start());
    const user = await browser.signUp('asha');

    const consent = await browser.authorize({ state: 'st-fresh-1', nonce: 'nn-fresh-1' });
    expect(consent.html).not.toContain('data-quantid="account-chooser"');
    expect(consent.html).toContain('data-quantid="consent-form"');
    expect(consent.html).toContain('asha@quantmail.in');
    expect(consent.html).not.toContain('asha@example.com');
    expect(consent.html).toContain('Test App');
    expect(consent.html).toContain('data-scope="openid"');
    expect(consent.html).toContain('data-scope="email"');
    expect(consent.html).not.toContain('data-scope="profile"');
    expect(consent.html).toContain('client.test');
    expect(consent.html).not.toContain('PLACEHOLDER');

    const done = await browser.act(consent, 'confirm');
    expect(done.url.searchParams.get('state')).toBe('st-fresh-1');
    // Wrong PKCE verifier is rejected before redeeming with the right verifier.
    const badPkce = await browser.tokenPayload(done.url, { verifier: 'x'.repeat(64) });
    expect(badPkce.status).toBe(400);

    // Explicit prompt=select_account always shows the chooser with canonical QuantMail.
    const explicitChooser = await browser.authorize({ prompt: 'select_account', state: 'st-sel-1', nonce: 'nn-sel-1' });
    expect(explicitChooser.html).toContain('data-quantid="account-chooser"');
    expect(explicitChooser.html).toContain('asha@quantmail.in');
    expect(explicitChooser.html).not.toContain('asha@example.com');
    expect(explicitChooser.html).toContain('Use another account');

    const chosen = await browser.choose(explicitChooser, user.id);
    expect(chosen.url.searchParams.get('state')).toBe('st-sel-1');
    const redeemed = await browser.tokenPayload(chosen.url);
    expect(redeemed.status).toBe(200);
    expect(redeemed.payload?.['sub']).toBe(user.id);
    expect(redeemed.payload?.['nonce']).toBe('nn-sel-1');

    // Fresh single-account session also continues without redundant chooser on a second app, still requiring consent.
    const secondConsent = await browser.authorize({ client_id: 'rp2', state: 'st-rp2', nonce: 'nn-rp2' });
    expect(secondConsent.html).toContain('data-quantid="consent-form"');
    expect(secondConsent.html).toContain('Second App');
    expect(secondConsent.html).toContain('asha@quantmail.in');
    const secondDone = await browser.act(secondConsent, 'confirm');
    expect(secondDone.url.searchParams.get('state')).toBe('st-rp2');
    const secondToken = await browser.tokenPayload(secondDone.url, { clientId: 'rp2' });
    expect(secondToken.status).toBe(200);
    expect(secondToken.payload?.['sub']).toBe(user.id);
    expect(secondToken.payload?.['nonce']).toBe('nn-rp2');

    // prompt=none stays silent.
    expect((await browser.authorize({ prompt: 'none' })).url.searchParams.get('code')).toBeTruthy();
  });

  it('skips the redundant single-account chooser right after a fresh password login via /v1/auth/login and /oidc/interaction/login', async () => {
    const base = await start();
    const seed = new Browser(base);
    const asha = await seed.signUp('asha');

    // Browser 1: fresh password login on QuantMail (/v1/auth/login) -> /oidc/auth skips chooser -> consent.
    const b1 = new Browser(base);
    await b1.loginPassword('asha');
    const consent1 = await b1.authorize({ state: 'st-pwd-1', nonce: 'nn-pwd-1' });
    expect(consent1.html).toContain('data-quantid="consent-form"');
    expect(consent1.html).not.toContain('data-quantid="account-chooser"');
    expect(consent1.html).toContain('asha@quantmail.in');
    expect(consent1.html).not.toContain('asha@example.com');
    const done1 = await b1.act(consent1, 'confirm');
    expect(done1.url.searchParams.get('state')).toBe('st-pwd-1');
    const token1 = await b1.tokenPayload(done1.url);
    expect(token1.status).toBe(200);
    expect(token1.payload?.['sub']).toBe(asha.id);
    expect(token1.payload?.['nonce']).toBe('nn-pwd-1');

    // Browser 2: fresh password login directly on QuantID interaction -> second app skips chooser -> consent.
    const b2 = new Browser(base);
    const loginPage = await b2.authorize({ state: 'st-oidc-1', nonce: 'nn-oidc-1' });
    expect(loginPage.html).toContain('data-quantid="login-form"');
    const firstConsent = await b2.loginForm(loginPage, 'asha');
    expect(firstConsent.html).toContain('data-quantid="consent-form"');
    expect(firstConsent.html).toContain('asha@quantmail.in');
    const firstDone = await b2.act(firstConsent, 'confirm');
    expect(await b2.subject(firstDone.url)).toBe(asha.id);

    const nextConsent = await b2.authorize({ client_id: 'rp2', state: 'st-oidc-2', nonce: 'nn-oidc-2' });
    expect(nextConsent.html).toContain('data-quantid="consent-form"');
    expect(nextConsent.html).not.toContain('data-quantid="account-chooser"');
    const switchChooser = await b2.act(nextConsent, 'switch');
    expect(switchChooser.html).toContain('data-quantid="account-chooser"');
    expect(switchChooser.html).toContain('asha@quantmail.in');
    expect(switchChooser.html).not.toContain('asha@example.com');
  });

  it('never lists an account for another browser', async () => {
    const base = await start();
    await new Browser(base).signUp('asha');
    const other = await new Browser(base).authorize({ prompt: 'select_account' });
    expect(other.html).toContain('data-quantid="login-form"');
    expect(other.html).not.toContain('asha@quantmail.in');
    expect(other.html).not.toContain('asha@example.com');
  });

  it('Cancel tells the app access_denied and leaves the account signed in', async () => {
    const browser = new Browser(await start());
    await browser.signUp('asha');
    const consent = await browser.authorize();
    expect(consent.html).toContain('data-quantid="consent-form"');
    const denied = await browser.act(consent, 'abort');
    expect(denied.url.searchParams.get('error')).toBe('access_denied');
    expect(denied.url.searchParams.get('code')).toBeNull();
    expect((await browser.authorize({ prompt: 'select_account' })).html).not.toContain('Signed out');
  });

  it('switches between two accounts, including away from a live session', async () => {
    const browser = new Browser(await start());
    const asha = await browser.signUp('asha');
    const firstConsent = await browser.authorize();
    expect(firstConsent.html).toContain('data-quantid="consent-form"');
    await browser.act(firstConsent, 'confirm');
    // The second sign-up replaces the QuantMail session; asha stays in the chooser so this browser is now multi-account.
    const ravi = await browser.signUp('ravi');

    const chooser = await browser.authorize();
    expect(chooser.html).toContain('data-quantid="account-chooser"');
    expect(chooser.html).toContain('asha@quantmail.in');
    expect(chooser.html).toContain('ravi@quantmail.in');
    expect(chooser.html).not.toContain('asha@example.com');
    expect(chooser.html).not.toContain('ravi@example.com');
    const consent = await browser.choose(chooser, ravi.id);
    expect(consent.html).toContain('ravi@quantmail.in');
    expect(consent.html).not.toContain('ravi@example.com');

    const back = await browser.act(consent, 'switch');
    expect(back.html).toContain('data-quantid="account-chooser"');
    // Switching to ravi ended asha's provider session, so asha is asked to Allow again.
    const again = await browser.choose(back, asha.id);
    expect(again.html).toContain('data-quantid="consent-form"');
    expect(again.html).toContain('asha@quantmail.in');
    const asAsha = await browser.act(again, 'confirm');
    expect(await browser.subject(asAsha.url)).toBe(asha.id);
  });

  it('offers Create account and continues to consent with canonical QuantMail on return', async () => {
    const browser = new Browser(await start());
    const login = await browser.authorize();
    const href = /href="([^"]*auth=signup[^"]*)"/.exec(login.html)?.[1]?.replace(/&#38;/g, '&') ?? '';
    const signup = new URL(href);
    expect(signup.origin).toBe('http://web.test');
    expect(signup.searchParams.get('continue')).toBe(login.url.origin + login.url.pathname);

    await browser.signUp('asha');
    const returned = await browser.follow(await browser.request(signup.searchParams.get('continue') ?? ''));
    expect(returned.html).toContain('data-quantid="consent-form"');
    expect(returned.html).not.toContain('data-quantid="account-chooser"');
    expect(returned.html).toContain('asha@quantmail.in');
    expect(returned.html).not.toContain('asha@example.com');
  });

  it('after QuantMail logout the account needs its password again', async () => {
    const browser = new Browser(await start());
    const user = await browser.signUp('asha');
    await browser.act(await browser.authorize(), 'confirm');
    expect((await browser.json('/v1/auth/logout', {}, user.token)).status).toBe(200);

    expect((await browser.authorize({ prompt: 'none' })).url.searchParams.get('error')).toBe('login_required');
    const chooser = await browser.authorize();
    expect(chooser.html).toContain('data-quantid="account-chooser"');
    expect(chooser.html).toContain('asha@quantmail.in');
    expect(chooser.html).not.toContain('asha@example.com');
    expect(chooser.html).toContain('Signed out');
    const login = await browser.choose(chooser, user.id);
    expect(login.html).toContain('data-quantid="login-form"');
    expect(login.html).toContain('value="asha@quantmail.in"');
  });

  it('asks for the password when the app requires a fresh sign-in', async () => {
    const browser = new Browser(await start());
    const user = await browser.signUp('asha');
    for (const extra of [{ prompt: 'login' }, { max_age: '0' }] as Record<string, string>[]) {
      const chooser = await browser.authorize(extra);
      expect(chooser.html).toContain('data-quantid="account-chooser"');
      const next = await browser.choose(chooser, user.id);
      expect(next.html).toContain('data-quantid="login-form"');
      expect(next.html).toContain('value="asha@quantmail.in"');
    }
  });

  it('a removed account does not come back from the SSO cookie', async () => {
    const browser = new Browser(await start());
    const user = await browser.signUp('asha');
    const chooser = await browser.authorize({ prompt: 'select_account' });
    expect(chooser.html).toContain('data-quantid="account-chooser"');
    await browser.choose(chooser, user.id, { intent: 'remove' });
    const again = await browser.authorize();
    expect(again.html).toContain('data-quantid="login-form"');
    expect(again.html).not.toContain('asha@quantmail.in');
    expect(again.html).not.toContain('asha@example.com');
  });
});
