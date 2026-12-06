import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';
import { guardedLookup, isDisallowedHostLiteral, isPrivateNetworkAddress } from '../src/multi-account-sync.js';

const PASSWORD = 'Correct-Horse-Battery-Staple-2026';
// Hardcoded fallbacks that older builds used when no secret was configured. They are public,
// so tokens signed with them must never verify.
const OLD_SESSION_DEFAULT = 'qm-default-secret';
const OLD_UNSUBSCRIBE_DEFAULT = 'qm-secret-default-2026';
const ENV_KEYS = ['QUANTMAIL_AUTH_SECRET', 'QUANTMAIL_UNSUBSCRIBE_SECRET', 'QUANTMAIL_ALLOW_PRIVATE_HOSTS'] as const;

const activeServers: QuantMailServerInstance[] = [];
const helperServers: Server[] = [];
const tempDirs: string[] = [];
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) savedEnv[key] = value;
    delete process.env[key];
  }
});

afterEach(async () => {
  while (activeServers.length > 0) await activeServers.pop()?.close();
  while (helperServers.length > 0) {
    const srv = helperServers.pop();
    if (srv) await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
});

async function boot(options: Parameters<typeof createQuantMailServer>[0] = {}) {
  const app = createQuantMailServer(options);
  activeServers.push(app);
  const { url } = await app.listen(0, '127.0.0.1');
  return { app, url };
}

async function bootDurable() {
  const dir = mkdtempSync(join(tmpdir(), 'qm-security-'));
  tempDirs.push(dir);
  return boot({ authSecret: 'test-auth-secret-security-2026', dbPath: join(dir, 'quantmail.sqlite') });
}

function call(url: string, path: string, init: { method?: string; body?: unknown; token?: string } = {}) {
  return fetch(`${url}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: {
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

async function errorCode(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { error?: { code?: string } }).error?.code;
}

async function signup(url: string, handle: string): Promise<{ token: string; userId: string }> {
  const email = `${handle}@example.com`;
  const start = (await (await call(url, '/v1/auth/signup/start', { body: { email } })).json()) as { code: string };
  const verify = (await (await call(url, '/v1/auth/signup/verify', { body: { email, code: start.code } })).json()) as {
    verificationToken: string;
  };
  const res = await call(url, '/v1/auth/signup/complete', {
    body: { verificationToken: verify.verificationToken, handle, displayName: handle, password: PASSWORD },
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { token: string; user: { id: string } };
  return { token: json.token, userId: json.user.id };
}

function forgeLegacyToken(ownerId: string, secret: string): string {
  const payloadB64 = Buffer.from(JSON.stringify({ ownerId, role: 'admin' })).toString('base64url');
  return `${payloadB64}.${createHmac('sha256', secret).update(payloadB64).digest('base64url')}`;
}

function forgeJwt(ownerId: string, secret: string): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const nowSec = Math.floor(Date.now() / 1000);
  const payloadB64 = Buffer.from(JSON.stringify({ sub: ownerId, ownerId, iat: nowSec, exp: nowSec + 3600 })).toString(
    'base64url',
  );
  const sig = createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`).digest('base64url');
  return `${headerB64}.${payloadB64}.${sig}`;
}

async function startHelper(handler: Parameters<typeof createServer>[1]): Promise<{ url: string; hits: () => number }> {
  let count = 0;
  const srv = createServer((req, res) => {
    count += 1;
    handler?.(req, res);
  });
  helperServers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const { port } = srv.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, hits: () => count };
}

describe('security: default secrets', () => {
  it('rejects session tokens signed with the old hardcoded secret when no secret is configured', async () => {
    const { url } = await boot();
    for (const token of [forgeLegacyToken('usr_victim', OLD_SESSION_DEFAULT), forgeJwt('usr_victim', OLD_SESSION_DEFAULT)]) {
      const me = await call(url, '/v1/auth/me', { token });
      expect(me.status).toBe(401);
      expect(await errorCode(me)).toBe('INVALID_TOKEN');
    }
  });

  it('rejects unsubscribe tokens signed with the old hardcoded secret', async () => {
    const { app, url } = await boot();
    const data = 'usr_victim|someone@example.com|quantmail.in';
    const forged = `${Buffer.from(data).toString('base64url')}.${createHmac('sha256', OLD_UNSUBSCRIBE_DEFAULT)
      .update(data)
      .digest('base64url')}`;
    expect(app.developerApi.verifyUnsubscribeToken(forged).valid).toBe(false);
    const res = await call(url, `/v1/unsubscribe/${encodeURIComponent(forged)}`);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('INVALID_TOKEN');
  });
});

