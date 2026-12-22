import { mkdtempSync, rmSync } from 'node:fs';
import { IncomingMessage, type ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQuantMailServer, type QuantMailServerInstance } from '../src/server.js';

const active = new Set<QuantMailServerInstance>();
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'qm-quanty-srv-'));
  vi.stubEnv('QUANTMAIL_DATA_DIR', directory);
  vi.stubEnv('QUANT_MANTLE_API_KEY', '');
  vi.stubEnv('MANTLE_API_KEY', '');
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('ANTHROPIC_API_KEY', '');
});

afterEach(async () => {
  for (const app of active) {
    active.delete(app);
    await app.close().catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ERR_SERVER_NOT_RUNNING') throw err;
    });
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function boot() {
  const app = createQuantMailServer({
    dbPath: join(directory, 'mail.sqlite'),
    requireAuth: true,
    authSecret: 'test-only-quanty-integration',
    quantId: false,
  });
  active.add(app);
  const owner = app.developerApi.createApiKey('owner-a', { name: 'quanty test a' }).token;
  const other = app.developerApi.createApiKey('owner-b', { name: 'quanty test b' }).token;

  function reqJson(path: string, method = 'GET', body?: unknown, token = owner) {
    const req = new IncomingMessage(new Socket());
    req.method = method;
    req.url = path;
    req.headers = {
      'content-type': 'application/json',
      host: '127.0.0.1:4200',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    if (body !== undefined) req.push(Buffer.from(JSON.stringify(body)));
    req.push(null);
    return new Promise<{ status: number; json: Record<string, unknown> }>((resolve) => {
      let status = 0;
      let out = '';
      const res = {
        setHeader() {},
        getHeader() { return undefined; },
        writeHead(code: number) { status = code; },
        write(chunk: string | Buffer) { out += chunk.toString(); },
        end(chunk?: string | Buffer) {
          if (chunk) out += chunk.toString();
          resolve({ status, json: out ? (JSON.parse(out) as Record<string, unknown>) : {} });
        },
      } as unknown as ServerResponse;
      app.server.emit('request', req, res);
    });
  }

  return { app, reqJson, owner, other };
}

describe('Quanty server integration', () => {
  it('serves deterministic today brief with LLM offline and owner/account scoping', async () => {
    const { app, reqJson } = boot();
    const accA = app.accountSync.connectAccount({
      ownerId: 'owner-a',
      provider: 'QUANT_MOX',
      email: 'a@quantmail.in',
      displayName: 'Owner A',
      credentials: { moxApiKey: 'test-key-a' },
    });
    const accB = app.accountSync.connectAccount({
      ownerId: 'owner-a',
      provider: 'QUANT_MOX',
      email: 'b@quantmail.in',
      displayName: 'Owner A Alt',
      credentials: { moxApiKey: 'test-key-b' },
    });

    const nowIso = new Date().toISOString();
    app.inbox.ingestEmail({
      ownerId: 'owner-a',
      accountId: accA.accountId,
      from: 'boss@example.com',
      to: ['a@quantmail.in'],
      subject: 'Urgent launch check',
      body: 'Please review.',
      date: nowIso,
      unread: true,
    });
    const flagged = app.inbox.ingestEmail({
      ownerId: 'owner-a',
      accountId: accA.accountId,
      from: 'client@example.com',
      to: ['a@quantmail.in'],
      subject: 'Follow up contract',
      body: 'Checking in.',
      date: nowIso,
      unread: false,
    });
    app.inbox.updateThreadState('owner-a', flagged.thread.threadId, { flagged: true });
    app.inbox.ingestEmail({
      ownerId: 'owner-a',
      accountId: accB.accountId,
      from: 'other@example.com',
      to: ['b@quantmail.in'],
      subject: 'Second account mail',
      body: 'Should not mix into accA.',
      date: nowIso,
      unread: true,
    });

    const res = await reqJson('/v1/ai/chat', 'POST', {
      messages: [{ role: 'user', content: 'Aaj mera kya pending hai?' }],
      intent: 'today',
      timeZone: 'UTC',
      accountId: accA.accountId,
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.intent).toBe('today');
    expect(res.json.brief).toMatchObject({ timeZone: 'UTC', unread: 1, flagged: 1, meetings: 0 });
    expect(Array.isArray(res.json.sources)).toBe(true);
  });

  it('previews promotions cleanup, archives only verified subset, skips mutated rows, and blocks replay/other owner', async () => {
    const { app, reqJson, other } = boot();
    const acc = app.accountSync.connectAccount({
      ownerId: 'owner-a',
      provider: 'QUANT_MOX',
      email: 'a@quantmail.in',
      displayName: 'Owner A',
      credentials: { moxApiKey: 'test-key-a' },
    });
    const nowIso = new Date().toISOString();
    const promo1 = app.inbox.ingestEmail({
      ownerId: 'owner-a',
      accountId: acc.accountId,
      from: 'deals@shop.example',
      to: ['a@quantmail.in'],
      subject: 'Weekend sale 40% off unsubscribe',
      body: 'Big sale promo newsletter. Click to unsubscribe.',
      listUnsubscribe: '<mailto:unsub@shop.example>',
      date: nowIso,
      unread: false,
    });
    app.inbox.reassignThreadCategory('owner-a', promo1.thread.threadId, 'PROMOTIONS');
    const promo2 = app.inbox.ingestEmail({
      ownerId: 'owner-a',
      accountId: acc.accountId,
      from: 'offers@store.example',
      to: ['a@quantmail.in'],
      subject: 'Promo code inside unsubscribe',
      body: 'Limited time discount coupon. Unsubscribe anytime.',
      listUnsubscribe: '<mailto:unsub@store.example>',
      date: nowIso,
      unread: false,
    });
    app.inbox.reassignThreadCategory('owner-a', promo2.thread.threadId, 'PROMOTIONS');

    const preview = await reqJson('/v1/ai/chat', 'POST', {
      messages: [{ role: 'user', content: 'Mera inbox clean karo' }],
      intent: 'cleanup',
    });
    expect(preview.status).toBe(200);
    expect(preview.json.intent).toBe('cleanup');
    const approvalId = String(preview.json.approvalId ?? '');
    expect(approvalId.length).toBeGreaterThan(8);
    const candidates = preview.json.candidates as Array<{ threadId: string }>;
    expect(candidates.map((c) => c.threadId).sort()).toEqual([promo1.thread.threadId, promo2.thread.threadId].sort());

    // Missing confirm: true must fail closed.
    const noConfirm = await reqJson('/v1/ai/cleanup/archive', 'POST', {
      approvalId,
      threadIds: [promo1.thread.threadId],
      confirm: false,
    });
    expect(noConfirm.status).toBe(400);

    // Other owner must not consume owner-a's approval.
    const wrongOwner = await reqJson(
      '/v1/ai/cleanup/archive',
      'POST',
      { approvalId, threadIds: [promo1.thread.threadId], confirm: true },
      other,
    );
    expect(wrongOwner.status).toBeGreaterThanOrEqual(400);
    expect(wrongOwner.status).toBeLessThan(500);

    // Mutate promo2 (flag it) before committing: it must be skipped, not archived.
    app.inbox.updateThreadState('owner-a', promo2.thread.threadId, { flagged: true });

    const commit = await reqJson('/v1/ai/cleanup/archive', 'POST', {
      approvalId,
      threadIds: [promo1.thread.threadId, promo2.thread.threadId],
      confirm: true,
    });
    expect(commit.status).toBe(200);
    expect(commit.json).toEqual({
      ok: true,
      archived: [promo1.thread.threadId],
      skipped: [promo2.thread.threadId],
    });
    expect(app.sqliteStore?.getThread(promo1.thread.threadId)?.folder).toBe('ARCHIVE');
    expect(app.sqliteStore?.getThread(promo2.thread.threadId)?.folder).toBe('INBOX');

    // Replay must fail closed.
    const replay = await reqJson('/v1/ai/cleanup/archive', 'POST', {
      approvalId,
      threadIds: [promo1.thread.threadId],
      confirm: true,
    });
    expect(replay.status).toBeGreaterThanOrEqual(400);
    expect(replay.status).toBeLessThan(500);
  });

  it('persists attachments atomically on POST /v1/mail/drafts and enforces the 20 MiB cap', async () => {
    const { app, reqJson } = boot();
    const acc = app.accountSync.connectAccount({
      ownerId: 'owner-a',
      provider: 'CUSTOM_IMAP',
      email: 'a@example.com',
      displayName: 'Owner A',
      credentials: {
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        username: 'a@example.com',
        password: 'test-only-password',
      },
    });

    const contentBase64 = Buffer.from('Invoice #42 total 100').toString('base64');
    const created = await reqJson('/v1/mail/drafts', 'POST', {
      accountId: acc.accountId,
      from: 'a@example.com',
      to: ['client@example.com'],
      subject: 'Invoice',
      body: 'Attached.',
      attachments: [
        {
          filename: 'invoice-42.txt',
          contentType: 'text/plain',
          sizeBytes: 21,
          contentBase64,
        },
      ],
    });
    expect(created.status).toBe(201);
    const draftId = String((created.json.draft as { draftId: string }).draftId);
    const fetched = await reqJson(`/v1/mail/drafts/${encodeURIComponent(draftId)}`);
    expect(fetched.status).toBe(200);
    const fetchedAtts = (fetched.json.draft as { attachments: Array<{ filename: string; contentBase64: string }> }).attachments;
    expect(fetchedAtts).toHaveLength(1);
    expect(fetchedAtts[0]).toMatchObject({ filename: 'invoice-42.txt', contentBase64 });

    const patched = await reqJson(`/v1/mail/drafts/${encodeURIComponent(draftId)}`, 'PATCH', {
      body: 'Updated body.',
      attachments: fetchedAtts,
    });
    expect(patched.status).toBe(200);
    expect((patched.json.draft as { attachments: unknown[] }).attachments).toHaveLength(1);

    const badType = await reqJson('/v1/mail/drafts', 'POST', {
      accountId: acc.accountId,
      from: 'a@example.com',
      to: ['client@example.com'],
      subject: 'Bad',
      attachments: 'not-an-array',
    });
    expect(badType.status).toBe(400);

    const oversized = await reqJson('/v1/mail/drafts', 'POST', {
      accountId: acc.accountId,
      from: 'a@example.com',
      to: ['client@example.com'],
      subject: 'Too big',
      attachments: [
        {
          filename: 'huge.bin',
          contentType: 'application/octet-stream',
          contentBase64: Buffer.alloc(21 * 1024 * 1024).toString('base64'),
        },
      ],
    });
    expect(oversized.status).toBe(413);
  });
});
