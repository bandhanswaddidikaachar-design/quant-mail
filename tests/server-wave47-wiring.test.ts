import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';

const PASSWORD = 'Wave47-Correct-Horse-Battery-2026';
// Test-only literal; deliberately shaped so it does not match the secret scanner.
const KEY_SECRET = 'test-only-wave47-quant-id-key-secret-not-real-001';

const quantIdOptions = {
  dev: true,
  keySecret: KEY_SECRET,
  dbPath: ':memory:',
  clients: [
    {
      client_id: 'wave47-client',
      redirect_uris: ['https://client.test/cb'],
      token_endpoint_auth_method: 'none' as const,
      grant_types: ['authorization_code'],
      scope: 'openid',
    },
  ],
};

let tempDir = '';
let savedDataDir: string | undefined;
let savedQuantIdEnabled: string | undefined;
const activeServers: QuantMailServerInstance[] = [];

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'wave47-wiring-'));
  savedDataDir = process.env['QUANTMAIL_DATA_DIR'];
  savedQuantIdEnabled = process.env['QUANTID_ENABLED'];
  process.env['QUANTMAIL_DATA_DIR'] = tempDir;
  delete process.env['QUANTID_ENABLED'];
});

afterAll(() => {
  if (savedDataDir === undefined) delete process.env['QUANTMAIL_DATA_DIR'];
  else process.env['QUANTMAIL_DATA_DIR'] = savedDataDir;
  if (savedQuantIdEnabled === undefined) delete process.env['QUANTID_ENABLED'];
  else process.env['QUANTID_ENABLED'] = savedQuantIdEnabled;
  rmSync(tempDir, { recursive: true, force: true });
});

afterEach(async () => {
  while (activeServers.length > 0) {
    const app = activeServers.pop();
    if (app) await app.close();
  }
});

async function startServer(options: { quantId?: boolean; requireAuth?: boolean } = {}): Promise<{
  url: string;
  port: number;
}> {
  const app = createQuantMailServer({
    requireAuth: options.requireAuth ?? true,
    quantId: options.quantId === false ? false : quantIdOptions,
  });
  activeServers.push(app);
  const { url } = await app.listen(0, '127.0.0.1');
  return { url, port: Number(new URL(url).port) };
}

