import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createQuantMailServer,
  InMemoryMoxClient,
  signMoxWebhookPayload,
  SmartInboxEngine,
  type QuantMailServerInstance,
} from '../src/index.js';
import {
  hashIdempotentRequest,
  IdempotencyError,
  IdempotencyStore,
  MAX_STORED_RESPONSE_BYTES,
  normalizeIdempotencyKey,
  type IdempotencyClaim,
} from '../src/idempotency.js';
import { SqliteMailStore } from '../src/sqlite-store.js';
import { WebhookReplayCache, type WebhookReplayClaim } from '../src/webhook-replay.js';

const BEARER = 'mail-safety-mox-bearer-token-2026';
const SECRET = 'mail-safety-webhook-secret-2026';
const ENV_KEYS = ['MOX_WEBHOOK_SECRET', 'MOX_WEBHOOK_BEARER_TOKEN', 'MOX_WEBHOOK_IP_ALLOWLIST', 'QUANTMAIL_AUTH_SECRET'] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
const apps: QuantMailServerInstance[] = [];

beforeEach(() => {
  for (const key of ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) savedEnv[key] = value;
    delete process.env[key];
  }
});

afterEach(async () => {
  while (apps.length > 0) await apps.pop()?.close();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
});

async function boot(extra: { sqliteStore?: SqliteMailStore; moxWebhookIpAllowlist?: string } = {}) {
  const moxClient = new InMemoryMoxClient();
  const app = createQuantMailServer({ moxClient, moxWebhookSecret: SECRET, moxWebhookBearerToken: BEARER, ...extra });
  apps.push(app);
  for (const account of [
    { accountId: 'acc_relay', email: 'founder@quantmail.in' },
    { accountId: 'acc_second', email: 'second@quantmail.in' },
  ]) {
    app.accountSync.connectAccount({
      ownerId: 'usr_founder',
      accountId: account.accountId,
      provider: 'QUANT_MOX',
      email: account.email,
      credentials: { moxApiKey: 'qm_mox_test' },
    });
  }
  const { url } = await app.listen(0, '127.0.0.1');
  return { app, url, moxClient };
}

const json = { 'content-type': 'application/json' };
const bearer = { ...json, authorization: `Bearer ${BEARER}` };
const errorOf = async (res: Response) => ((await res.json()) as { error: { code: string; reason?: string } }).error;

/** A real `webhook.Incoming` body; `ownerId`/`accountId` are intentionally not part of it. */
const moxIncoming = (overrides: Record<string, unknown> = {}, metaOverrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    Version: 0,
    From: [{ Name: 'Sender', Address: 'sender@example.org' }],
    To: [{ Name: 'Founder', Address: 'founder@quantmail.in' }],
    CC: [],
    Subject: 'Mox inbound',
    MessageID: '<mox-inbound@example.org>',
    Text: 'hello',
    HTML: '',
    Structure: { ContentType: 'text/plain', Parts: [] },
    Meta: {
      MsgID: 1,
      MailFrom: 'sender@example.org',
      MailFromValidated: true,
      MsgFromValidated: true,
      RcptTo: 'founder@quantmail.in',
      DKIMVerifiedDomains: [],
      RemoteIP: '192.0.2.1',
      MailboxName: 'INBOX',
      Automated: false,
      ...metaOverrides,
    },
    ...overrides,
  });

