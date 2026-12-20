import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createPushNotifier,
  handlePushRequest,
  notifyNewMail,
  PushTokenError,
  PushTokenStore,
  type PushLogger,
} from '../src/push-notifications.js';

const servers: Server[] = [];
const stores: PushTokenStore[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  while (stores.length > 0) {
    const store = stores.pop();
    try {
      store?.close();
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeStore(options: ConstructorParameters<typeof PushTokenStore>[0] = {}): PushTokenStore {
  const store = new PushTokenStore(options);
  stores.push(store);
  return store;
}

function silentLogger(): { logger: PushLogger; events: Array<{ level: string; event: string; fields: Record<string, unknown> }> } {
  const events: Array<{ level: string; event: string; fields: Record<string, unknown> }> = [];
  const logger: PushLogger = {
    info: (event, fields = {}) => events.push({ level: 'info', event, fields }),
    warn: (event, fields = {}) => events.push({ level: 'warn', event, fields }),
    error: (event, fields = {}) => events.push({ level: 'error', event, fields }),
  };
  return { logger, events };
}

interface CapturedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  rawBody: string;
}

async function startHttpStub(
  handler: (req: CapturedRequest) => { status?: number; body?: unknown; raw?: string },
): Promise<{ url: string; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body: unknown = undefined;
      try {
        body = rawBody ? JSON.parse(rawBody) : undefined;
      } catch {
        body = undefined;
      }
      const captured: CapturedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
        rawBody,
      };
      requests.push(captured);
      const reply = handler(captured);
      const status = reply.status ?? 200;
      const raw = reply.raw ?? JSON.stringify(reply.body ?? { ok: true });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(raw);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('stub server did not bind a port');
  return { url: `http://127.0.0.1:${address.port}/`, requests };
}

describe('PushTokenStore', () => {
  it('registers, upserts (rotating updated_at) and lists tokens per account', () => {
    let now = 1_000;
    const store = makeStore({ now: () => now });
    const first = store.register({
      accountId: 'acct-a',
      token: 'ExpoPushToken[token-abc]',
      platform: 'ios',
      deviceLabel: 'iPhone 16',
    });
    expect(first.id).toMatch(/^pt_/);
    expect(first.accountId).toBe('acct-a');
    expect(first.platform).toBe('ios');
    expect(first.deviceLabel).toBe('iPhone 16');
    expect(first.createdAt).toBe(1_000);
    expect(first.updatedAt).toBe(1_000);

    now = 2_000;
    const updated = store.register({
      accountId: 'acct-a',
      token: 'ExpoPushToken[token-abc]',
      platform: 'android',
      deviceLabel: 'Pixel 9',
    });
    expect(updated.id).toBe(first.id);
    expect(updated.createdAt).toBe(1_000);
    expect(updated.updatedAt).toBe(2_000);
    expect(updated.platform).toBe('android');
    expect(updated.deviceLabel).toBe('Pixel 9');
    expect(store.countForAccount('acct-a')).toBe(1);

    const list = store.listForAccount('acct-a');
    expect(list).toHaveLength(1);
    expect(list[0]?.token).toBe('ExpoPushToken[token-abc]');
  });

  it('isolates accounts and removes tokens only for their owner', () => {
    const store = makeStore();
    store.register({ accountId: 'acct-a', token: 'shared-token-123', platform: 'android' });
    store.register({ accountId: 'acct-b', token: 'shared-token-123', platform: 'android' });
    store.register({ accountId: 'acct-b', token: 'other-token-456', platform: 'ios' });

    expect(store.unregister('acct-a', 'other-token-456')).toBe(false);
    expect(store.listForAccount('acct-b')).toHaveLength(2);

    expect(store.unregister('acct-a', 'shared-token-123')).toBe(true);
    expect(store.listForAccount('acct-a')).toHaveLength(0);
    expect(store.listForAccount('acct-b')).toHaveLength(2);

    expect(store.deleteAllForAccount('acct-b')).toBe(2);
    expect(store.listForAccount('acct-b')).toHaveLength(0);
  });

  it('caps tokens per account and evicts the least recently updated', () => {
    let now = 100;
    const store = makeStore({ now: () => now, maxTokensPerAccount: 3 });
    for (let index = 0; index < 5; index += 1) {
      now += 10;
      store.register({ accountId: 'acct-cap', token: `token-cap-${index}`, platform: 'android' });
    }
    const tokens = store.listForAccount('acct-cap').map((record) => record.token);
    expect(tokens).toHaveLength(3);
    expect(tokens).toEqual(expect.arrayContaining(['token-cap-2', 'token-cap-3', 'token-cap-4']));
    expect(tokens).not.toContain('token-cap-0');
    expect(tokens).not.toContain('token-cap-1');

    // Touching an old token makes it the newest, so another insert keeps it.
    now = 500;
    store.register({ accountId: 'acct-cap', token: 'token-cap-2', platform: 'android' });
    now = 600;
    store.register({ accountId: 'acct-cap', token: 'token-cap-5', platform: 'android' });
    expect(store.listForAccount('acct-cap').map((record) => record.token)).toContain('token-cap-2');
  });

  it('rejects invalid tokens, platforms and labels', () => {
    const store = makeStore();
    expect(() => store.register({ accountId: '', token: 'token-1', platform: 'ios' })).toThrow(PushTokenError);
    expect(() => store.register({ accountId: 'acct-a', token: '', platform: 'ios' })).toThrow(PushTokenError);
    expect(() => store.register({ accountId: 'acct-a', token: 'has space', platform: 'ios' })).toThrow(PushTokenError);
    expect(() => store.register({ accountId: 'acct-a', token: 'x'.repeat(4097), platform: 'ios' })).toThrow(
      PushTokenError,
    );
    expect(() =>
      store.register({ accountId: 'acct-a', token: 'token-1', platform: 'windows' as unknown as 'ios' }),
    ).toThrow(PushTokenError);
    expect(() =>
      store.register({ accountId: 'acct-a', token: 'token-1', platform: 'ios', deviceLabel: 'x'.repeat(121) }),
    ).toThrow(PushTokenError);
    expect(store.unregister('acct-a', '')).toBe(false);
  });

  it('persists tokens in a SQLite file and accepts an existing DatabaseSync connection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quantmail-push-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'push.sqlite');
    const store = new PushTokenStore(dbPath);
    store.register({ accountId: 'acct-file', token: 'file-token-1', platform: 'android' });
    store.close();

    const reopened = makeStore(dbPath);
    expect(reopened.listForAccount('acct-file').map((record) => record.token)).toEqual(['file-token-1']);

    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(dbPath);
    const shared = makeStore({ db: raw });
    shared.register({ accountId: 'acct-file', token: 'file-token-2', platform: 'ios' });
    expect(shared.listForAccount('acct-file')).toHaveLength(2);
    shared.close();
    // The externally owned connection stays open.
    expect(raw.prepare('SELECT COUNT(*) AS count FROM push_tokens').get()).toBeTruthy();
    raw.close();
  });
});