const postJson = (url: string, path: string, body: unknown, token?: string): Promise<Response> =>
  fetch(`${url}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

async function signup(url: string, handle: string): Promise<{ token: string; email: string; cookies: string[] }> {
  const email = `${handle}@example.com`;
  const startRes = await postJson(url, '/v1/auth/signup/start', { email });
  expect(startRes.status).toBe(200);
  const start = (await startRes.json()) as { code: string };
  const verifyRes = await postJson(url, '/v1/auth/signup/verify', { email, code: start.code });
  expect(verifyRes.status).toBe(200);
  const verify = (await verifyRes.json()) as { verificationToken: string };
  const completeRes = await postJson(url, '/v1/auth/signup/complete', {
    verificationToken: verify.verificationToken,
    handle,
    displayName: handle,
    password: PASSWORD,
  });
  expect(completeRes.status).toBe(200);
  const body = (await completeRes.json()) as { token: string };
  return { token: body.token, email, cookies: completeRes.headers.getSetCookie() };
}

function postJsonWithHost(
  port: number,
  path: string,
  body: unknown,
  host: string,
): Promise<{ status: number; setCookie: string[]; body: string }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          host,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            setCookie: res.headers['set-cookie'] ?? [],
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function cookiePair(setCookies: string[], name: string): string | undefined {
  const header = setCookies.find((value) => value.startsWith(`${name}=`));
  if (!header) return undefined;
  return header.split(';')[0];
}

describe('Wave 47 server wiring', () => {
  it('wires AI, push, /account and the qid_sso cookie hooks', async () => {
    const { url, port } = await startServer();

    const unauthAccount = await fetch(`${url}/account`, { redirect: 'manual' });
    expect(unauthAccount.status).toBe(303);
    expect(new URL(unauthAccount.headers.get('location') ?? '', url).pathname).toBe('/oidc/login');

    const unauthAi = await postJson(url, '/v1/ai/summarize-thread', { threadId: 'thread-1' });
    expect(unauthAi.status).toBe(401);

    const unauthPush = await postJson(url, '/v1/push/register', {
      token: 'ExponentPushToken[wave47-fake-token]',
      platform: 'ios',
    });
    expect(unauthPush.status).toBe(401);

    const alice = await signup(url, 'w47alice');
    expect(cookiePair(alice.cookies, 'qid_sso')).toBeDefined();

    const login = await postJsonWithHost(
      port,
      '/v1/auth/login',
      { identifier: 'w47alice', password: PASSWORD },
      'mail.quantmail.in',
    );
    expect(login.status).toBe(200);
    const ssoHeader = login.setCookie.find((value) => value.startsWith('qid_sso='));
    expect(ssoHeader).toBeDefined();
    expect(ssoHeader).toContain('Domain=quantmail.in');
    const ssoPair = cookiePair(login.setCookie, 'qid_sso');
    expect(ssoPair).toBeDefined();
    const loginBody = JSON.parse(login.body) as { token: string };

    const account = await fetch(`${url}/account`, {
      redirect: 'manual',
      headers: { cookie: ssoPair ?? '' },
    });
    expect(account.status).toBe(200);
    expect(await account.text()).toContain(alice.email);

    const unknownThread = await postJson(url, '/v1/ai/summarize-thread', { threadId: 'missing-thread' }, alice.token);
    expect(unknownThread.status).toBe(404);
    expect(((await unknownThread.json()) as { error: { code: string } }).error.code).toBe('THREAD_NOT_FOUND');

    const pushToken = 'ExponentPushToken[wave47-fake-token]';
    const register = await postJson(
      url,
      '/v1/push/register',
      { token: pushToken, platform: 'ios', deviceLabel: 'Wave47 test' },
      alice.token,
    );
    expect(register.status).toBe(200);
    const registered = (await register.json()) as { ok: boolean; id: string };
    expect(registered.ok).toBe(true);
    expect(typeof registered.id).toBe('string');

    const unregister = await fetch(`${url}/v1/push/register`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${alice.token}` },
      body: JSON.stringify({ token: pushToken }),
    });
    expect(unregister.status).toBe(200);
    expect(((await unregister.json()) as { ok: boolean; removed: boolean }).removed).toBe(true);

    const logout = await fetch(`${url}/v1/auth/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${loginBody.token}` },
    });
    expect(logout.status).toBe(200);
    const cleared = logout.headers.getSetCookie().find((value) => value.startsWith('qid_sso='));
    expect(cleared).toBeDefined();
    expect(cleared).toContain('Max-Age=0');
  }, 30_000);

  it('keeps AI/push auth and falls through /account when QuantID is disabled', async () => {
    const { url } = await startServer({ quantId: false, requireAuth: false });
    const user = await signup(url, 'w47bob');
    expect(cookiePair(user.cookies, 'qid_sso')).toBeUndefined();

    const loginRes = await postJson(url, '/v1/auth/login', { identifier: 'w47bob', password: PASSWORD });
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.getSetCookie().some((value) => value.startsWith('qid_sso='))).toBe(false);

    const account = await fetch(`${url}/account`, { redirect: 'manual' });
    expect(account.status).toBe(404);

    const unauthAi = await postJson(url, '/v1/ai/summarize-thread', { threadId: 'thread-1' });
    expect(unauthAi.status).toBe(401);

    const unauthPush = await postJson(url, '/v1/push/register', {
      token: 'ExponentPushToken[wave47-fake-token]',
      platform: 'android',
    });
    expect(unauthPush.status).toBe(401);
  }, 30_000);
});