describe('Mox inbound recipient mapping', () => {
  it('accepts a realistic Incoming payload and stores it in the recipient owner\'s INBOX', async () => {
    const { app, url } = await boot();
    const res = await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: bearer, body: moxIncoming() });
    expect(res.status).toBe(201);
    const messages = app.inbox.listThreads({ ownerId: 'usr_founder', folder: 'INBOX' }).flatMap((thread) => thread.messages);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      ownerId: 'usr_founder',
      accountId: 'acc_relay',
      folder: 'INBOX',
      messageId: '<mox-inbound@example.org>',
      subject: 'Mox inbound',
      body: 'hello',
      from: { name: 'Sender', address: 'sender@example.org' },
    });
  });

  it('ignores body owner/account fields and delivers only to the RcptTo owner', async () => {
    const { app, url } = await boot();
    app.accountSync.connectAccount({
      ownerId: 'usr_b',
      accountId: 'acc_b',
      provider: 'QUANT_MOX',
      email: 'b@quantmail.in',
      credentials: { moxApiKey: 'qm_mox_test_b' },
    });
    const body = moxIncoming({
      ownerId: 'usr_b',
      accountId: 'acc_b',
      MessageID: '<owner-spoof@example.org>',
    });
    const res = await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: bearer, body });
    expect(res.status).toBe(201);
    const founderMessages = app.inbox.listThreads({ ownerId: 'usr_founder' }).flatMap((thread) => thread.messages);
    expect(founderMessages).toHaveLength(1);
    expect(founderMessages[0]).toMatchObject({ ownerId: 'usr_founder', accountId: 'acc_relay', folder: 'INBOX' });
    expect(app.inbox.listThreads({ ownerId: 'usr_b' })).toHaveLength(0);
  });

  it('rejects an unknown envelope recipient with 404 and logs no message body', async () => {
    const { app, url } = await boot();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const body = moxIncoming(
        { Text: 'do not log this message body', MessageID: '<unknown-recipient@example.org>' },
        { RcptTo: 'unknown@quantmail.in' },
      );
      const res = await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: bearer, body });
      expect(res.status).toBe(404);
      expect((await errorOf(res)).code).toBe('UNKNOWN_RECIPIENT');
      const logged = consoleError.mock.calls.flat().join(' ');
      expect(logged).toContain('unknown@quantmail.in');
      expect(logged).not.toContain('do not log this message body');
      expect(app.inbox.listThreads({})).toHaveLength(0);
    } finally {
      consoleError.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Fix 1: Idempotency-Key on send
// ---------------------------------------------------------------------------

describe('Idempotency-Key on send routes', () => {
  const sendBody = {
    ownerId: 'usr_idem',
    from: 'idem@quantmail.in',
    to: ['friend@example.com'],
    subject: 'Only once',
    body: 'hello',
  };

  it('sends once and replays the stored response for a retry with the same key', async () => {
    const { url, moxClient } = await boot();
    const post = () =>
      fetch(`${url}/v1/mail/send`, {
        method: 'POST',
        headers: { ...json, 'idempotency-key': 'retry-key-1' },
        body: JSON.stringify(sendBody),
      });
    const first = await post();
    expect(first.status).toBe(201);
    expect(first.headers.get('idempotent-replayed')).toBeNull();
    const firstJson = await first.json();

    const retry = await post();
    expect(retry.status).toBe(201);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(await retry.json()).toEqual(firstJson);
    expect(moxClient.deliveries).toHaveLength(1);
  });

  it('accepts the key in the body and ignores it when hashing', async () => {
    const { url, moxClient } = await boot();
    const post = (extra: Record<string, unknown>, headers: Record<string, string> = {}) =>
      fetch(`${url}/v1/mail/send`, {
        method: 'POST',
        headers: { ...json, ...headers },
        body: JSON.stringify({ ...sendBody, ...extra }),
      });
    expect((await post({ idempotencyKey: 'body-key' })).status).toBe(201);
    // Same request sent with the header instead: same key, same hash after dropping the field.
    const viaHeader = await post({}, { 'idempotency-key': 'body-key' });
    expect(viaHeader.status).toBe(201);
    expect(viaHeader.headers.get('idempotent-replayed')).toBe('true');
    expect(moxClient.deliveries).toHaveLength(1);
  });

  it('refuses the same key with a different body (409) and sends nothing more', async () => {
    const { url, moxClient } = await boot();
    const post = (subject: string) =>
      fetch(`${url}/v1/mail/send`, {
        method: 'POST',
        headers: { ...json, 'idempotency-key': 'mismatch-key' },
        body: JSON.stringify({ ...sendBody, subject }),
      });
    expect((await post('first')).status).toBe(201);
    const second = await post('different');
    expect(second.status).toBe(409);
    expect((await errorOf(second)).code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(moxClient.deliveries).toHaveLength(1);
  });

  it('scopes keys per owner and does not store failed sends', async () => {
    const { url, moxClient } = await boot();
    const post = (body: Record<string, unknown>) =>
      fetch(`${url}/v1/mail/send`, {
        method: 'POST',
        headers: { ...json, 'idempotency-key': 'shared-key' },
        body: JSON.stringify(body),
      });
    // A 400 is not stored: the same key then works for the corrected request.
    const bad = await post({ ...sendBody, to: [] });
    expect(bad.status).toBe(400);
    expect((await post(sendBody)).status).toBe(201);
    // Another owner using the same key string gets its own send.
    const other = await post({ ...sendBody, ownerId: 'usr_other', from: 'other@quantmail.in' });
    expect(other.status).toBe(201);
    expect(other.headers.get('idempotent-replayed')).toBeNull();
    expect(moxClient.deliveries).toHaveLength(2);
  });

  it('does not store the 403 approval response, so a retry with a grant can still send', async () => {
    const { url, moxClient } = await boot();
    const res = await fetch(`${url}/v1/mail/send`, {
      method: 'POST',
      headers: { ...json, 'idempotency-key': 'approval-key', 'x-quant-mcp-caller': 'true' },
      body: JSON.stringify(sendBody),
    });
    expect(res.status).toBe(403);
    const again = await fetch(`${url}/v1/mail/send`, {
      method: 'POST',
      headers: { ...json, 'idempotency-key': 'approval-key', 'x-quant-mcp-caller': 'true' },
      body: JSON.stringify(sendBody),
    });
    expect(again.status).toBe(403);
    expect(again.headers.get('idempotent-replayed')).toBeNull();
    expect(moxClient.deliveries).toHaveLength(0);
  });

  it('rejects a malformed key with 400', async () => {
    const { url } = await boot();
    const res = await fetch(`${url}/v1/mail/send`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ ...sendBody, idempotencyKey: 'has space' }),
    });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('INVALID_IDEMPOTENCY_KEY');
  });

  it('dedupes POST /v1/emails and /v1/emails/batch retries', async () => {
    const { app, url, moxClient } = await boot();
    const apiKey = app.developerApi.createApiKey('usr_dev', { name: 'idem' }).token;
    const auth = { ...json, authorization: `Bearer ${apiKey}`, 'idempotency-key': 'dev-key' };
    const email = { from: 'founder@quantmail.in', to: ['user@example.com'], subject: 'Hi', html: '<p>x</p>' };

    const single = () => fetch(`${url}/v1/emails`, { method: 'POST', headers: auth, body: JSON.stringify(email) });
    const a = await single();
    expect(a.status).toBe(201);
    const b = await single();
    expect(b.status).toBe(201);
    expect(b.headers.get('idempotent-replayed')).toBe('true');
    expect(await b.json()).toEqual(await a.json());

    // Same key string on another route is a separate scope.
    const batch = () =>
      fetch(`${url}/v1/emails/batch`, { method: 'POST', headers: auth, body: JSON.stringify([email, email]) });
    expect((await batch()).status).toBe(201);
    const batchRetry = await batch();
    expect(batchRetry.status).toBe(201);
    expect(batchRetry.headers.get('idempotent-replayed')).toBe('true');

    expect(moxClient.deliveries).toHaveLength(3);
  });

  describe('batch progress under one key', () => {
    const email = (n: number) => ({
      from: 'founder@quantmail.in',
      to: [`user${n}@example.com`],
      subject: `Item ${n}`,
      html: '<p>x</p>',
    });
    const items = [0, 1, 2, 3, 4].map(email);

    /** Makes the Nth (1-based) call to sendMessage throw once, then behave normally. */
    function failOnceAt(moxClient: InMemoryMoxClient, n: number) {
      const original = moxClient.sendMessage.bind(moxClient);
      let calls = 0;
      moxClient.sendMessage = async (request) => {
        calls += 1;
        if (calls === n) throw new Error('relay down');
        return original(request);
      };
    }

    const recipients = (moxClient: InMemoryMoxClient) => moxClient.deliveries.map((d) => d.request.to[0]);

    it('a batch that fails at item 3 is resumed by the retry, which sends only items 3..5 once', async () => {
      const { app, url, moxClient } = await boot();
      const apiKey = app.developerApi.createApiKey('usr_batch', { name: 'batch' }).token;
      const headers = { ...json, authorization: `Bearer ${apiKey}`, 'idempotency-key': 'batch-resume' };
      const post = () => fetch(`${url}/v1/emails/batch`, { method: 'POST', headers, body: JSON.stringify(items) });
      failOnceAt(moxClient, 3);

      const failed = await post();
      expect(failed.status).toBeGreaterThanOrEqual(400);
      expect(recipients(moxClient)).toEqual(['user0@example.com', 'user1@example.com']);

      const retry = await post();
      expect(retry.status).toBe(201);
      expect(retry.headers.get('idempotent-replayed')).toBeNull();
      expect(recipients(moxClient)).toEqual([0, 1, 2, 3, 4].map((n) => `user${n}@example.com`));
      const retryJson = (await retry.json()) as { data?: unknown[] } | unknown[];
      const results = Array.isArray(retryJson) ? retryJson : (retryJson.data ?? []);
      expect(results).toHaveLength(5);

      // A third attempt replays the full result and sends nothing.
      const again = await post();
      expect(again.status).toBe(201);
      expect(again.headers.get('idempotent-replayed')).toBe('true');
      expect(moxClient.deliveries).toHaveLength(5);
    });

    it('a retry after a fully successful batch sends nothing', async () => {
      const { app, url, moxClient } = await boot();
      const apiKey = app.developerApi.createApiKey('usr_batch2', { name: 'batch' }).token;
      const headers = { ...json, authorization: `Bearer ${apiKey}`, 'idempotency-key': 'batch-full' };
      const post = () => fetch(`${url}/v1/emails/batch`, { method: 'POST', headers, body: JSON.stringify(items) });
      const first = await post();
      expect(first.status).toBe(201);
      expect(moxClient.deliveries).toHaveLength(5);
      const retry = await post();
      expect(retry.status).toBe(201);
      expect(retry.headers.get('idempotent-replayed')).toBe('true');
      expect(await retry.json()).toEqual(await first.json());
      expect(moxClient.deliveries).toHaveLength(5);
    });

    it('a changed batch body under the same key is refused after a partial failure', async () => {
      const { app, url, moxClient } = await boot();
      const apiKey = app.developerApi.createApiKey('usr_batch3', { name: 'batch' }).token;
      const headers = { ...json, authorization: `Bearer ${apiKey}`, 'idempotency-key': 'batch-changed' };
      failOnceAt(moxClient, 2);
      const failed = await fetch(`${url}/v1/emails/batch`, { method: 'POST', headers, body: JSON.stringify(items) });
      expect(failed.status).toBeGreaterThanOrEqual(400);
      const changed = await fetch(`${url}/v1/emails/batch`, {
        method: 'POST',
        headers,
        body: JSON.stringify(items.slice(0, 4)),
      });
      expect(changed.status).toBe(409);
      expect(moxClient.deliveries).toHaveLength(1);
    });
  });
});

