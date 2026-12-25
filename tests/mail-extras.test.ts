import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createQuantMailServer, SmartInboxEngine, type MailThreadSummary, type QuantMailServerInstance } from '../src/index.js';

const AUTH_SECRET = 'test-auth-secret-mail-extras-2026';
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
  const dir = mkdtempSync(join(tmpdir(), 'qm-extras-'));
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

type Thread = {
  threadId: string;
  subject: string;
  folder: string;
  pinned?: boolean;
  importance?: string;
  unread: boolean;
  messages?: Array<{ importance?: string }>;
};

async function list(url: string, token: string, query = ''): Promise<{ threads: Thread[]; total: number }> {
  const res = await call(url, `/v1/mail/threads${query}`, { token });
  expect(res.status).toBe(200);
  return (await res.json()) as { threads: Thread[]; total: number };
}

async function send(url: string, token: string, body: Record<string, unknown>) {
  return call(url, '/v1/mail/send', { token, body: { to: ['bob@quantmail.in'], body: 'x', ...body } });
}

async function setup(subjects = ['Lunch plan', 'Quarterly numbers', 'Weekend trip']) {
  const url = await boot();
  const alice = await signup(url, 'alice');
  const bob = await signup(url, 'bob');
  for (const subject of subjects) {
    expect((await send(url, alice, { subject, body: `About ${subject}` })).status).toBe(201);
  }
  return { url, alice, bob };
}

const byId = (threads: Thread[], subject: string): Thread => {
  const found = threads.find((t) => t.subject === subject);
  if (!found) throw new Error(`thread '${subject}' missing`);
  return found;
};

describe('thread list order on equal timestamps', () => {
  const SAME = '2026-12-01T10:00:00.000Z';
  const restore = (inbox: SmartInboxEngine, threadId: string, lastMessageAt: string, pinned = false) =>
    inbox.restoreThread({
      threadId,
      ownerId: 'usr_order',
      accountIds: ['acc_order'],
      subject: threadId,
      snippet: '',
      participants: [],
      primarySender: 'a@example.com',
      folder: 'INBOX',
      category: 'PRIMARY',
      focus: 'FOCUSED',
      unread: true,
      flagged: false,
      pinned,
      messageCount: 0,
      lastMessageAt,
      highestPhishingRiskScore: 0,
      phishingVerdict: 'SAFE',
      messages: [],
    } as MailThreadSummary);

  it('breaks ties by threadId descending, independent of insertion order (matches sqlite keyset)', () => {
    const ids = ['thr_b', 'thr_a', 'thr_c'];
    for (const order of [ids, [...ids].reverse(), ['thr_c', 'thr_a', 'thr_b']]) {
      const inbox = new SmartInboxEngine();
      for (const id of order) restore(inbox, id, SAME);
      restore(inbox, 'thr_0_newer', '2026-12-01T10:00:01.000Z');
      restore(inbox, 'thr_z_pinned_old', '2026-11-01T00:00:00.000Z', true);
      expect(inbox.listThreads('usr_order').map((t) => t.threadId)).toEqual([
        'thr_z_pinned_old',
        'thr_0_newer',
        'thr_c',
        'thr_b',
        'thr_a',
      ]);
    }
  });
});

