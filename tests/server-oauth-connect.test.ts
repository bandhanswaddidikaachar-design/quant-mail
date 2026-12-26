/** "Connect QuantMail" end to end: real consent, real code exchange, then the REST API with that token. */
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';

const REDIRECT = 'https://sender.test/a/connect/callback';
const RESOURCE = 'https://mail.quantmail.in';
const VERIFIER = 'v'.repeat(64);
const SCOPE = 'openid email offline_access mail.read mail.draft mail.send calendar.read calendar.write contacts.read';
const PASSWORD = 'Correct-Horse-Battery-Staple-2026';

let app: QuantMailServerInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('quanty-mail token on the running server', { timeout: 60_000 }, () => {
  it('reads with the issued token, cannot manage keys, and stops working on disconnect', async () => {
    app = createQuantMailServer({
      authSecret: 'test-auth-secret-connect-2026',
      requireAuth: true,
      quantId: {
        dev: true,
        keySecret: 'test-only-quant-id-key-secret-not-real-0002',
        dbPath: ':memory:',
        clients: [
          {
            client_id: 'quanty-mail',
            redirect_uris: [REDIRECT],
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code', 'refresh_token'],
            resources: [RESOURCE],
            scope: SCOPE,
          },
        ],
      },
    });
    await app.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const jar = new Map<string, string>();
    const request = async (url: string, fields?: Record<string, string>) => {
      const res = await fetch(new URL(url, base), {
        redirect: 'manual',
        method: fields ? 'POST' : 'GET',
        headers: {
          cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
          ...(fields ? { 'content-type': 'application/x-www-form-urlencoded', origin: base } : {}),
        },
        ...(fields ? { body: new URLSearchParams(fields).toString() } : {}),
      });
      for (const header of res.headers.getSetCookie()) {
        const pair = header.split(';')[0] ?? '';
        const eq = pair.indexOf('=');
        if (pair.slice(eq + 1)) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
        else jar.delete(pair.slice(0, eq));
      }
      return res;
    };
    const json = async (path: string, body: unknown) =>
      (await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })).json() as Promise<Record<string, string>>;
    const start = await json('/v1/auth/signup/start', { email: 'connect@example.com' });
    const verified = await json('/v1/auth/signup/verify', { email: 'connect@example.com', code: start['code'] });
    await json('/v1/auth/signup/complete', {
      verificationToken: verified['verificationToken'],
      handle: 'connectuser',
      displayName: 'Connect User',
      password: PASSWORD,
    });

    let url = `${base}/oidc/auth?${new URLSearchParams({
      client_id: 'quanty-mail',
      response_type: 'code',
      redirect_uri: REDIRECT,
      scope: SCOPE,
      resource: RESOURCE,
      state: 's',
      code_challenge: createHash('sha256').update(VERIFIER).digest('base64url'),
      code_challenge_method: 'S256',
    })}`;
    let fields: Record<string, string> | undefined;
    let code = '';
    for (let step = 0; step < 12 && !code; step += 1) {
      const res = await request(url, fields);
      fields = undefined;
      const location = res.headers.get('location');
      if (location) {
        const next = new URL(location, new URL(url, base));
        if (next.href.startsWith(REDIRECT)) code = next.searchParams.get('code') ?? '';
        url = next.href;
        continue;
      }
      const html = await res.text();
      const page = new URL(url, base);
      const uid = page.pathname.split('/')[3] ?? '';
      const action = `${page.origin}/oidc/interaction/${uid}`;
      if (html.includes('data-quantid="login-form"')) {
        url = `${action}/login`;
        fields = { identifier: 'connectuser', password: PASSWORD };
      } else if (html.includes('data-quantid="consent-form"')) {
        url = `${action}/confirm`;
        fields = {};
      } else {
        throw new Error(`unexpected page ${res.status}: ${html.slice(0, 200)}`);
      }
    }
    expect(code).not.toBe('');

    const form = (path: string, values: Record<string, string>) =>
      fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: 'quanty-mail', ...values }).toString(),
      });
    const tokens = (await (await form('/oidc/token', {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
      resource: RESOURCE,
    })).json()) as Record<string, string>;
    const api = async (path: string, token = tokens['access_token']) =>
      (await fetch(base + path, { headers: { authorization: `Bearer ${token}` } })).status;

    expect(await api('/v1/auth/me')).toBe(200);
    expect(await api('/v1/mail/threads')).toBe(200);
    expect(await api('/v1/api-keys')).toBe(403);
    expect(await api('/v1/mail/threads', tokens['id_token'])).toBe(401);
    expect((await form('/oidc/token/revocation', { token: tokens['refresh_token'] ?? '' })).status).toBe(200);
    expect(await api('/v1/mail/threads')).toBe(401);
  });
});