describe('IdempotencyStore', () => {
  it('replays, rejects mismatches and in-flight duplicates, and expires after the TTL', () => {
    let nowMs = 1_000_000;
    const store = new IdempotencyStore({ ttlMs: 1000, now: () => nowMs });
    const hash = hashIdempotentRequest({ a: 1, b: 2 });
    expect(hashIdempotentRequest({ b: 2, a: 1, idempotencyKey: 'k' })).toBe(hash);

    const claim = store.begin('o', 'r', 'k', hash);
    expect(claim.kind).toBe('claimed');
    expect(() => store.begin('o', 'r', 'k', hash)).toThrow(
      expect.objectContaining({ code: 'IDEMPOTENCY_REQUEST_IN_PROGRESS', statusCode: 409 }),
    );
    if (claim.kind !== 'claimed') throw new Error('expected claim');
    claim.complete({ statusCode: 201, body: { id: 1 } });
    claim.release(); // no-op after complete

    expect(store.begin('o', 'r', 'k', hash)).toEqual({
      kind: 'replay',
      response: { statusCode: 201, body: { id: 1 }, stored: true },
    });
    expect(() => store.begin('o', 'r', 'k', hashIdempotentRequest({ a: 2 }))).toThrow(IdempotencyError);

    nowMs += 1001;
    expect(store.begin('o', 'r', 'k', hash).kind).toBe('claimed');
  });

  it('normalizes keys: header wins, blank means none, junk is refused', () => {
    expect(normalizeIdempotencyKey('hdr', 'body')).toBe('hdr');
    expect(normalizeIdempotencyKey(undefined, 'body')).toBe('body');
    expect(normalizeIdempotencyKey(['first', 'second'])).toBe('first');
    expect(normalizeIdempotencyKey(undefined, undefined)).toBeUndefined();
    expect(normalizeIdempotencyKey('')).toBeUndefined();
    expect(() => normalizeIdempotencyKey('x'.repeat(257))).toThrow(IdempotencyError);
    expect(normalizeIdempotencyKey('x'.repeat(256))).toBe('x'.repeat(256));
    expect(() => normalizeIdempotencyKey(undefined, 42)).toThrow(IdempotencyError);
  });

  it('frees a released key with no progress for a retry', () => {
    const store = new IdempotencyStore();
    const first = store.begin('o', 'r', 'k', 'h');
    if (first.kind !== 'claimed') throw new Error('expected claim');
    first.release();
    const again = store.begin('o', 'r', 'k', 'h');
    expect(again.kind).toBe('claimed');
    if (again.kind === 'claimed') expect(again.priorProgress).toEqual([]);
  });

  it('keeps recorded progress across a release and hands it to the next claim', () => {
    const store = new IdempotencyStore();
    const first = claimed(store.begin('o', 'r', 'k', 'h'));
    first.recordProgress(['a']);
    first.recordProgress(['a', 'b']);
    first.release();
    const second = claimed(store.begin('o', 'r', 'k', 'h'));
    expect(second.priorProgress).toEqual(['a', 'b']);
    expect(() => store.begin('o', 'r', 'k', 'other-hash')).toThrow(
      expect.objectContaining({ code: 'IDEMPOTENCY_KEY_REUSED' }),
    );
  });

  it('lets a request take over an expired lease and stops the old claimant', () => {
    let nowMs = 0;
    const store = new IdempotencyStore({ leaseMs: 100, now: () => nowMs });
    const stale = claimed(store.begin('o', 'r', 'k', 'h'));
    stale.recordProgress(['a']);
    nowMs += 50;
    expect(() => store.begin('o', 'r', 'k', 'h')).toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_REQUEST_IN_PROGRESS' }));
    nowMs += 200;
    const fresh = claimed(store.begin('o', 'r', 'k', 'h'));
    expect(fresh.priorProgress).toEqual(['a']);
    expect(() => stale.recordProgress(['a', 'b'])).toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_CLAIM_LOST' }));
    stale.complete({ statusCode: 201, body: { from: 'stale' } }); // ignored: no longer the owner
    fresh.complete({ statusCode: 201, body: { from: 'fresh' } });
    expect(store.begin('o', 'r', 'k', 'h')).toMatchObject({ kind: 'replay', response: { body: { from: 'fresh' } } });
  });

  it('strips contentBase64 and marks a response over 64 KiB as not stored', () => {
    const store = new IdempotencyStore();
    const small = claimed(store.begin('o', 'r', 'small', 'h'));
    small.complete({ statusCode: 201, body: { attachments: [{ filename: 'a.txt', contentBase64: 'QUJD' }] } });
    expect(store.begin('o', 'r', 'small', 'h')).toEqual({
      kind: 'replay',
      response: { statusCode: 201, body: { attachments: [{ filename: 'a.txt' }] }, stored: true },
    });

    const big = claimed(store.begin('o', 'r', 'big', 'h'));
    big.complete({ statusCode: 201, body: { text: 'x'.repeat(MAX_STORED_RESPONSE_BYTES + 1) } });
    expect(store.begin('o', 'r', 'big', 'h')).toEqual({
      kind: 'replay',
      response: { statusCode: 201, body: null, stored: false },
    });
  });
});

