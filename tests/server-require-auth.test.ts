import { afterEach, describe, expect, it } from 'vitest';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';

const activeServers: QuantMailServerInstance[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
  }
});

async function startServer(): Promise<string> {
  // No authSecret: mirrors production, where QUANTMAIL_AUTH_SECRET is unset.
  const app = createQuantMailServer({ requireAuth: true });
  activeServers.push(app);
  const { url } = await app.listen(0, '127.0.0.1');
  return url;
}

const post = (url: string, path: string, body: unknown, token?: string) =>
  fetch(`${url}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

async function signup(url: string, handle: string): Promise<{ token: string; userId: string; accountId?: string }> {
  const email = `${handle}@example.com`;
  const start = (await (await post(url, '/v1/auth/signup/start', { email })).json()) as { code: string };
  const verify = (await (await post(url, '/v1/auth/signup/verify', { email, code: start.code })).json()) as {
    verificationToken: string;
  };
  const res = await post(url, '/v1/auth/signup/complete', {
    verificationToken: verify.verificationToken,
    handle,
    displayName: handle,
    password: 'Correct-Horse-Battery-Staple-2026',
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { token: string; user: { id: string }; account?: { accountId: string } };
  return { token: json.token, userId: json.user.id, accountId: json.account?.accountId };
}

describe('requireAuth without QUANTMAIL_AUTH_SECRET', () => {
  it('rejects anonymous mailbox reads and keeps public routes open', async () => {
    const url = await startServer();

    for (const path of [
      '/v1/mail/threads?ownerId=founder-1&folder=INBOX',
      '/v1/accounts?ownerId=founder-1',
      '/v1/api-keys?ownerId=founder-1',
      '/v1/mail/drafts?ownerId=founder-1',
    ]) {
      const res = await fetch(`${url}${path}`);
      expect(res.status, path).toBe(401);
    }

    const mcp = await post(url, '/mcp/invoke', { tool: 'mail_search', arguments: { ownerId: 'founder-1' } });
    expect(mcp.status).toBe(401);

    expect((await fetch(`${url}/health`)).status).toBe(200);
    expect((await fetch(`${url}/mcp`)).status).toBe(200);
    expect((await fetch(`${url}/.well-known/mta-sts.txt`)).status).not.toBe(401);
    expect((await post(url, '/v1/auth/signup/start', { email: 'public@example.com' })).status).toBe(200);
  });

  it('keeps health public but serves only the authenticated owner’s stats, even in dev mode', async () => {
    const app = createQuantMailServer({ requireAuth: false });
    activeServers.push(app);
    const { url } = await app.listen(0, '127.0.0.1');
    const alice = await signup(url, 'healthalice');
    const bob = await signup(url, 'healthbob');
    const draft = await post(url, '/v1/mail/drafts', { to: ['a@example.com'], body: 'private' }, alice.token);
    expect(draft.status).toBe(201);

    const health = await fetch(`${url}/health?ownerId=${alice.userId}`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      status: 'ok', service: 'quant-mail', version: expect.any(String), timestamp: expect.any(String),
    });
    expect((await fetch(`${url}/v1/health/stats?ownerId=${alice.userId}`)).status).toBe(401);
    const stats = async (token: string) => {
      const res = await fetch(`${url}/api/v1/health/stats?ownerId=${alice.userId}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toContain('no-store');
      return (await res.json() as { stats: Record<string, number> }).stats;
    };
    expect(await stats(alice.token)).toMatchObject({ accounts: 1, drafts: 1 });
    expect(await stats(bob.token)).toMatchObject({ accounts: 1, drafts: 0 });
  });

  it('rejects forged bearer tokens', async () => {
    const url = await startServer();
    const res = await fetch(`${url}/v1/accounts`, { headers: { authorization: 'Bearer not-a-real-token' } });
    expect(res.status).toBe(401);
  });

  it('pins every request to the authenticated owner', async () => {
    const url = await startServer();
    const alice = await signup(url, 'alicepin');
    const bob = await signup(url, 'bobpin');

    // Alice creates a draft while claiming to be Bob; it must land in Alice's mailbox.
    const draftRes = await post(
      url,
      '/v1/mail/drafts',
      { ownerId: bob.userId, to: ['x@example.com'], subject: 'pinned', body: 'hi' },
      alice.token,
    );
    expect(draftRes.status).toBe(201);
    const { draft } = (await draftRes.json()) as { draft: { ownerId: string } };
    expect(draft.ownerId).toBe(alice.userId);

    // Bob asks for his drafts with ?ownerId=alice; he must only see his own (none).
    const bobView = (await (
      await fetch(`${url}/v1/mail/drafts?ownerId=${encodeURIComponent(alice.userId)}`, {
        headers: { authorization: `Bearer ${bob.token}` },
      })
    ).json()) as { total: number };
    expect(bobView.total).toBe(0);

    const aliceView = (await (
      await fetch(`${url}/v1/mail/drafts?ownerId=founder-1`, {
        headers: { authorization: `Bearer ${alice.token}` },
      })
    ).json()) as { total: number };
    expect(aliceView.total).toBe(1);
  });
});

