import { afterEach, describe, expect, it, vi } from 'vitest';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';

const AUTH_SECRET = 'test-auth-secret-system-send-limit-2026';
const PASSWORD = 'Correct-Horse-Battery-Staple-2026';
const apps: QuantMailServerInstance[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (apps.length > 0) await apps.pop()?.close();
});

async function boot(systemSendLimits: { perHour: number; perDay: number }) {
  const app = createQuantMailServer({ authSecret: AUTH_SECRET, systemSendLimits });
  apps.push(app);
  const { url } = await app.listen(0, '127.0.0.1');
  return { url };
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

async function signup(url: string, handle: string): Promise<string> {
  const email = `${handle}@example.com`;
  const start = (await (await call(url, '/v1/auth/signup/start', { body: { email } })).json()) as { code: string };
  const verify = (await (await call(url, '/v1/auth/signup/verify', { body: { email, code: start.code } })).json()) as {
    verificationToken: string;
  };
  const res = await call(url, '/v1/auth/signup/complete', {
    body: { verificationToken: verify.verificationToken, handle, displayName: handle, password: PASSWORD },
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

const sendTo = (url: string, token: string, to: string, subject: string) =>
  call(url, '/v1/mail/send', { token, body: { to: [to], body: 'x', subject } });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Thread = { subject: string };
const threads = async (url: string, token: string) =>
  ((await (await call(url, '/v1/mail/threads?folder=INBOX', { token })).json()) as { threads: Thread[] }).threads;

describe('system send quota for auto-replies and rule forwards', () => {
  it('drops an auto-reply over the system quota and still delivers the inbound mail', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { url } = await boot({ perHour: 1, perDay: 10 });
    const alice = await signup(url, 'alicesys');
    const carol = await signup(url, 'carolsys');
    const bob = await signup(url, 'bobsys');
    const put = await call(url, '/v1/prefs', {
      method: 'PUT',
      token: bob,
      body: { autoReply: { enabled: true, internalMessage: 'Away.', externalMessage: 'Away.', externalAudience: 'none' } },
    });
    expect(put.status).toBe(200);

    // Both inbound deliveries succeed even though only one auto-reply fits the quota.
    expect((await sendTo(url, alice, 'bobsys@quantmail.in', 'From Alice')).status).toBe(201);
    expect((await sendTo(url, carol, 'bobsys@quantmail.in', 'From Carol')).status).toBe(201);
    await wait(500);

    const bobInbox = (await threads(url, bob)).map((t) => t.subject);
    expect(bobInbox).toEqual(expect.arrayContaining(['From Alice', 'From Carol']));
    const replies = [...(await threads(url, alice)), ...(await threads(url, carol))].filter((t) =>
      /^Automatic reply:/.test(t.subject),
    );
    expect(replies).toHaveLength(1);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('auto-reply dropped'))).toBe(true);
  });

  it('does not charge auto-replies to the owner\'s own send quota', async () => {
    const { url } = await boot({ perHour: 10, perDay: 10 });
    const alice = await signup(url, 'alicefree');
    const bob = await signup(url, 'bobfree');
    await call(url, '/v1/prefs', {
      method: 'PUT',
      token: bob,
      body: { autoReply: { enabled: true, internalMessage: 'Away.', externalMessage: 'Away.', externalAudience: 'none' } },
    });
    expect((await sendTo(url, alice, 'bobfree@quantmail.in', 'Hello')).status).toBe(201);
    await wait(400);
    // Bob has sent nothing by hand; the default 60/hour user quota is untouched by the reply.
    expect((await sendTo(url, bob, 'alicefree@quantmail.in', 'Manual')).status).toBe(201);
  });

  it('drops a rule forward over the system quota and still delivers the inbound mail', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { url } = await boot({ perHour: 1, perDay: 10 });
    const alice = await signup(url, 'alicefwd');
    const bob = await signup(url, 'bobfwd');
    const assistant = await signup(url, 'assistfwd');
    const rule = await call(url, '/v1/mail/rules', {
      token: bob,
      body: { name: 'Forward all', actions: { forwardTo: ['assistfwd@quantmail.in'] } },
    });
    expect(rule.status).toBe(201);

    expect((await sendTo(url, alice, 'bobfwd@quantmail.in', 'One')).status).toBe(201);
    expect((await sendTo(url, alice, 'bobfwd@quantmail.in', 'Two')).status).toBe(201);
    await wait(500);

    expect((await threads(url, bob)).map((t) => t.subject)).toEqual(expect.arrayContaining(['One', 'Two']));
    const forwarded = (await threads(url, assistant)).filter((t) => /^Fwd:/.test(t.subject));
    expect(forwarded).toHaveLength(1);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('rule forward dropped'))).toBe(true);
  });
});