function claimed(claim: IdempotencyClaim): Extract<IdempotencyClaim, { kind: 'claimed' }> {
  if (claim.kind !== 'claimed') throw new Error('expected a claim');
  return claim;
}

describe('IdempotencyStore on sqlite (two processes sharing one file)', () => {
  let dir: string;
  let stores: SqliteMailStore[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qm-idem-'));
    stores = [];
  });

  afterEach(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const open = (options: { leaseMs?: number; now?: () => number } = {}) => {
    const sqlite = new SqliteMailStore({ path: join(dir, 'mail.db') });
    stores.push(sqlite);
    return new IdempotencyStore({ db: sqlite.db, ...options });
  };

  it('lets only one process claim a key, and replays the completed response to the other', () => {
    const a = open();
    const b = open();
    const claim = claimed(a.begin('o', 'r', 'k', 'h'));
    expect(() => b.begin('o', 'r', 'k', 'h')).toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_REQUEST_IN_PROGRESS' }));
    claim.complete({ statusCode: 201, body: { id: 'eml_1' } });
    expect(b.begin('o', 'r', 'k', 'h')).toEqual({
      kind: 'replay',
      response: { statusCode: 201, body: { id: 'eml_1' }, stored: true },
    });
    expect(() => b.begin('o', 'r', 'k', 'other')).toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_KEY_REUSED' }));
  });

  it('survives a restart: a new store on the same file still replays', () => {
    const first = open();
    claimed(first.begin('o', 'r', 'k', 'h')).complete({ statusCode: 202, body: { status: 'SCHEDULED' } });
    const reopened = open();
    expect(reopened.begin('o', 'r', 'k', 'h')).toMatchObject({ kind: 'replay', response: { statusCode: 202 } });
  });

  it('resumes partial progress in another process and deletes a key released with none', () => {
    const a = open();
    const b = open();
    const claim = claimed(a.begin('o', 'r', 'k', 'h'));
    claim.recordProgress([{ id: 1 }, { id: 2 }]);
    claim.release();
    const resumed = claimed(b.begin('o', 'r', 'k', 'h'));
    expect(resumed.priorProgress).toEqual([{ id: 1 }, { id: 2 }]);
    resumed.complete({ statusCode: 201, body: { data: [1, 2, 3] } });

    const empty = claimed(a.begin('o', 'r', 'fresh', 'h'));
    empty.release();
    expect(claimed(b.begin('o', 'r', 'fresh', 'other-hash')).priorProgress).toEqual([]);
  });

  it('hands an expired lease to one taker and refuses progress from the stale claimant', () => {
    let nowMs = 1_000_000;
    const now = () => nowMs;
    const a = open({ leaseMs: 100, now });
    const b = open({ leaseMs: 100, now });
    const stale = claimed(a.begin('o', 'r', 'k', 'h'));
    stale.recordProgress(['x']);
    nowMs += 500;
    const taker = claimed(b.begin('o', 'r', 'k', 'h'));
    expect(taker.priorProgress).toEqual(['x']);
    expect(() => a.begin('o', 'r', 'k', 'h')).toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_REQUEST_IN_PROGRESS' }));
    expect(() => stale.recordProgress(['x', 'y'])).toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_CLAIM_LOST' }));
  });

  it('records an oversized response as completed but not stored', () => {
    const a = open();
    const b = open();
    claimed(a.begin('o', 'r', 'k', 'h')).complete({
      statusCode: 201,
      body: { text: 'x'.repeat(MAX_STORED_RESPONSE_BYTES + 1) },
    });
    expect(b.begin('o', 'r', 'k', 'h')).toEqual({
      kind: 'replay',
      response: { statusCode: 201, body: null, stored: false },
    });
  });

  it('fails closed with 503 when the store cannot be read', () => {
    const a = open();
    stores.pop()?.close();
    expect(() => a.begin('o', 'r', 'k', 'h')).toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_STORE_UNAVAILABLE', statusCode: 503 }));
  });
});