describe('notifyNewMail', () => {
  it('is a safe no-op when the account has no tokens', async () => {
    const store = makeStore();
    const { logger, events } = silentLogger();
    let calls = 0;
    const result = await notifyNewMail(
      store,
      'acct-none',
      { threadId: 'thread-1', sender: 'Alice', subject: 'Hello' },
      {
        logger,
        fetchImpl: (async () => {
          calls += 1;
          throw new Error('should not be called');
        }) as unknown as typeof fetch,
      },
    );
    expect(result).toEqual({ ok: true, sent: 0, skipped: 'no_tokens' });
    expect(calls).toBe(0);
    expect(events.some((entry) => entry.event === 'dispatch_skipped' && entry.fields.reason === 'no_tokens')).toBe(true);
  });

  it('sends a generic Expo payload with threadId data only when preview is disabled', async () => {
    const stub = await startHttpStub(() => ({
      status: 200,
      body: { data: [{ status: 'ok', id: 'ticket-1' }] },
    }));
    const store = makeStore();
    const expoToken = 'ExponentPushToken[secret-token-value-123]';
    store.register({ accountId: 'acct-expo', token: expoToken, platform: 'ios' });
    const { logger, events } = silentLogger();

    const result = await notifyNewMail(
      store,
      'acct-expo',
      { threadId: 'thread-42', sender: 'Private Sender', subject: 'Sensitive Subject' },
      {
        expoPushUrl: stub.url,
        logger,
        env: { QUANTMAIL_PUSH_ENABLED: '1' },
      },
    );

    expect(result).toEqual({ ok: true, sent: 1, failed: 0 });
    expect(stub.requests).toHaveLength(1);
    const request = stub.requests[0]!;
    expect(request.method).toBe('POST');
    expect(request.headers['content-type']).toContain('application/json');
    const payload = request.body as Record<string, unknown>;
    expect(payload['to']).toBe(expoToken);
    expect(payload['title']).toBe('QuantMail');
    expect(payload['body']).toBe('You have a new email');
    expect(payload['data']).toEqual({ threadId: 'thread-42' });
    expect(JSON.stringify(payload)).not.toContain('Private Sender');
    expect(JSON.stringify(payload)).not.toContain('Sensitive Subject');

    const logged = JSON.stringify(events);
    expect(logged).not.toContain(expoToken);
    expect(logged).not.toContain('secret-token-value-123');
  });

  it('includes truncated sender and subject when preview is enabled', async () => {
    const stub = await startHttpStub(() => ({ status: 200, body: { data: [{ status: 'ok' }] } }));
    const store = makeStore();
    store.register({ accountId: 'acct-preview', token: 'ExpoPushToken[preview-token]', platform: 'ios' });
    const longSender = 'A'.repeat(120);
    const longSubject = 'B'.repeat(200);

    const result = await notifyNewMail(
      store,
      'acct-preview',
      { threadId: 'thread-preview', sender: longSender, subject: longSubject },
      {
        expoPushUrl: stub.url,
        env: { QUANTMAIL_PUSH_INCLUDE_PREVIEW: '1' },
        logger: silentLogger().logger,
      },
    );

    expect(result.ok).toBe(true);
    expect(result.sent).toBe(1);
    const payload = stub.requests[0]!.body as { title: string; body: string; data: { threadId: string } };
    expect(payload.title).toContain('New mail from');
    expect(payload.title.length).toBeLessThanOrEqual(100);
    expect(payload.title).toContain('A'.repeat(20));
    expect(payload.body.length).toBeLessThanOrEqual(160);
    expect(payload.body).toContain('B'.repeat(40));
    expect(payload.data).toEqual({ threadId: 'thread-preview' });

    // The reusable notifier honours the same options and can override preview.
    const stub2 = await startHttpStub(() => ({ status: 200, body: { data: [{ status: 'ok' }] } }));
    const notifier = createPushNotifier({ expoPushUrl: stub2.url, includePreview: false, logger: silentLogger().logger });
    const out = await notifier.notifyNewMail(
      store,
      'acct-preview',
      { threadId: 'thread-2', sender: 'Bob', subject: 'Hi' },
      { env: {} },
    );
    expect(out.sent).toBe(1);
    expect((stub2.requests[0]!.body as { body: string }).body).toBe('You have a new email');
  });

  it('batches multiple Expo tokens into an array payload', async () => {
    const stub = await startHttpStub(() => ({ status: 200, body: { data: [{ status: 'ok' }, { status: 'ok' }] } }));
    const store = makeStore();
    store.register({ accountId: 'acct-multi', token: 'ExpoPushToken[multi-1]', platform: 'ios' });
    store.register({ accountId: 'acct-multi', token: 'ExponentPushToken[multi-2]', platform: 'android' });
    const result = await notifyNewMail(
      store,
      'acct-multi',
      { threadId: 'thread-multi', sender: 'Alice', subject: 'Batch' },
      { expoPushUrl: stub.url, env: {}, logger: silentLogger().logger },
    );
    expect(result).toEqual({ ok: true, sent: 2, failed: 0 });
    const payload = stub.requests[0]!.body;
    expect(Array.isArray(payload)).toBe(true);
    const messages = payload as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(2);
    expect(messages.every((message) => (message['data'] as { threadId: string }).threadId === 'thread-multi')).toBe(true);
  });

  it('skips safely when push is disabled or when FCM is not configured', async () => {
    let calls = 0;
    const fetchSpy = (async () => {
      calls += 1;
      throw new Error('should not be called');
    }) as unknown as typeof fetch;

    const store = makeStore();
    store.register({ accountId: 'acct-fcm', token: 'fcm-raw-device-token-123', platform: 'android' });
    const { logger, events } = silentLogger();
    const unconfigured = await notifyNewMail(
      store,
      'acct-fcm',
      { threadId: 't1', sender: 'A', subject: 'B' },
      { fetchImpl: fetchSpy, logger, env: {} },
    );
    expect(unconfigured).toEqual({ ok: true, sent: 0, skipped: 'not_configured' });
    expect(calls).toBe(0);
    expect(events.some((entry) => entry.fields.reason === 'fcm_not_configured')).toBe(true);

    store.register({ accountId: 'acct-disabled', token: 'ExpoPushToken[disabled-token]', platform: 'ios' });
    const disabled = await notifyNewMail(
      store,
      'acct-disabled',
      { threadId: 't2', sender: 'A', subject: 'B' },
      { fetchImpl: fetchSpy, logger, env: { QUANTMAIL_PUSH_ENABLED: '0' } },
    );
    expect(disabled).toEqual({ ok: true, sent: 0, skipped: 'not_configured' });
    expect(calls).toBe(0);

    const optOut = await notifyNewMail(
      store,
      'acct-disabled',
      { threadId: 't2', sender: 'A', subject: 'B' },
      { fetchImpl: fetchSpy, logger, env: { QUANTMAIL_PUSH_EXPO_OPT_IN: '0' } },
    );
    expect(optOut).toEqual({ ok: true, sent: 0, skipped: 'not_configured' });
    expect(calls).toBe(0);
  });

  it('sends legacy FCM requests for Android device tokens when a server key is configured', async () => {
    const stub = await startHttpStub(() => ({ status: 200, body: { success: 1, failure: 0 } }));
    const store = makeStore();
    const deviceToken = 'fcm-device-token-abcdef';
    store.register({ accountId: 'acct-fcm2', token: deviceToken, platform: 'android' });
    const result = await notifyNewMail(
      store,
      'acct-fcm2',
      { threadId: 'thread-fcm', sender: 'Carol', subject: 'FCM test' },
      {
        fcmServerKey: 'test-server-key',
        fcmEndpoint: stub.url,
        env: {},
        logger: silentLogger().logger,
      },
    );
    expect(result).toEqual({ ok: true, sent: 1, failed: 0 });
    const request = stub.requests[0]!;
    expect(request.headers['authorization']).toBe('key=test-server-key');
    const payload = request.body as Record<string, unknown>;
    expect(payload['registration_ids']).toEqual([deviceToken]);
    expect(payload['data']).toEqual({ threadId: 'thread-fcm' });
    expect((payload['notification'] as { body: string }).body).toBe('You have a new email');
  });

  it('handles upstream 500 and 429 responses without throwing', async () => {
    for (const status of [500, 429]) {
      const stub = await startHttpStub(() => ({ status, body: { errors: [{ code: 'upstream' }] } }));
      const store = makeStore();
      store.register({ accountId: `acct-${status}`, token: `ExpoPushToken[fail-${status}]`, platform: 'ios' });
      const { logger, events } = silentLogger();
      const result = await notifyNewMail(
        store,
        `acct-${status}`,
        { threadId: 'thread-fail', sender: 'Dave', subject: 'Nope' },
        { expoPushUrl: stub.url, env: {}, logger },
      );
      expect(result).toEqual({ ok: false, sent: 0, failed: 1, status });
      expect(events.some((entry) => entry.level === 'warn' && entry.event === 'expo_send_failed')).toBe(true);
      expect(JSON.stringify(events)).not.toContain(`fail-${status}`);
    }
  });

  it('handles network failures from an injected fetch without throwing', async () => {
    const store = makeStore();
    store.register({ accountId: 'acct-net', token: 'ExpoPushToken[net-fail]', platform: 'ios' });
    const result = await notifyNewMail(
      store,
      'acct-net',
      { threadId: 'thread-net', sender: 'Eve', subject: 'Down' },
      {
        env: {},
        logger: silentLogger().logger,
        fetchImpl: (async () => {
          throw new TypeError('fetch failed');
        }) as unknown as typeof fetch,
      },
    );
    expect(result).toEqual({ ok: false, sent: 0, failed: 1 });
  });
});

