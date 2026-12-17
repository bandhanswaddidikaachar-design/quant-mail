import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/index.js';

const AUTH_SECRET = 'test-auth-secret-engine-routes-2026';
const PASSWORD = 'Correct-Horse-Battery-Staple-2026';
const activeServers: QuantMailServerInstance[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function boot(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'qm-routes-'));
  tempDirs.push(dir);
  const app = createQuantMailServer({ authSecret: AUTH_SECRET, dbPath: join(dir, 'quantmail.sqlite') });
  activeServers.push(app);
  const { url } = await app.listen(0, '127.0.0.1');
  return url;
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

type Thread = { threadId: string; subject: string; folder?: string; labels?: string[] };

async function threads(url: string, token: string, query = ''): Promise<{ threads: Thread[]; total: number }> {
  const res = await call(url, `/v1/mail/threads${query}`, { token });
  expect(res.status).toBe(200);
  return (await res.json()) as { threads: Thread[]; total: number };
}

async function setup() {
  const url = await boot();
  const alice = await signup(url, 'alice');
  const bob = await signup(url, 'bob');
  for (const subject of ['Lunch plan', 'Quarterly numbers', 'Weekend trip']) {
    const sent = await call(url, '/v1/mail/send', {
      token: alice,
      body: { to: ['bob@quantmail.in'], subject, body: `About ${subject}` },
    });
    expect(sent.status).toBe(201);
  }
  return { url, alice, bob };
}