describe('oversized response replay over HTTP', () => {
  it('answers a retry of a send whose response was too large with responseStored=false and does not resend', async () => {
    const { url, moxClient } = await boot();
    const post = () =>
      fetch(`${url}/v1/mail/send`, {
        method: 'POST',
        headers: { ...json, 'idempotency-key': 'big-response' },
        body: JSON.stringify({
          ownerId: 'usr_big',
          from: 'big@quantmail.in',
          to: ['friend@example.com'],
          subject: 'Large',
          body: 'y'.repeat(MAX_STORED_RESPONSE_BYTES + 1024),
        }),
      });
    const first = await post();
    expect(first.status).toBe(201);
    const firstText = await first.text();
    const retry = await post();
    expect(retry.status).toBe(201);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    if (Buffer.byteLength(firstText, 'utf8') > MAX_STORED_RESPONSE_BYTES) {
      expect(await retry.json()).toMatchObject({ replayed: true, responseStored: false });
    }
    expect(moxClient.deliveries).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Fix 2: bearer replay protection on Mox webhooks
// ---------------------------------------------------------------------------

describe('Mox bearer webhook replay protection', () => {
  const outgoing = (queued: string) =>
    JSON.stringify({
      Version: 0,
      Event: 'delayed',
      DSN: false,
      Suppressing: false,
      QueueMsgID: 9,
      FromID: 'from-9',
      MessageID: '<replay-test@quantmail.in>',
      Subject: 'Replay test',
      WebhookQueued: queued,
      Error: '',
      Extra: {},
    });

  const replayedBody = { ok: true, duplicate: true, replayed: true };

  it('accepts an outgoing delivery once and answers an identical replay 200 without reprocessing', async () => {
    const { app, url } = await boot();
    const body = outgoing('2026-12-08T10:00:00Z');
    const first = await fetch(`${url}/v1/webhooks/mox/outgoing`, { method: 'POST', headers: bearer, body });
    expect(first.status).toBe(200);
    const replay = await fetch(`${url}/v1/webhooks/mox/outgoing`, { method: 'POST', headers: bearer, body });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(replayedBody);
    // The ownerId query parameter does not open a new replay window.
    const viaQuery = await fetch(`${url}/v1/webhooks/mox/outgoing?ownerId=usr_x`, {
      method: 'POST',
      headers: bearer,
      body,
    });
    expect(viaQuery.status).toBe(200);
    expect(await viaQuery.json()).toEqual(replayedBody);
    expect(app.developerApi.listSuppressions('usr_x')).toHaveLength(0);
  });

  it('still rejects a replay with a wrong bearer token (401)', async () => {
    const { url } = await boot();
    const body = outgoing('2026-12-08T11:00:00Z');
    expect((await fetch(`${url}/v1/webhooks/mox/outgoing`, { method: 'POST', headers: bearer, body })).status).toBe(200);
    const forged = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: { ...json, authorization: 'Bearer wrong-token-wrong-token-wrong' },
      body,
    });
    expect(forged.status).toBe(401);
  });

  it('still accepts distinct events for the same queued message', async () => {
    const { url } = await boot();
    for (const queued of ['2026-12-08T10:00:00Z', '2026-12-08T10:05:00Z']) {
      const res = await fetch(`${url}/v1/webhooks/mox/outgoing`, { method: 'POST', headers: bearer, body: outgoing(queued) });
      expect(res.status, queued).toBe(200);
    }
  });

  it('answers an inbound re-delivery of the same Message-ID, sender and content 200', async () => {
    const { app, url } = await boot();
    const inbound = (subject: string, overrides: Record<string, unknown> = {}, metaOverrides: Record<string, unknown> = {}) =>
      moxIncoming({ Subject: subject, Text: 'hello', MessageID: '<inbound-replay@example.org>', ...overrides }, metaOverrides);
    const first = await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: bearer, body: inbound('one') });
    expect(first.status).toBe(201);
    // Same content with different JSON formatting and CRLF line endings is still the same delivery.
    const reformatted = JSON.stringify({ ...JSON.parse(inbound('one')), Text: 'hello\r\n' }, null, 2);
    const replay = await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: bearer, body: reformatted });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(replayedBody);

    // Same Message-ID with different content, to another account, or from another sender is new mail.
    const changed = await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: bearer, body: inbound('two') });
    expect(changed.status).toBe(201);
    const otherAccount = await fetch(`${url}/v1/webhooks/mox`, {
      method: 'POST',
      headers: bearer,
      body: inbound('one', { To: [{ Name: 'Second', Address: 'second@quantmail.in' }] }, { RcptTo: 'second@quantmail.in' }),
    });
    expect(otherAccount.status).toBe(201);
    const otherSender = await fetch(`${url}/v1/webhooks/mox`, {
      method: 'POST',
      headers: bearer,
      body: inbound('one', { From: [{ Name: 'Mallory', Address: 'mallory@evil.example' }] }),
    });
    expect(otherSender.status).toBe(201);
    expect(app.inbox.listThreads({ ownerId: 'usr_founder' }).flatMap((t) => t.messages ?? [])).toHaveLength(4);
  });

  it('keys Mox inbound deliveries by the parsed Message-ID, sender and content', async () => {
    const { url } = await boot();
    const incoming = (from: string, subject: string) =>
      moxIncoming({
        From: [{ Address: from }],
        Subject: subject,
        MessageID: '<mox-replay@example.org>',
        Text: 'x',
      });
    const post = (body: string) => fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: bearer, body });
    expect((await post(incoming('a@example.org', 'one'))).status).toBe(201);
    expect((await post(incoming('a@example.org', 'one'))).status).toBe(200);
    expect((await post(incoming('a@example.org', 'two'))).status).toBe(201);
    expect((await post(incoming('b@example.org', 'one'))).status).toBe(201);
  });

  it('dedupes a Mox delivery when non-content metadata changes', async () => {
    const { url } = await boot();
    const first = moxIncoming({ Subject: 'Same mail', Text: 'line one\nline two', MessageID: '<two-paths@example.org>' });
    const retry = moxIncoming(
      { Subject: 'Same mail', Text: 'line one\nline two', MessageID: '<two-paths@example.org>', HTML: '<p>changed</p>' },
      { MsgID: 2, RemoteIP: '192.0.2.2' },
    );
    expect((await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: bearer, body: first })).status).toBe(201);
    expect((await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: bearer, body: retry })).status).toBe(200);
  });

  it('releases the claim when processing fails so Mox can retry', async () => {
    const { url } = await boot();
    // Valid bearer, but no From address: ingest fails with 400 and the delivery is not remembered.
    const broken = moxIncoming({ From: [], Subject: 'missing from', MessageID: '<retry-after-error@example.org>' });
    const first = await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: bearer, body: broken });
    expect(first.status).toBe(400);
    const retry = await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: bearer, body: broken });
    expect(retry.status).toBe(400);
  });
});