describe('account test / resume routes', () => {
  it('requires auth', async () => {
    const url = await startServer();
    expect((await post(url, '/v1/accounts/test', { credentials: {} })).status).toBe(401);
    expect((await post(url, '/v1/accounts/acc_x/test', {})).status).toBe(401);
    expect((await post(url, '/v1/accounts/acc_x/resume', {})).status).toBe(401);
  });

  it('reports missing credentials without probing or saving anything', async () => {
    const url = await startServer();
    const alice = await signup(url, 'aliceprobe');
    const res = await post(url, '/v1/accounts/test', {}, alice.token);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      imap: { ok: boolean; error?: string };
      smtp: { ok: boolean; error?: string };
    };
    expect(json.ok).toBe(false);
    expect(json.imap).toEqual({ ok: false, error: 'MISSING_CREDENTIALS' });
    expect(json.smtp).toEqual({ ok: false, error: 'MISSING_CREDENTIALS' });

    const before = (await (
      await fetch(`${url}/v1/accounts`, { headers: { authorization: `Bearer ${alice.token}` } })
    ).json()) as { accounts?: unknown[] } | unknown[];
    const list = Array.isArray(before) ? before : (before.accounts ?? []);
    expect(list.every((a) => (a as { provider?: string }).provider !== 'CUSTOM_IMAP')).toBe(true);
  });

  it('returns 404 for unknown accounts on test and resume', async () => {
    const url = await startServer();
    const alice = await signup(url, 'alicemissing');
    for (const path of ['/v1/accounts/acc_does_not_exist/test', '/v1/accounts/acc_does_not_exist/resume']) {
      const res = await post(url, path, {}, alice.token);
      expect(res.status, path).toBe(404);
      const json = (await res.json()) as { error?: { code?: string } };
      expect(json.error?.code).toBe('ACCOUNT_NOT_FOUND');
    }
  });

  it("cannot test or resume another user's account", async () => {
    const url = await startServer();
    const alice = await signup(url, 'aliceowner');
    const bob = await signup(url, 'bobintruder');

    expect(alice.accountId, 'signup provisions a mailbox').toBeTruthy();
    const aliceAccount = alice.accountId!;

    for (const path of [`/v1/accounts/${aliceAccount}/test`, `/v1/accounts/${aliceAccount}/resume`]) {
      // Bob even claims to be Alice; ownerId is pinned to Bob's session.
      const res = await post(url, `${path}?ownerId=${encodeURIComponent(alice.userId)}`, { ownerId: alice.userId }, bob.token);
      expect([403, 404], path).toContain(res.status);
    }
  });
});