describe('handlePushRequest route handler', () => {
  interface RouteHarness {
    url: string;
    store: PushTokenStore;
    setOwner: (ownerId: string | null) => void;
  }

  async function startRouteHarness(): Promise<RouteHarness> {
    const store = makeStore();
    let ownerId: string | null = null;
    const { logger } = silentLogger();
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      void handlePushRequest(req, res, pathname, { ownerId, store, logger })
        .then((handled) => {
          if (!handled) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }));
          }
        })
        .catch(() => {
          if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'INTERNAL_SERVER_ERROR', message: 'error' } }));
          }
        });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('route harness did not bind');
    return {
      url: `http://127.0.0.1:${address.port}`,
      store,
      setOwner: (next) => {
        ownerId = next;
      },
    };
  }

  const postRegister = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${url}/v1/push/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  it('rejects unauthenticated requests with 401', async () => {
    const harness = await startRouteHarness();
    const res = await postRegister(harness.url, { token: 'token-unauth-1', platform: 'ios' });
    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(harness.store.listForAccount('acct-a')).toHaveLength(0);
  });

  it('rejects wrong method, wrong content-type, malformed bodies and oversized bodies', async () => {
    const harness = await startRouteHarness();
    harness.setOwner('acct-a');

    const getRes = await fetch(`${harness.url}/v1/push/register`);
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toContain('POST');
    expect(getRes.headers.get('allow')).toContain('DELETE');

    const wrongType = await fetch(`${harness.url}/v1/push/register`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ token: 'token-1', platform: 'ios' }),
    });
    expect(wrongType.status).toBe(415);
    expect(wrongType.headers.get('cache-control')).toBe('no-store');

    const malformed = await postRegister(harness.url, '{not json');
    expect(malformed.status).toBe(400);
    expect(((await malformed.json()) as { error: { code: string } }).error.code).toBe('INVALID_JSON');

    const arrayBody = await postRegister(harness.url, [1, 2, 3]);
    expect(arrayBody.status).toBe(400);

    const badToken = await postRegister(harness.url, { token: '   ', platform: 'ios' });
    expect(badToken.status).toBe(400);
    expect(((await badToken.json()) as { error: { code: string } }).error.code).toBe('INVALID_TOKEN');

    const badPlatform = await postRegister(harness.url, { token: 'token-valid-1', platform: 'blackberry' });
    expect(badPlatform.status).toBe(400);
    expect(((await badPlatform.json()) as { error: { code: string } }).error.code).toBe('INVALID_PLATFORM');

    const longLabel = await postRegister(harness.url, {
      token: 'token-valid-1',
      platform: 'ios',
      deviceLabel: 'x'.repeat(200),
    });
    expect(longLabel.status).toBe(400);

    const oversized = await postRegister(
      harness.url,
      JSON.stringify({ token: 'token-valid-1', platform: 'ios', deviceLabel: 'y'.repeat(17 * 1024) }),
    );
    expect(oversized.status).toBe(413);

    const unknown = await fetch(`${harness.url}/v1/push/other`);
    expect(unknown.status).toBe(404);
    expect(harness.store.listForAccount('acct-a')).toHaveLength(0);
  });

  it('registers and unregisters tokens for the authenticated owner only', async () => {
    const harness = await startRouteHarness();
    harness.setOwner('acct-a');
    const token = 'ExpoPushToken[route-token-1]';

    const first = await postRegister(harness.url, { token, platform: 'ios', deviceLabel: 'iPhone' });
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.get('x-content-type-options')).toBe('nosniff');
    const firstText = await first.text();
    expect(firstText).not.toContain(token);
    const firstJson = JSON.parse(firstText) as { ok: boolean; id: string };
    expect(firstJson.ok).toBe(true);
    expect(firstJson.id).toMatch(/^pt_/);
    expect(harness.store.listForAccount('acct-a')).toHaveLength(1);

    const again = await postRegister(harness.url, { token, platform: 'ios' });
    const againJson = (await again.json()) as { ok: boolean; id: string };
    expect(againJson.id).toBe(firstJson.id);
    expect(harness.store.listForAccount('acct-a')).toHaveLength(1);

    // Another account cannot delete acct-a's token.
    harness.setOwner('acct-b');
    const crossDelete = await fetch(`${harness.url}/v1/push/register`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    expect(crossDelete.status).toBe(200);
    expect(await crossDelete.json()).toEqual({ ok: true, removed: false });
    expect(harness.store.listForAccount('acct-a')).toHaveLength(1);
    expect(harness.store.listForAccount('acct-b')).toHaveLength(0);

    // The owner can delete its own token; deleting again reports removed: false.
    harness.setOwner('acct-a');
    const deleteOwn = await fetch(`${harness.url}/v1/push/register`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    expect(deleteOwn.status).toBe(200);
    expect(await deleteOwn.json()).toEqual({ ok: true, removed: true });
    expect(harness.store.listForAccount('acct-a')).toHaveLength(0);

    const deleteAgain = await fetch(`${harness.url}/v1/push/register`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    expect(await deleteAgain.json()).toEqual({ ok: true, removed: false });

    const badDelete = await fetch(`${harness.url}/v1/push/register`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: '' }),
    });
    expect(badDelete.status).toBe(400);
  });
});