describe('WebhookReplayCache', () => {
  let dir: string;
  let stores: SqliteMailStore[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qm-replay-'));
    stores = [];
  });

  afterEach(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const openStore = () => {
    const sqlite = new SqliteMailStore({ path: join(dir, 'mail.db') });
    stores.push(sqlite);
    return sqlite;
  };
  const claimed = (claim: WebhookReplayClaim) => {
    if (claim.kind !== 'claimed') throw new Error(`expected a claim, got ${claim.kind}`);
    return claim;
  };

  for (const mode of ['memory', 'sqlite'] as const) {
    describe(mode, () => {
      const open = (options: { leaseMs?: number; now?: () => number } = {}) =>
        new WebhookReplayCache({ db: mode === 'sqlite' ? openStore().db : undefined, ...options });

      it('claims a key once, reports in_progress while held, and replay after complete', () => {
        const cache = open();
        const claim = claimed(cache.claim('k'));
        expect(cache.claim('k').kind).toBe('in_progress');
        claim.complete();
        expect(cache.claim('k').kind).toBe('replay');
        expect(cache.claim('other').kind).toBe('claimed');
      });

      it('forgets a released key so the retry is accepted', () => {
        const cache = open();
        claimed(cache.claim('k')).release();
        const retry = claimed(cache.claim('k'));
        // A late release or complete from a settled claim does nothing.
        retry.complete();
        retry.release();
        expect(cache.claim('k').kind).toBe('replay');
      });

      it('lets a new request take over a claim whose lease ran out', () => {
        let nowMs = 1_000;
        const cache = open({ leaseMs: 100, now: () => nowMs });
        const stale = claimed(cache.claim('k'));
        nowMs += 101;
        const fresh = claimed(cache.claim('k'));
        // The stale owner no longer holds the key.
        stale.release();
        expect(cache.claim('k').kind).toBe('in_progress');
        fresh.complete();
        expect(cache.claim('k').kind).toBe('replay');
      });

      it('accepts the key again after the TTL', () => {
        let nowMs = 1_000;
        const cache = new WebhookReplayCache({
          db: mode === 'sqlite' ? openStore().db : undefined,
          ttlMs: 1_000,
          now: () => nowMs,
        });
        claimed(cache.claim('k')).complete();
        nowMs += 1_001;
        expect(cache.claim('k').kind).toBe('claimed');
      });
    });
  }

  it('shares claims between two handles on one sqlite file and survives a restart', () => {
    const a = new WebhookReplayCache({ db: openStore().db });
    const b = new WebhookReplayCache({ db: openStore().db });
    const claim = claimed(a.claim('k'));
    expect(b.claim('k').kind).toBe('in_progress');
    claim.complete();
    expect(b.claim('k').kind).toBe('replay');
    stores[0]?.close();
    stores[1]?.close();
    stores = [];
    const restarted = new WebhookReplayCache({ db: openStore().db });
    expect(restarted.claim('k').kind).toBe('replay');
  });

  it('fails closed with 503 when the sqlite store is unusable', () => {
    const sqlite = new SqliteMailStore({ path: join(dir, 'closed.db') });
    const cache = new WebhookReplayCache({ db: sqlite.db });
    sqlite.close();
    expect(() => cache.claim('k')).toThrow(
      expect.objectContaining({ code: 'WEBHOOK_REPLAY_STORE_UNAVAILABLE', statusCode: 503 }),
    );
  });
});