describe('local @quantmail.in delivery', () => {
  it('delivers mail between two local users without SMTP and rejects unknown local mailboxes', async () => {
    const url = await startServer();
    const alice = await signup(url, 'alicelocal');
    const bob = await signup(url, 'boblocal');

    const sent = await post(
      url,
      '/v1/mail/send',
      { from: 'alicelocal@quantmail.in', to: ['boblocal@quantmail.in'], subject: 'Local hello', body: 'Hi Bob' },
      alice.token,
    );
    expect(sent.status, await sent.clone().text()).toBe(201);

    const inboxRes = await fetch(`${url}/v1/mail/threads?folder=INBOX`, {
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(inboxRes.status).toBe(200);
    const inbox = (await inboxRes.json()) as { threads: Array<{ subject: string; primarySender?: string }> };
    const thread = inbox.threads.find((t) => t.subject === 'Local hello');
    expect(thread, 'bob receives the message').toBeTruthy();
    expect(thread?.primarySender).toContain('alicelocal@quantmail.in');

    const ghost = await post(
      url,
      '/v1/mail/send',
      { from: 'alicelocal@quantmail.in', to: ['nobody-here@quantmail.in'], subject: 'x', body: 'y' },
      alice.token,
    );
    expect(ghost.status).toBe(422);
    expect(((await ghost.json()) as { error: { code: string } }).error.code).toBe('NO_LOCAL_MAILBOX');
  });

  it('routes postmaster@ and abuse@ to QUANTMAIL_POSTMASTER_HANDLE, and rejects them when unset', async () => {
    const previous = process.env['QUANTMAIL_POSTMASTER_HANDLE'];
    try {
      delete process.env['QUANTMAIL_POSTMASTER_HANDLE'];
      const plainUrl = await startServer();
      const sender = await signup(plainUrl, 'alicenopm');
      const rejected = await post(
        plainUrl,
        '/v1/mail/send',
        { from: 'alicenopm@quantmail.in', to: ['postmaster@quantmail.in'], subject: 'x', body: 'y' },
        sender.token,
      );
      expect(rejected.status).toBe(422);

      process.env['QUANTMAIL_POSTMASTER_HANDLE'] = '@AdminPm';
      const url = await startServer();
      const alice = await signup(url, 'alicepm');
      const admin = await signup(url, 'adminpm');
      for (const [to, subject] of [
        ['postmaster@quantmail.in', 'Postmaster report'],
        ['Abuse@QuantMail.in', 'Abuse report'],
      ] as const) {
        const sent = await post(url, '/v1/mail/send', { from: 'alicepm@quantmail.in', to: [to], subject, body: 'hi' }, alice.token);
        expect(sent.status, await sent.clone().text()).toBe(201);
      }
      const res = await fetch(`${url}/v1/mail/threads?folder=INBOX`, { headers: { authorization: `Bearer ${admin.token}` } });
      const subjects = ((await res.json()) as { threads: Array<{ subject: string }> }).threads.map((t) => t.subject);
      expect(subjects).toEqual(expect.arrayContaining(['Postmaster report', 'Abuse report']));
    } finally {
      if (previous === undefined) delete process.env['QUANTMAIL_POSTMASTER_HANDLE'];
      else process.env['QUANTMAIL_POSTMASTER_HANDLE'] = previous;
    }
  });

  it('routes replies sent to the shared no-reply sender back to the original sender', async () => {
    const url = await startServer();
    const alice = await signup(url, 'alicereply');
    const bob = await signup(url, 'bobreply');
    const auth = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

    const sent = await post(
      url,
      '/v1/mail/send',
      { from: 'alicereply@quantmail.in', to: ['bobreply@quantmail.in'], subject: 'Original', body: 'hello' },
      alice.token,
    );
    expect(sent.status, await sent.clone().text()).toBe(201);
    const sentList = (await (await fetch(`${url}/v1/mail/threads?folder=SENT`, auth(alice.token))).json()) as {
      threads: Array<{ threadId: string; subject: string }>;
    };
    const sentThread = sentList.threads.find((t) => t.subject === 'Original');
    expect(sentThread, 'alice has a sent copy').toBeTruthy();
    const detail = (await (await fetch(`${url}/v1/mail/threads/${sentThread!.threadId}`, auth(alice.token))).json()) as {
      thread: { messages: Array<{ messageId: string; folder: string }> };
    };
    const originalId = detail.thread.messages.find((m) => m.folder === 'SENT')?.messageId;
    expect(originalId).toBeTruthy();

    // Bob's client replied to the fallback From address instead of Reply-To.
    const reply = await post(
      url,
      '/v1/mail/send',
      { from: 'bobreply@quantmail.in', to: ['no-reply@quantmail.in'], subject: 'Re: Original', body: 'got it', inReplyTo: originalId },
      bob.token,
    );
    expect(reply.status, await reply.clone().text()).toBe(201);
    const aliceInbox = (await (await fetch(`${url}/v1/mail/threads?folder=INBOX`, auth(alice.token))).json()) as {
      threads: Array<{ subject: string; primarySender?: string }>;
    };
    expect(aliceInbox.threads.some((t) => t.primarySender?.includes('bobreply@quantmail.in'))).toBe(true);

    // A message to no-reply@ that answers nothing is accepted and dropped, never bounced.
    const stray = await post(
      url,
      '/v1/mail/send',
      { from: 'bobreply@quantmail.in', to: ['no-reply@quantmail.in'], subject: 'Hi', body: 'nobody home' },
      bob.token,
    );
    expect(stray.status, await stray.clone().text()).toBe(201);
  });
});