describe('mail engine routes', { timeout: 20_000 }, () => {
  it('paginates threads while total reports every match', async () => {
    const { url, bob } = await setup();
    // 3 mails from alice + the welcome thread seeded at signup.
    const page = await threads(url, bob, '?folder=INBOX&limit=2&offset=0');
    expect(page.threads).toHaveLength(2);
    expect(page.total).toBe(4);
    const rest = await threads(url, bob, '?folder=INBOX&limit=2&offset=2');
    expect(rest.threads).toHaveLength(2);
    expect(rest.total).toBe(4);
    const ids = new Set([...page.threads, ...rest.threads].map((t) => t.threadId));
    expect(ids.size).toBe(4);
    expect((await call(url, '/v1/mail/threads?limit=-1', { token: bob })).status).toBe(400);
  });

  it('reports focus counts for the list filters independent of the focus tab', async () => {
    const { url, alice, bob } = await setup();
    const promo = await call(url, '/v1/mail/send', {
      token: alice,
      body: { to: ['bob@quantmail.in'], subject: '50% off flash sale', body: 'Limited time offer' },
    });
    expect(promo.status).toBe(201);

    const res = await call(url, '/v1/mail/threads?folder=INBOX&limit=1', { token: bob });
    expect(res.status).toBe(200);
    const page = (await res.json()) as {
      threads: Thread[];
      total: number;
      focusCounts: { all: number; focused: number; other: number };
    };
    expect(page.focusCounts).toEqual({ all: page.total, focused: page.total - 1, other: 1 });

    const focused = await call(url, '/v1/mail/threads?folder=INBOX&focus=FOCUSED', { token: bob });
    const focusedJson = (await focused.json()) as {
      threads: Array<Thread & { focus: string }>;
      focusCounts: { all: number; focused: number; other: number };
    };
    expect(focusedJson.focusCounts).toEqual(page.focusCounts);
    expect(focusedJson.threads.every((t) => t.focus === 'FOCUSED')).toBe(true);

    const other = await call(url, '/v1/mail/threads?folder=INBOX&focus=OTHER', { token: bob });
    const otherJson = (await other.json()) as {
      threads: Array<Thread & { focus: string }>;
      focusCounts: { all: number; focused: number; other: number };
    };
    expect(otherJson.focusCounts).toEqual(page.focusCounts);
    expect(otherJson.threads.map((t) => t.subject)).toEqual(['50% off flash sale']);
  });

  it('adds and removes labels and filters threads by label', async () => {
    const { url, bob } = await setup();
    const target = (await threads(url, bob)).threads.find((t) => t.subject === 'Lunch plan')!;
    const added = await call(url, `/v1/mail/threads/${target.threadId}/labels`, {
      token: bob,
      body: { add: ['Saved', 'Food'] },
    });
    expect(added.status).toBe(200);
    expect(((await added.json()) as { thread: Thread }).thread.labels).toEqual(['Saved', 'Food']);

    const filtered = await threads(url, bob, '?label=saved');
    expect(filtered.threads.map((t) => t.threadId)).toEqual([target.threadId]);

    const removed = await call(url, `/v1/mail/threads/${target.threadId}/labels`, { token: bob, body: { remove: ['food'] } });
    expect(((await removed.json()) as { thread: Thread }).thread.labels).toEqual(['Saved']);

    expect((await call(url, `/v1/mail/threads/${target.threadId}/labels`, { token: bob, body: { add: 'x' } })).status).toBe(400);
    expect((await call(url, '/v1/mail/threads/thr_missing/labels', { token: bob, body: { add: ['x'] } })).status).toBe(404);
  });

  it('reports a thread as spam and moves it to SPAM', async () => {
    const { url, bob, alice } = await setup();
    const target = (await threads(url, bob)).threads.find((t) => t.subject === 'Weekend trip')!;
    const res = await call(url, `/v1/mail/threads/${target.threadId}/report`, { token: bob, body: { reason: 'spam' } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { folder: string }).folder).toBe('SPAM');
    expect((await threads(url, bob, '?folder=SPAM')).threads.map((t) => t.threadId)).toContain(target.threadId);
    expect((await call(url, `/v1/mail/threads/${target.threadId}/report`, { token: bob, body: { reason: 'nope' } })).status).toBe(400);
    // Alice cannot report Bob's thread.
    expect((await call(url, `/v1/mail/threads/${target.threadId}/report`, { token: alice, body: { reason: 'SPAM' } })).status).toBe(404);
  });

  it('moves a thread between folders and keeps Trash out of excluded searches', async () => {
    const { url, bob, alice } = await setup();
    const target = (await threads(url, bob)).threads.find((t) => t.subject === 'Quarterly numbers')!;
    const move = (folder: unknown, token = bob) =>
      call(url, `/v1/mail/threads/${target.threadId}/move`, { token, body: { folder } });

    const trashed = await move('TRASH');
    expect(trashed.status).toBe(200);
    expect(((await trashed.json()) as { thread: Thread }).thread.folder).toBe('TRASH');
    expect((await threads(url, bob, '?folder=TRASH')).threads.map((t) => t.threadId)).toContain(target.threadId);
    expect((await threads(url, bob, '?q=Quarterly')).threads.map((t) => t.threadId)).toContain(target.threadId);
    expect(
      (await threads(url, bob, '?q=Quarterly&excludeFolders=TRASH,SPAM')).threads.map((t) => t.threadId),
    ).not.toContain(target.threadId);

    expect((await move('archive')).status).toBe(200);
    expect((await threads(url, bob, '?folder=ARCHIVE')).threads.map((t) => t.threadId)).toContain(target.threadId);
    expect((await move('INBOX')).status).toBe(200);
    expect((await threads(url, bob, '?folder=INBOX')).threads.map((t) => t.threadId)).toContain(target.threadId);

    expect((await move('SENT')).status).toBe(400);
    expect((await move(42)).status).toBe(400);
    expect((await call(url, '/v1/mail/threads/thr_missing/move', { token: bob, body: { folder: 'TRASH' } })).status).toBe(404);
    // Alice cannot move Bob's thread.
    expect([403, 404]).toContain((await move('TRASH', alice)).status);
  });

  it('suggests contacts and excludes the caller', async () => {
    const { url, bob, alice } = await setup();
    const res = await call(url, '/v1/contacts?q=ali', { token: bob });
    expect(res.status).toBe(200);
    const { contacts } = (await res.json()) as { contacts: Array<{ email: string; count: number }> };
    expect(contacts[0]?.email).toBe('alice@quantmail.in');
    expect(contacts[0]?.count).toBe(3);

    const mine = (await (await call(url, '/v1/contacts', { token: alice })).json()) as { contacts: Array<{ email: string }> };
    const mineEmails = mine.contacts.map((c) => c.email);
    expect(mineEmails[0]).toBe('bob@quantmail.in');
    expect(mineEmails).not.toContain('alice@quantmail.in');
  });

  it('reads one owned draft and hides it from other users', async () => {
    const { url, alice, bob } = await setup();
    const created = await call(url, '/v1/mail/drafts', {
      token: alice,
      body: { to: ['bob@quantmail.in'], subject: 'Draft subject', body: 'WIP' },
    });
    expect(created.status).toBeLessThan(300);
    const { draft } = (await created.json()) as { draft: { draftId: string } };
    const own = await call(url, `/v1/mail/drafts/${draft.draftId}`, { token: alice });
    expect(own.status).toBe(200);
    expect(((await own.json()) as { draft: { subject: string } }).draft.subject).toBe('Draft subject');
    expect((await call(url, `/v1/mail/drafts/${draft.draftId}`, { token: bob })).status).toBe(404);
  });

  it('exports the caller mailbox as a JSON download', async () => {
    const { url, bob } = await setup();
    const res = await call(url, '/v1/export', { token: bob });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/attachment; filename="quantmail-export-/);
    const data = (await res.json()) as { threads: unknown[]; messages: unknown[]; accounts: Array<{ email: string }> };
    // 3 mails from alice + the welcome thread.
    expect(data.threads).toHaveLength(4);
    expect(data.messages.length).toBeGreaterThanOrEqual(4);
    expect(data.accounts.map((a) => a.email)).toContain('bob@quantmail.in');
    expect(JSON.stringify(data)).not.toMatch(/moxApiKey|ciphertext/);
  });

  it('holds an undo-send, cancels it on undo, and refuses a second undo', async () => {
    const { url, alice, bob } = await setup();
    const res = await call(url, '/v1/mail/send', {
      token: alice,
      body: { to: ['bob@quantmail.in'], subject: 'Oops wrong person', body: 'x', undoSendSeconds: 5 },
    });
    expect(res.status).toBe(202);
    const pending = (await res.json()) as { status: string; jobId: string; sendAt: string };
    expect(pending.status).toBe('pending');
    expect(Date.parse(pending.sendAt)).toBeGreaterThan(Date.now());

    const undo = await call(url, `/v1/mail/send/${pending.jobId}/undo`, { token: alice, body: {} });
    expect(undo.status).toBe(200);
    expect((await call(url, `/v1/mail/send/${pending.jobId}/undo`, { token: alice, body: {} })).status).toBe(409);
    expect((await threads(url, bob)).threads.map((t) => t.subject)).not.toContain('Oops wrong person');

    expect(
      (await call(url, '/v1/mail/send', { token: alice, body: { to: ['bob@quantmail.in'], subject: 's', undoSendSeconds: 0 } }))
        .status,
    ).toBe(400);
  });

  it('delivers an undo-send once the window passes', async () => {
    const { url, alice, bob } = await setup();
    const res = await call(url, '/v1/mail/send', {
      token: alice,
      body: { to: ['bob@quantmail.in'], subject: 'Delayed hello', body: 'x', undoSendSeconds: 1 },
    });
    expect(res.status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect((await threads(url, bob)).threads.map((t) => t.subject)).toContain('Delayed hello');
  }, 20_000);

  it('rejects bad attachments with 400 and oversized ones with 413', async () => {
    const { url, alice } = await setup();
    const send = (attachments: unknown) =>
      call(url, '/v1/mail/send', { token: alice, body: { to: ['bob@quantmail.in'], subject: 'Files', body: 'x', attachments } });
    expect((await send([{ filename: '', contentBase64: 'aGk=' }])).status).toBe(400);
    expect((await send([{ filename: 'a.txt', contentBase64: '***' }])).status).toBe(400);
    const big = Buffer.alloc(21 * 1024 * 1024, 1).toString('base64');
    expect((await send([{ filename: 'big.bin', contentBase64: big }])).status).toBe(413);
    const ok = await send([{ filename: 'hi.txt', contentType: 'text/plain', contentBase64: 'aGVsbG8=' }]);
    expect(ok.status).toBe(201);
  });
});