describe('security: /mcp/invoke', () => {
  it('requires authentication even without QUANTMAIL_AUTH_SECRET', async () => {
    const { app, url } = await boot();
    const invoke = (token?: string) =>
      call(url, '/mcp/invoke', { token, body: { tool: 'mail_search', arguments: { ownerId: 'usr_victim', q: '' } } });

    const anon = await invoke();
    expect(anon.status).toBe(401);
    expect(await errorCode(anon)).toBe('UNAUTHORIZED');
    expect((await invoke(forgeLegacyToken('usr_victim', OLD_SESSION_DEFAULT))).status).toBe(401);

    // The manifest stays public, and an authenticated caller still works.
    expect((await call(url, '/mcp')).status).toBe(200);
    const key = app.developerApi.createApiKey('usr_mcp', { name: 'mcp' });
    expect((await invoke(key.token)).status).toBe(200);
  });
});

describe('security: API key permissions and ownership', () => {
  it('limits sending_access keys to the send routes', async () => {
    const { app, url } = await boot();
    const sendKey = app.developerApi.createApiKey('usr_sender', { name: 'send only', permission: 'sending_access' });

    for (const [method, path, body] of [
      ['POST', '/v1/api-keys', { name: 'escalated', permission: 'full_access' }],
      ['POST', '/api/v1/api-keys', { name: 'escalated', permission: 'full_access' }],
      ['GET', '/v1/api-keys', undefined],
      ['POST', '/v1/webhooks', { url: 'https://hooks.example.com/x' }],
      ['GET', '/v1/accounts', undefined],
    ] as const) {
      const res = await call(url, path, { method, body, token: sendKey.token });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await errorCode(res)).toBe('INSUFFICIENT_PERMISSION');
    }

    const fullKey = app.developerApi.createApiKey('usr_sender', { name: 'full' });
    expect((await call(url, '/v1/api-keys', { token: fullKey.token })).status).toBe(200);
  });

  it('does not let one owner revoke another owner\u2019s API key', async () => {
    const { app, url } = await boot();
    const victimKey = app.developerApi.createApiKey('usr_victim', { name: 'victim' });
    const attackerKey = app.developerApi.createApiKey('usr_attacker', { name: 'attacker' });

    for (const path of [`/v1/api-keys/${victimKey.id}`, `/v1/api-keys/${victimKey.id}?ownerId=usr_victim`]) {
      const res = await call(url, path, { method: 'DELETE', token: attackerKey.token });
      expect(res.status).toBe(404);
      expect(await errorCode(res)).toBe('API_KEY_NOT_FOUND');
    }
    expect(app.developerApi.revokeApiKey('usr_attacker', victimKey.id)).toBe(false);
    expect(app.developerApi.verifyApiKey(victimKey.token).valid).toBe(true);

    expect((await call(url, `/v1/api-keys/${victimKey.id}`, { method: 'DELETE', token: victimKey.token })).status).toBe(200);
    expect(app.developerApi.verifyApiKey(victimKey.token).valid).toBe(false);
  });
});

