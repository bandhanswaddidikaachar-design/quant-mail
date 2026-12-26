/**
 * "Connect QuantMail": the quanty-mail client gets a scoped token that stops working when revoked,
 * and no other client's token is accepted by the API check.
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveQuantIdConfig, type QuantIdAccountPort } from '../src/quant-id/config.js';
import { createQuantIdHandler } from '../src/quant-id/index.js';

const USER = { id: 'usr_mail', email: 'owner@example.com', handle: 'owner', displayName: 'Owner' };
const REDIRECT = 'https://sender.test/a/connect/callback';
const RESOURCE = 'https://mail.quantmail.in';
const VERIFIER = 'v'.repeat(64);
const SCOPE = 'openid email offline_access mail.read mail.draft mail.send calendar.read calendar.write contacts.read';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function start() {
  const client = (id: string) => ({
    client_id: id,
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: 'none' as const,
    grant_types: ['authorization_code', 'refresh_token'],
    resources: [RESOURCE],
    scope: SCOPE,
  });
  const config = resolveQuantIdConfig({
    dev: true,
    keySecret: 'test-only-quant-id-key-secret-not-real-0001',
    dbPath: ':memory:',
    clients: [client('quanty-mail'), client('other-app')],
  });
  if (!config) throw new Error('Quant ID is disabled');
  const port: QuantIdAccountPort = {
    authenticate: async () => USER,
    accountIdFor: () => USER.id,
    findAccount: (id) => (id === USER.id ? USER : null),
  };
  const handler = createQuantIdHandler(config, port);
  const server = createServer((req, res) => void handler.handle(req, res, req.url ?? '/'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await handler.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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

  /** Signs in and allows; returns the consent page shown and the code. */
  const connect = async (clientId: string) => {
    let url = `${base}/oidc/auth?${new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: REDIRECT,
      scope: SCOPE,
      resource: RESOURCE,
      state: 's',
      code_challenge: createHash('sha256').update(VERIFIER).digest('base64url'),
      code_challenge_method: 'S256',
    })}`;
    let fields: Record<string, string> | undefined;
    let consent = '';
    for (let step = 0; step < 12; step += 1) {
      const res = await request(url, fields);
      fields = undefined;
      const location = res.headers.get('location');
      if (location) {
        const next = new URL(location, new URL(url, base));
        if (next.href.startsWith(REDIRECT)) return { consent, code: next.searchParams.get('code') ?? '' };
        url = next.href;
        continue;
      }
      const html = await res.text();
      const page = new URL(url, base);
      const uid = page.pathname.split('/')[3] ?? '';
      const action = `${page.origin}/oidc/interaction/${uid}`;
      if (html.includes('data-quantid="account-chooser"')) {
        url = `${action}/choose`;
        fields = { uid, account: USER.id };
      } else if (html.includes('data-quantid="login-form"')) {
        url = `${action}/login`;
        fields = { identifier: 'owner', password: 'x' };
      } else if (html.includes('data-quantid="consent-form"')) {
        consent = html;
        url = `${action}/confirm`;
        fields = {};
      } else {
        throw new Error(`unexpected page ${res.status}: ${html.slice(0, 200)}`);
      }
    }
    throw new Error('did not reach the redirect_uri');
  };

  const token = async (clientId: string, grant: Record<string, string>) => {
    const res = await fetch(`${base}/oidc/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, resource: RESOURCE, ...grant }).toString(),
    });
    return { status: res.status, body: (await res.json()) as Record<string, string> };
  };
  const exchange = (clientId: string, code: string) =>
    token(clientId, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: VERIFIER });
  const revoke = (value: string) =>
    fetch(`${base}/oidc/token/revocation`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: 'quanty-mail', token: value }).toString(),
    });

  return { handler, connect, token, exchange, revoke };
}

describe('quanty-mail API access', { timeout: 30_000 }, () => {
  it('names each permission, and the token carries exactly those scopes', async () => {
    const world = await start();
    const first = await world.connect('quanty-mail');
    for (const scope of ['mail.read', 'mail.draft', 'mail.send', 'calendar.read', 'calendar.write', 'contacts.read']) {
      expect(first.consent).toContain(`data-scope="${scope}"`);
    }
    const tokens = await world.exchange('quanty-mail', first.code);
    expect(tokens.status).toBe(200);
    const access = await world.handler.verifyApiAccessToken(tokens.body['access_token'] ?? '');
    expect(access).toMatchObject({ ownerId: USER.id, clientId: 'quanty-mail' });
    expect(access?.scopes.sort()).toEqual(
      ['calendar.read', 'calendar.write', 'contacts.read', 'mail.draft', 'mail.read', 'mail.send'],
    );
    expect(await world.handler.verifyApiAccessToken(tokens.body['id_token'] ?? '')).toBeNull();
    expect(await world.handler.verifyApiAccessToken('nonsense')).toBeNull();

    // Connecting again still lists what is being allowed.
    expect((await world.connect('quanty-mail')).consent).toContain('data-scope="mail.send"');
  });

  it('refuses another client with the same scopes', async () => {
    const world = await start();
    const tokens = await world.exchange('other-app', (await world.connect('other-app')).code);
    expect(tokens.status).toBe(200);
    expect(await world.handler.verifyApiAccessToken(tokens.body['access_token'] ?? '')).toBeNull();
  });

  it('rotates the refresh token and ends the grant when an old one is reused', async () => {
    const world = await start();
    const first = await world.exchange('quanty-mail', (await world.connect('quanty-mail')).code);
    const old = first.body['refresh_token'] ?? '';
    const second = await world.token('quanty-mail', { grant_type: 'refresh_token', refresh_token: old });
    expect(second.status).toBe(200);
    expect(second.body['refresh_token']).not.toBe(old);
    expect(await world.handler.verifyApiAccessToken(second.body['access_token'] ?? '')).not.toBeNull();
    expect((await world.token('quanty-mail', { grant_type: 'refresh_token', refresh_token: old })).status).toBe(400);
    expect(await world.handler.verifyApiAccessToken(second.body['access_token'] ?? '')).toBeNull();
  });

  it('stops on disconnect and on an account-wide sign-out', async () => {
    const world = await start();
    const first = await world.exchange('quanty-mail', (await world.connect('quanty-mail')).code);
    expect((await world.revoke(first.body['refresh_token'] ?? '')).status).toBe(200);
    expect(await world.handler.verifyApiAccessToken(first.body['access_token'] ?? '')).toBeNull();

    const again = await world.exchange('quanty-mail', (await world.connect('quanty-mail')).code);
    expect(await world.handler.verifyApiAccessToken(again.body['access_token'] ?? '')).not.toBeNull();
    world.handler.revokeAccount(USER.id);
    expect(await world.handler.verifyApiAccessToken(again.body['access_token'] ?? '')).toBeNull();
  });
});