describe('mail extras', { timeout: 30_000 }, () => {
  it('pins a thread, sorts it first and filters by pinned=true', async () => {
    const { url, bob } = await setup();
    const before = await list(url, bob);
    // The three sends can land in the same second (Date headers have second precision), so their
    // relative order may be a tie. Pick whichever sent thread currently ranks last instead of
    // assuming which one is "oldest": it is a known non-first thread, so pinning it must move it.
    // Signup may seed a welcome thread, so only the threads this test sent are considered.
    const mine = new Set(['Lunch plan', 'Quarterly numbers', 'Weekend trip']);
    const sent = before.threads.filter((t) => mine.has(t.subject));
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((t) => t.threadId)).size).toBe(3);
    expect(before.threads.every((t) => t.pinned === false)).toBe(true);
    const target = sent[sent.length - 1]!;
    expect(before.threads[0]?.threadId).not.toBe(target.threadId);
    const beforeIds = before.threads.map((t) => t.threadId);

    const patch = await call(url, `/v1/mail/threads/${target.threadId}`, {
      method: 'PATCH',
      token: bob,
      body: { pinned: true },
    });
    expect(patch.status).toBe(200);
    const patched = ((await patch.json()) as { thread: Thread }).thread;
    expect(patched.threadId).toBe(target.threadId);
    expect(patched.pinned).toBe(true);

    const after = await list(url, bob);
    expect(after.threads[0]?.threadId).toBe(target.threadId);
    expect(after.threads[0]?.pinned).toBe(true);
    expect(after.threads.slice(1).every((t) => t.pinned === false)).toBe(true);
    expect(new Set(after.threads.map((t) => t.threadId))).toEqual(new Set(beforeIds));
    const pinned = await list(url, bob, '?pinned=true');
    expect(pinned.threads.map((t) => t.threadId)).toEqual([target.threadId]);
    expect(pinned.total).toBe(1);

    // Unpinning puts the list back to its original order and empties the pinned filter.
    const unpin = await call(url, `/v1/mail/threads/${target.threadId}`, {
      method: 'PATCH',
      token: bob,
      body: { pinned: false },
    });
    expect(unpin.status).toBe(200);
    expect(((await unpin.json()) as { thread: Thread }).thread.pinned).toBe(false);
    expect((await list(url, bob)).threads.map((t) => t.threadId)).toEqual(beforeIds);
    const none = await list(url, bob, '?pinned=true');
    expect(none.threads).toEqual([]);
    expect(none.total).toBe(0);

    const bad = await call(url, `/v1/mail/threads/${target.threadId}`, {
      method: 'PATCH',
      token: bob,
      body: { pinned: 'yes' },
    });
    expect(bad.status).toBe(400);
  });

  it('stores importance on sent and received mail and validates it', async () => {
    const { url, alice, bob } = await setup([]);
    const res = await send(url, alice, { subject: 'Urgent: server down', importance: 'high' });
    expect(res.status).toBe(201);
    const sent = (await res.json()) as { thread: Thread; message: { importance?: string } };
    expect(sent.message.importance).toBe('high');
    expect(sent.thread.importance).toBe('high');

    // Recipient copy is parsed from the outbound MIME (X-Priority / Importance headers).
    const received = byId((await list(url, bob)).threads, 'Urgent: server down');
    expect(received.importance).toBe('high');

    expect((await send(url, alice, { subject: 'Bad', importance: 'urgent' })).status).toBe(400);

    const draft = await call(url, '/v1/mail/drafts', {
      token: alice,
      body: { to: ['bob@quantmail.in'], subject: 'FYI', importance: 'low' },
    });
    expect(draft.status).toBe(201);
    const { draft: created } = (await draft.json()) as { draft: { draftId: string; importance?: string } };
    expect(created.importance).toBe('low');
    const patched = await call(url, `/v1/mail/drafts/${created.draftId}`, {
      method: 'PATCH',
      token: alice,
      body: { importance: 'normal' },
    });
    expect(((await patched.json()) as { draft: { importance?: string } }).draft.importance).toBe('normal');
  });

  it('permanently deletes only from TRASH/SPAM and empties a folder', async () => {
    const { url, bob } = await setup();
    const { threads } = await list(url, bob);
    const [first, second, third] = threads;
    if (!first || !second || !third) throw new Error('expected three threads');

    const refused = await call(url, `/v1/mail/threads/${first.threadId}`, { method: 'DELETE', token: bob });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('NOT_IN_TRASH');

    for (const t of [first, second]) {
      const moved = await call(url, `/v1/mail/threads/${t.threadId}`, {
        method: 'PATCH',
        token: bob,
        body: { folder: 'TRASH' },
      });
      expect(moved.status).toBe(200);
    }
    const del = await call(url, `/v1/mail/threads/${first.threadId}`, { method: 'DELETE', token: bob });
    expect(del.status).toBe(200);
    expect((await call(url, `/v1/mail/threads/${first.threadId}`, { token: bob })).status).toBe(404);

    const emptied = await call(url, '/v1/mail/folders/TRASH/empty', { token: bob, body: {} });
    expect(emptied.status).toBe(200);
    expect(await emptied.json()).toEqual({ deleted: 1 });
    const remaining = (await list(url, bob)).threads.map((t) => t.threadId);
    expect(remaining).toContain(third.threadId);
    expect(remaining).not.toContain(first.threadId);
    expect(remaining).not.toContain(second.threadId);
    expect(remaining).toHaveLength(threads.length - 2);

    expect((await call(url, '/v1/mail/folders/INBOX/empty', { token: bob, body: {} })).status).toBe(400);
  });

  it('filters threads by unread, hasAttachments and mentions', async () => {
    const { url, alice, bob } = await setup(['Plain one']);
    expect(
      (
        await send(url, alice, {
          subject: 'With file',
          attachments: [{ filename: 'hi.txt', contentType: 'text/plain', contentBase64: 'aGVsbG8=' }],
        })
      ).status,
    ).toBe(201);
    expect((await send(url, alice, { subject: 'Ping', body: 'hey @bob can you check this?' })).status).toBe(201);

    // Signup may seed a welcome thread, so assertions only look at the threads this test sent.
    const mine = new Set(['Plain one', 'With file', 'Ping']);
    const subjects = (threads: Thread[]) => threads.map((t) => t.subject).filter((s) => mine.has(s)).sort();
    const all = await list(url, bob);
    expect(subjects(all.threads)).toEqual(['Ping', 'Plain one', 'With file']);
    const plain = byId(all.threads, 'Plain one');
    await call(url, `/v1/mail/threads/${plain.threadId}`, { method: 'PATCH', token: bob, body: { unread: false } });

    const unread = await list(url, bob, '?unread=true');
    expect(subjects(unread.threads)).toEqual(['Ping', 'With file']);
    expect(unread.threads.every((t) => t.unread)).toBe(true);
    // The sender's SENT copy keeps attachment metadata, and the locally delivered copy gets it from
    // the raw MIME parser, so both mailboxes filter the same way.
    expect((await list(url, alice, '?hasAttachments=true')).threads.map((t) => t.subject)).toEqual(['With file']);
    expect(subjects((await list(url, bob, '?hasAttachments=true')).threads)).toEqual(['With file']);
    expect((await list(url, bob, '?mentions=true')).threads.map((t) => t.subject)).toEqual(['Ping']);
  });

  it('nests labels with parentId, marks favorites and cascades deletes', async () => {
    const url = await boot();
    const bob = await signup(url, 'bob');
    const create = async (body: Record<string, unknown>) => call(url, '/v1/labels', { token: bob, body });
    const idOf = async (res: Response) => ((await res.json()) as { label: { id: string } }).label.id;

    const rootRes = await create({ name: 'Projects', favorite: true });
    expect(rootRes.status).toBe(201);
    const root = (await rootRes.json()) as { label: { id: string; parentId: string | null; favorite: boolean } };
    expect(root.label).toMatchObject({ parentId: null, favorite: true });

    const child = await idOf(await create({ name: 'Alpha', parentId: root.label.id }));
    const grandchild = await idOf(await create({ name: 'Specs', parentId: child }));
    expect((await create({ name: 'Too deep', parentId: grandchild })).status).toBe(400);
    expect((await create({ name: 'Orphan', parentId: 'missing-id' })).status).toBe(400);

    const cycle = await call(url, `/v1/labels/${root.label.id}`, {
      method: 'PATCH',
      token: bob,
      body: { parentId: grandchild },
    });
    expect(cycle.status).toBe(400);

    const fav = await call(url, `/v1/labels/${child}`, { method: 'PATCH', token: bob, body: { favorite: true } });
    expect(fav.status).toBe(200);
    expect(((await fav.json()) as { label: { favorite: boolean; parentId: string } }).label).toMatchObject({
      favorite: true,
      parentId: root.label.id,
    });

    await create({ name: 'Other' });
    expect((await call(url, `/v1/labels/${root.label.id}`, { method: 'DELETE', token: bob })).status).toBe(200);
    const left = (await (await call(url, '/v1/labels', { token: bob })).json()) as { labels: Array<{ name: string }> };
    expect(left.labels.map((l) => l.name)).toEqual(['Other']);
  });

  it('persists and validates mail and calendar prefs', async () => {
    const url = await boot();
    const bob = await signup(url, 'bob');
    const defaults = (await (await call(url, '/v1/prefs', { token: bob })).json()) as {
      prefs: Record<string, unknown>;
    };
    expect(defaults.prefs).toMatchObject({
      density: 'comfortable',
      readingPane: 'right',
      conversationView: true,
      focusedInbox: true,
      undoSendSeconds: 5,
      calendar: { weekStart: 0, workDays: [1, 2, 3, 4, 5], workStart: '09:00', workEnd: '17:00', defaultView: 'workweek' },
    });

    const update = {
      density: 'compact',
      readingPane: 'bottom',
      conversationView: false,
      focusedInbox: false,
      undoSendSeconds: 60,
      calendar: {
        weekStart: 1,
        workDays: [1, 2, 3, 4],
        workStart: '08:30',
        workEnd: '16:00',
        defaultView: 'week',
        timeZone: 'Asia/Kolkata',
      },
    };
    const put = await call(url, '/v1/prefs', { method: 'PUT', token: bob, body: update });
    expect(put.status).toBe(200);
    const reread = (await (await call(url, '/v1/prefs', { token: bob })).json()) as { prefs: Record<string, unknown> };
    expect(reread.prefs).toMatchObject(update);
    expect(
      ((await (await call(url, '/v1/prefs', { method: 'PUT', token: bob, body: { undoSendSeconds: 0 } })).json()) as {
        prefs: { undoSendSeconds: number };
      }).prefs.undoSendSeconds,
    ).toBe(0);

    for (const bad of [
      { density: 'tiny' },
      { readingPane: 'left' },
      { conversationView: 'yes' },
      { undoSendSeconds: 61 },
      { undoSendSeconds: 1.5 },
      { calendar: { weekStart: 7 } },
      { calendar: { workStart: '9am' } },
      { calendar: { defaultView: 'year' } },
      { calendar: { timeZone: 'Mars/Olympus' } },
      { calendar: { workDays: [8] } },
    ]) {
      const res = await call(url, '/v1/prefs', { method: 'PUT', token: bob, body: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('keeps the undo-send rules', async () => {
    const { url, alice } = await setup([]);
    expect((await send(url, alice, { subject: 'u', undoSendSeconds: 61 })).status).toBe(400);
    expect(
      (await send(url, alice, { subject: 'u', undoSendSeconds: 5, scheduledAt: new Date(Date.now() + 60_000).toISOString() }))
        .status,
    ).toBe(400);
    const held = await send(url, alice, { subject: 'Held', undoSendSeconds: 60 });
    expect(held.status).toBe(202);
    const { jobId } = (await held.json()) as { jobId: string };
    const status = async (token: string) => call(url, `/v1/mail/scheduled/${jobId}`, { token });
    const pending = await status(alice);
    expect(pending.status).toBe(200);
    const pendingJob = ((await pending.json()) as { job: Record<string, unknown> }).job;
    expect(pendingJob.status).toBe('SCHEDULED');
    expect(pendingJob).not.toHaveProperty('body');
    expect(pendingJob).not.toHaveProperty('attachments');
    const bob = await signup(url, 'bobby');
    expect((await status(bob)).status).toBe(404);
    expect((await call(url, `/v1/mail/send/${jobId}/undo`, { token: alice, body: {} })).status).toBe(200);
    expect(((await (await status(alice)).json()) as { job: { status: string } }).job.status).toBe('CANCELLED');
    const again = await call(url, `/v1/mail/send/${jobId}/undo`, { token: alice, body: {} });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe('UNDO_WINDOW_CLOSED');
  });

  it('sends one auto-reply per sender while enabled', async () => {
    const url = await boot();
    const alice = await signup(url, 'alice');
    const bob = await signup(url, 'bob');
    const put = await call(url, '/v1/prefs', {
      method: 'PUT',
      token: bob,
      body: {
        autoReply: {
          enabled: true,
          internalMessage: 'Out of office until Monday.',
          externalMessage: 'Away.',
          externalAudience: 'none',
        },
      },
    });
    expect(put.status).toBe(200);

    expect((await send(url, alice, { subject: 'First' })).status).toBe(201);
    expect((await send(url, alice, { subject: 'Second' })).status).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 500));

    const replies = (await list(url, alice, '?folder=INBOX')).threads.filter((t) => /^Automatic reply:/.test(t.subject));
    expect(replies.map((t) => t.subject)).toEqual(['Automatic reply: First']);
  });

  it('changes the password with the current one', async () => {
    const url = await boot();
    const bob = await signup(url, 'bob');
    const change = (body: unknown, token?: string) => call(url, '/v1/auth/password', { token, body });

    expect((await change({ currentPassword: PASSWORD, newPassword: 'n3w-password!' })).status).toBe(401);
    expect((await change({ currentPassword: PASSWORD, newPassword: 'short' }, bob)).status).toBe(400);
    const wrong = await change({ currentPassword: 'not-it-at-all', newPassword: 'n3w-password!' }, bob);
    expect(wrong.status).toBe(403);
    expect(((await wrong.json()) as { error: { code: string } }).error.code).toBe('INVALID_CREDENTIALS');

    const ok = await change({ currentPassword: PASSWORD, newPassword: 'n3w-password!' }, bob);
    expect(ok.status).toBe(204);

    const login = (password: string) => call(url, '/v1/auth/login', { body: { identifier: 'bob', password } });
    expect((await login(PASSWORD)).status).toBe(401);
    expect((await login('n3w-password!')).status).toBe(200);
  });
});