describe('security: SSRF guard', () => {
  it('classifies private and public addresses', () => {
    for (const address of [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.5.4',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::',
      '[::1]',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '64:ff9b::a00:1',
      '2002:a00:1::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1%eth0',
      'ff02::1',
    ]) {
      expect(isPrivateNetworkAddress(address), address).toBe(true);
    }
    for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
      expect(isPrivateNetworkAddress(address), address).toBe(false);
    }
    expect(isDisallowedHostLiteral('localhost')).toBe(true);
    expect(isDisallowedHostLiteral('api.localhost')).toBe(true);
    expect(isDisallowedHostLiteral('[::1]')).toBe(true);
    expect(isDisallowedHostLiteral('example.com')).toBe(false);
  });

  it('refuses to resolve a hostname that points at loopback', async () => {
    const error = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      guardedLookup('localhost', {}, (err) => resolve(err));
    });
    expect((error as { code?: string } | null)?.code).toBe('HOST_NOT_ALLOWED');
  });

  it('rejects webhooks that target private hosts', async () => {
    const { app, url } = await boot();
    const key = app.developerApi.createApiKey('usr_hooks', { name: 'hooks' });
    for (const target of [
      'http://127.0.0.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://10.0.0.1/',
      'http://localhost:8080/',
      'http://[::ffff:127.0.0.1]/',
    ]) {
      const res = await call(url, '/v1/webhooks', { token: key.token, body: { url: target } });
      expect(res.status, target).toBe(400);
      expect(await errorCode(res)).toBe('INVALID_WEBHOOK_URL');
    }
    expect((await call(url, '/v1/webhooks', { token: key.token, body: { url: 'https://hooks.example.com/x' } })).status).toBe(
      201,
    );
  });

  it('does not follow redirects when delivering a webhook', async () => {
    process.env['QUANTMAIL_ALLOW_PRIVATE_HOSTS'] = '1';
    const { app } = await boot();
    const internal = await startHelper((_req, res) => res.end('internal'));
    const hook = await startHelper((_req, res) => {
      res.writeHead(302, { location: `${internal.url}/admin` });
      res.end();
    });
    app.developerApi.createWebhook('usr_hooks', { url: `${hook.url}/hook`, events: ['email.unsubscribed'] });
    await app.developerApi.dispatchWebhookEvent('usr_hooks', 'email.unsubscribed', { email: 'a@example.com' });
    expect(hook.hits()).toBe(1);
    expect(internal.hits()).toBe(0);
  });

  it('blocks IMAP and SMTP probes to private hosts without leaking host details', async () => {
    const { app } = await boot();
    const result = await app.accountSync.testAccountConnection({
      credentials: { imapHost: '127.0.0.1', smtpHost: '10.0.0.1', username: 'u@example.com', password: 'pw' },
      timeoutMs: 2000,
    });
    expect(result.imap).toEqual({ ok: false, error: 'HOST_NOT_ALLOWED' });
    expect(result.smtp).toEqual({ ok: false, error: 'HOST_NOT_ALLOWED' });
  });
});

describe('security: local mailbox delivery', { timeout: 30_000 }, () => {
  it('never routes mail for an address into another owner\u2019s account row', async () => {
    const { app, url } = await bootDurable();
    const alice = await signup(url, 'alice');
    const mallory = await signup(url, 'mallory');
    const now = new Date().toISOString();
    // A persisted row that claims a local address the attacker does not own.
    app.sqliteStore?.upsertAccount({
      accountId: 'acc_squat',
      ownerId: mallory.userId,
      provider: 'QUANT_MOX',
      email: 'ghost@quantmail.in',
      displayName: 'Ghost',
      encryptedCredentials: {},
      createdAt: now,
      updatedAt: now,
    });

    const sent = await call(url, '/v1/mail/send', {
      token: alice.token,
      body: { to: ['ghost@quantmail.in'], subject: 'For the ghost only', body: 'private' },
    });
    expect(sent.status).toBeLessThan(500);

    const res = await call(url, '/v1/mail/threads', { token: mallory.token });
    expect(res.status).toBe(200);
    const threads = ((await res.json()) as { threads: Array<{ subject: string }> }).threads;
    expect(threads.map((t) => t.subject)).not.toContain('For the ghost only');
  });

  it('reports hasAttachments on thread summaries', async () => {
    const { url } = await bootDurable();
    const alice = await signup(url, 'alice');
    await signup(url, 'bob');
    const send = (subject: string, extra: Record<string, unknown> = {}) =>
      call(url, '/v1/mail/send', { token: alice.token, body: { to: ['bob@quantmail.in'], subject, body: 'x', ...extra } });
    expect((await send('Plain one')).status).toBe(201);
    expect(
      (await send('With file', { attachments: [{ filename: 'hi.txt', contentType: 'text/plain', contentBase64: 'aGVsbG8=' }] }))
        .status,
    ).toBe(201);

    const res = await call(url, '/v1/mail/threads', { token: alice.token });
    const threads = ((await res.json()) as { threads: Array<{ subject: string; hasAttachments?: boolean }> }).threads;
    expect(threads.find((t) => t.subject === 'With file')?.hasAttachments).toBe(true);
    expect(threads.find((t) => t.subject === 'Plain one')?.hasAttachments).toBe(false);
  });
});