describe('Mox webhook replay across a restart', () => {
  let dir: string;
  let stores: SqliteMailStore[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qm-replay-http-'));
    stores = [];
  });

  afterEach(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('answers a bearer replay 200 after the server restarts on the same database', async () => {
    const body = JSON.stringify({
      Version: 0,
      Event: 'delayed',
      DSN: false,
      Suppressing: false,
      QueueMsgID: 11,
      FromID: 'from-11',
      MessageID: '<restart@quantmail.in>',
      Subject: 'Restart test',
      WebhookQueued: '2026-12-08T12:00:00Z',
      Error: '',
      Extra: {},
    });
    const first = new SqliteMailStore({ path: join(dir, 'mail.db') });
    stores.push(first);
    const before = await boot({ sqliteStore: first });
    expect((await fetch(`${before.url}/v1/webhooks/mox/outgoing`, { method: 'POST', headers: bearer, body })).status).toBe(200);

    const second = new SqliteMailStore({ path: join(dir, 'mail.db') });
    stores.push(second);
    const after = await boot({ sqliteStore: second });
    const replay = await fetch(`${after.url}/v1/webhooks/mox/outgoing`, { method: 'POST', headers: bearer, body });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ ok: true, duplicate: true, replayed: true });
  });
});

describe('MOX_WEBHOOK_IP_ALLOWLIST', () => {
  const body = JSON.stringify({
    Version: 0,
    Event: 'delayed',
    DSN: false,
    Suppressing: false,
    QueueMsgID: 12,
    FromID: 'from-12',
    MessageID: '<allowlist@quantmail.in>',
    Subject: 'Allowlist test',
    WebhookQueued: '2026-12-08T13:00:00Z',
    Error: '',
    Extra: {},
  });

  it('rejects a client address outside the allowlist with 403 before checking the token', async () => {
    const { url } = await boot({ moxWebhookIpAllowlist: '203.0.113.5' });
    // The test client connects from loopback with no X-Forwarded-For, so its address is 127.0.0.1.
    for (const path of ['/v1/webhooks/mox/outgoing', '/v1/webhooks/mox']) {
      const res = await fetch(`${url}${path}`, { method: 'POST', headers: bearer, body });
      expect(res.status, path).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('WEBHOOK_IP_NOT_ALLOWED');
    }
    const wrongToken = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: { ...json, authorization: 'Bearer wrong-token-wrong-token-wrong' },
      body,
    });
    expect(wrongToken.status).toBe(403);
  });

  it('uses the last X-Forwarded-For hop from a loopback proxy', async () => {
    const { url } = await boot({ moxWebhookIpAllowlist: ' 198.51.100.7 , 203.0.113.5' });
    const allowed = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: { ...bearer, 'x-forwarded-for': '10.0.0.1, 203.0.113.5' },
      body,
    });
    expect(allowed.status).toBe(200);
    // A spoofed first hop does not count, and CF-Connecting-IP is ignored.
    const spoofed = await fetch(`${url}/v1/webhooks/mox/outgoing`, {
      method: 'POST',
      headers: { ...bearer, 'x-forwarded-for': '203.0.113.5, 10.0.0.1', 'cf-connecting-ip': '203.0.113.5' },
      body,
    });
    expect(spoofed.status).toBe(403);
  });

  it('reads the allowlist from the environment and is off when unset', async () => {
    process.env['MOX_WEBHOOK_IP_ALLOWLIST'] = '203.0.113.5';
    const blocked = await boot();
    expect((await fetch(`${blocked.url}/v1/webhooks/mox/outgoing`, { method: 'POST', headers: bearer, body })).status).toBe(403);
    delete process.env['MOX_WEBHOOK_IP_ALLOWLIST'];
    const open = await boot();
    expect((await fetch(`${open.url}/v1/webhooks/mox/outgoing`, { method: 'POST', headers: bearer, body })).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Fix 3: inbound Message-ID dedupe
// ---------------------------------------------------------------------------

describe('inbound Message-ID dedupe', () => {
  const base = {
    ownerId: 'usr_dedupe',
    accountId: 'acc_main',
    from: 'Alice <alice@example.org>',
    to: ['dedupe@quantmail.in'],
    subject: 'Hello',
    body: 'first copy',
    messageId: '<dup-1@example.org>',
  };

  it('stores one copy for a repeated Message-ID and reports the duplicate', () => {
    const inbox = new SmartInboxEngine();
    const first = inbox.ingestEmail(base);
    expect(first.duplicate).toBeUndefined();
    // Same content after normalization (CRLF, outer whitespace) is the same mail.
    const second = inbox.ingestEmail({ ...base, subject: ' Hello ', body: 'first copy\r\n' });
    expect(second.duplicate).toBe(true);
    expect(second.message.id).toBe(first.message.id);
    expect(second.thread.messages).toHaveLength(1);
    expect(inbox.listThreads({ ownerId: 'usr_dedupe' })).toHaveLength(1);
  });

  it('stores a reused Message-ID with different content as new mail', () => {
    const inbox = new SmartInboxEngine();
    inbox.ingestEmail(base);
    expect(inbox.ingestEmail({ ...base, body: 'second copy' }).duplicate).toBeUndefined();
    expect(inbox.ingestEmail({ ...base, subject: 'Other subject' }).duplicate).toBeUndefined();
    expect(inbox.ingestEmail({ ...base, body: 'second copy' }).duplicate).toBe(true);
  });

  it('dedupes raw RFC 5322 mail by its Message-ID header', () => {
    const inbox = new SmartInboxEngine();
    const raw = [
      'From: Alice <alice@example.org>',
      'To: dedupe@quantmail.in',
      'Subject: Raw',
      'Message-ID: <raw-dup@example.org>',
      '',
      'body',
    ].join('\r\n');
    inbox.ingestEmail({ ownerId: 'usr_dedupe', accountId: 'acc_main', rawEmail: raw });
    expect(inbox.ingestEmail({ ownerId: 'usr_dedupe', accountId: 'acc_main', rawEmail: raw }).duplicate).toBe(true);
  });

  it('keeps mail without a Message-ID, other owners, other accounts, and the sent copy', () => {
    const inbox = new SmartInboxEngine();
    const { messageId: _drop, ...noId } = base;
    const raw = ['From: Alice <alice@example.org>', 'To: dedupe@quantmail.in', 'Subject: No id', '', 'body'].join('\r\n');
    expect(inbox.ingestEmail(noId).duplicate).toBeUndefined();
    expect(inbox.ingestEmail(noId).duplicate).toBeUndefined();
    expect(inbox.ingestEmail({ ownerId: 'usr_dedupe', accountId: 'acc_main', rawEmail: raw }).duplicate).toBeUndefined();
    expect(inbox.ingestEmail({ ownerId: 'usr_dedupe', accountId: 'acc_main', rawEmail: raw }).duplicate).toBeUndefined();

    inbox.ingestEmail(base);
    expect(inbox.ingestEmail({ ...base, ownerId: 'usr_someone_else' }).duplicate).toBeUndefined();
    expect(inbox.ingestEmail({ ...base, accountId: 'acc_second' }).duplicate).toBeUndefined();
    expect(inbox.ingestEmail({ ...base, folder: 'SENT' }).duplicate).toBeUndefined();
    expect(inbox.ingestEmail({ ...base, folder: 'SENT' }).duplicate).toBe(true);
  });

  it('does not treat a reply that references the id as a duplicate', () => {
    const inbox = new SmartInboxEngine();
    inbox.ingestEmail(base);
    const reply = inbox.ingestEmail({
      ...base,
      messageId: '<dup-1-reply@example.org>',
      inReplyTo: '<dup-1@example.org>',
      references: ['<dup-1@example.org>'],
    });
    expect(reply.duplicate).toBeUndefined();
    expect(reply.thread.messages).toHaveLength(2);
  });

  it('answers 200 with duplicate=true when a signed webhook re-delivers the same mail', async () => {
    const { url } = await boot();
    // Different bytes (indented JSON) but the same Message-ID, sender and content.
    const body = (n: number) =>
      JSON.stringify(
        JSON.parse(
          moxIncoming({
            From: [{ Name: 'Alice', Address: 'alice@example.org' }],
            Subject: base.subject,
            Text: base.body,
            MessageID: '<hook-dup@example.org>',
          }),
        ),
        null,
        n === 1 ? undefined : 2,
      );
    // Signed requests are replay-checked per signature, not by the bearer cache, so a second
    // signed delivery with a new timestamp reaches ingest and hits the Message-ID dedupe.
    const signed = (payload: string, ts: number) => ({
      ...json,
      'x-mox-signature': signMoxWebhookPayload(payload, SECRET, { timestampSec: ts }),
      'x-mox-timestamp': String(ts),
    });
    const ts = Math.floor(Date.now() / 1000);
    const one = body(1);
    const first = await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: signed(one, ts), body: one });
    expect(first.status).toBe(201);
    expect(((await first.json()) as { duplicate?: boolean }).duplicate).toBeUndefined();
    const two = body(2);
    const second = await fetch(`${url}/v1/webhooks/mox`, { method: 'POST', headers: signed(two, ts + 1), body: two });
    expect(second.status).toBe(200);
    const secondJson = (await second.json()) as { duplicate?: boolean; thread: { messages: unknown[] } };
    expect(secondJson.duplicate).toBe(true);
    expect(secondJson.thread.messages).toHaveLength(1);
  });
});