describe('security: public endpoints', () => {
  it('escapes the unsubscribe page and rejects malformed token encoding', async () => {
    const { app, url } = await boot();
    const token = app.developerApi.createUnsubscribeToken('usr_list', '<img src=x onerror=alert(1)>@x.test', '<script>alert(1)</script>');
    const page = await call(url, `/v1/unsubscribe/${encodeURIComponent(token)}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;');

    const bad = await call(url, '/v1/unsubscribe/%E0%A4%A');
    expect(bad.status).toBe(400);
    expect(await errorCode(bad)).toBe('INVALID_TOKEN');
  });

  it('rate limits handle availability checks', async () => {
    const { url } = await boot();
    const statuses: number[] = [];
    for (let batch = 0; batch < 4; batch += 1) {
      const results = await Promise.all(
        Array.from({ length: 30 }, (_, i) => call(url, `/v1/auth/check-handle?handle=probe${batch}x${i}`)),
      );
      statuses.push(...results.map((r) => r.status));
    }
    expect(statuses.every((s) => s === 200)).toBe(true);
    const limited = await call(url, '/v1/auth/check-handle?handle=oneMore');
    expect(limited.status).toBe(429);
    expect(await errorCode(limited)).toBe('RATE_LIMITED');
  });
});

describe('security: sender address ownership', { timeout: 30_000 }, () => {
  it('refuses accounts and aliases on addresses the caller does not own', async () => {
    const { url } = await bootDurable();
    const alice = await signup(url, 'alice');
    await signup(url, 'bob');

    const squatMox = await call(url, '/v1/accounts', {
      token: alice.token,
      body: { provider: 'QUANT_MOX', email: 'bob@quantmail.in', credentials: { moxApiKey: 'qm_mox_x' } },
    });
    expect(squatMox.status).toBe(403);
    expect(await errorCode(squatMox)).toBe('LOCAL_DOMAIN_RESERVED');

    const squatImap = await call(url, '/v1/accounts', {
      token: alice.token,
      body: {
        provider: 'CUSTOM_IMAP',
        email: 'postmaster@quantmail.in',
        credentials: { imapHost: 'imap.example.test', username: 'u', password: 'p' },
      },
    });
    expect(squatImap.status).toBe(403);
    expect(await errorCode(squatImap)).toBe('LOCAL_DOMAIN_RESERVED');

    const localAlias = await call(url, '/v1/accounts', {
      token: alice.token,
      body: {
        provider: 'CUSTOM_IMAP',
        email: 'alice@example.test',
        aliases: [{ email: 'bob@quantmail.in', verified: true }],
        credentials: { imapHost: 'imap.example.test', username: 'u', password: 'p' },
      },
    });
    expect(localAlias.status).toBe(403);

    // An external alias is stored, but the caller's verified:true is ignored.
    const external = await call(url, '/v1/accounts', {
      token: alice.token,
      body: {
        provider: 'CUSTOM_IMAP',
        email: 'alice@example.test',
        aliases: [{ email: 'ceo@victim.example', verified: true }],
        credentials: { imapHost: 'imap.example.test', username: 'u', password: 'p' },
      },
    });
    expect(external.status).toBe(201);
    const account = ((await external.json()) as { account: { aliases: Array<{ email: string; verified: boolean }> } })
      .account;
    expect(account.aliases.find((a) => a.email === 'ceo@victim.example')?.verified).toBe(false);
  });

  it('refuses to send as another mailbox or an unverified domain', async () => {
    const { url } = await bootDurable();
    const alice = await signup(url, 'alice');
    await signup(url, 'bob');

    const spoofCompose = await call(url, '/v1/mail/send', {
      token: alice.token,
      body: { from: 'bob@quantmail.in', to: ['bob@quantmail.in'], subject: 'spoof', body: 'x' },
    });
    expect(spoofCompose.status).toBe(403);

    for (const from of ['bob@quantmail.in', 'Bob <bob@quantmail.in>', 'ceo@victim.example']) {
      const res = await call(url, '/v1/emails', {
        token: alice.token,
        body: { from, to: ['bob@quantmail.in'], subject: 'spoof', text: 'x' },
      });
      expect(res.status).toBe(403);
      expect(await errorCode(res)).toBe('UNAUTHORIZED_FROM_ALIAS');
    }

    const batch = await call(url, '/v1/emails/batch', {
      token: alice.token,
      body: [{ from: 'bob@quantmail.in', to: ['bob@quantmail.in'], subject: 'spoof', text: 'x' }],
    });
    expect(batch.status).toBe(403);
    expect(await errorCode(batch)).toBe('UNAUTHORIZED_FROM_ALIAS');
  });
});

describe('security: signup verification limits', { timeout: 30_000 }, () => {
  it('locks a code after repeated failures and limits code requests per email', async () => {
    const { url } = await bootDurable();
    const email = 'target@example.com';
    const start = async () => call(url, '/v1/auth/signup/start', { body: { email } });
    const verify = (code: string) => call(url, '/v1/auth/signup/verify', { body: { email, code } });

    const first = (await (await start()).json()) as { code: string };
    const wrong = first.code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i += 1) {
      const res = await verify(wrong);
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe('INVALID_VERIFICATION_CODE');
    }
    // The right code no longer helps once the attempt budget is spent.
    const locked = await verify(first.code);
    expect(locked.status).toBe(429);
    expect(await errorCode(locked)).toBe('VERIFICATION_LOCKED');

    // A fresh code resets the budget.
    const second = (await (await start()).json()) as { code: string };
    expect((await verify(second.code)).status).toBe(200);

    // Five code requests per email per hour; this email has used two.
    for (let i = 0; i < 3; i += 1) expect((await start()).status).toBe(200);
    const limited = await start();
    expect(limited.status).toBe(429);
    expect(await errorCode(limited)).toBe('RATE_LIMITED');
  });
});

describe('security: owner id resolution', { timeout: 30_000 }, () => {
  it('refuses id-shaped handles and resolves an exact user id before any handle', async () => {
    const { app, url } = await bootDurable();
    const alice = await signup(url, 'alice');

    const probe = (await (await call(url, `/v1/auth/check-handle?handle=${alice.userId}`)).json()) as { available: boolean };
    expect(probe.available).toBe(false);

    const email = 'mallory@example.com';
    const start = (await (await call(url, '/v1/auth/signup/start', { body: { email } })).json()) as { code: string };
    const verify = (await (await call(url, '/v1/auth/signup/verify', { body: { email, code: start.code } })).json()) as {
      verificationToken: string;
    };
    const squat = await call(url, '/v1/auth/signup/complete', {
      body: { verificationToken: verify.verificationToken, handle: alice.userId, password: PASSWORD },
    });
    expect(squat.status).toBe(400);
    expect(await errorCode(squat)).toBe('HANDLE_UNAVAILABLE');

    // Even if such a row exists (older data), the id lookup wins.
    const now = new Date().toISOString();
    app.sqliteStore?.createUser({
      id: 'usr_mallory_legacy',
      email: 'legacy@example.com',
      handle: alice.userId.toLowerCase(),
      passwordHash: 'x',
      displayName: 'Mallory',
      avatarUrl: null,
      createdAt: now,
      updatedAt: now,
    });
    // The auth layer pins ownerId to alice's id; resolveOwnerId must not map it to the legacy row.
    const res = await call(url, `/v1/accounts?ownerId=${encodeURIComponent(alice.userId)}`, { token: alice.token });
    expect(res.status).toBe(200);
    const accounts = ((await res.json()) as { accounts: Array<{ ownerId: string; email: string }> }).accounts;
    expect(accounts.length).toBeGreaterThan(0);
    expect(accounts.every((a) => a.ownerId === alice.userId)).toBe(true);
  });
});

describe('security: sending domain DKIM claims', { timeout: 30_000 }, () => {
  it('never signs with a key from an unverified or platform domain claim', async () => {
    const { app, url } = await bootDurable();
    const mallory = await signup(url, 'mallory');

    const platform = await call(url, '/v1/domains', { token: mallory.token, body: { name: 'quantmail.in' } });
    expect(platform.status).toBe(403);
    expect(await errorCode(platform)).toBe('DOMAIN_RESERVED');

    // A pending claim on someone else's domain must not supply DKIM keys.
    const claim = await call(url, '/v1/domains', { token: mallory.token, body: { name: 'victim-corp.example' } });
    expect(claim.status).toBe(201);
    const claimed = (await claim.json()) as { id: string; status: string };
    expect(claimed.status).toBe('pending');
    expect(app.developerApi.findDomainDkim('victim-corp.example')).toBeUndefined();

    // Once DNS proves control, the owner's key is used, and only for that owner.
    const ready = async () => ({ ready: true, score: 100, grade: 'A+' }) as never;
    await app.developerApi.verifyDomain(mallory.userId, claimed.id, ready);
    expect(app.developerApi.findDomainDkim('victim-corp.example')).toBeDefined();
    expect(app.developerApi.findDomainDkim('victim-corp.example', mallory.userId)).toBeDefined();
    expect(app.developerApi.findDomainDkim('victim-corp.example', 'usr_someone_else')).toBeUndefined();
    expect(app.developerApi.isVerifiedDomainOwner(mallory.userId, 'victim-corp.example')).toBe(true);
    expect(app.developerApi.isVerifiedDomainOwner('usr_someone_else', 'victim-corp.example')).toBe(false);
  });
});
