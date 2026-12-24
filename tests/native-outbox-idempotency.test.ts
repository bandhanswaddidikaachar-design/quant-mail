import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface ComposeAttachmentInput {
  filename: string;
  contentType: string;
  contentBase64: string;
}

interface SendMailRequest {
  accountId?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  htmlBody?: string;
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
  attachments?: ComposeAttachmentInput[];
  scheduledAt?: string;
  undoSendSeconds?: number;
  importance?: 'low' | 'normal' | 'high';
  idempotencyKey?: string;
}

interface SendMailResult {
  status: 'pending' | 'scheduled' | 'sent';
  jobId?: string;
  sendAt?: string;
}

interface OutboxItem {
  id: string;
  createdAt: number;
  updatedAt: number;
  attempts: number;
  lastError?: string;
  payload: SendMailRequest;
}

interface OutboxFlushResult {
  sent: number;
  failed: number;
  remaining: number;
}

interface ApiComposeModule {
  createSendIdempotencyKey(): string;
  normalizeSendResult(value: unknown): SendMailResult;
  sendMail(input: SendMailRequest): Promise<SendMailResult>;
  withNewSendIdempotencyKey(input: SendMailRequest): SendMailRequest & { idempotencyKey: string };
}

interface OfflineCacheModule {
  OFFLINE_OUTBOX_KEY: string;
  countOutbox(): Promise<number>;
  enqueueOutboxItem(input: SendMailRequest): Promise<OutboxItem>;
  flushOutbox(sendFn: (item: OutboxItem) => Promise<unknown>): Promise<OutboxFlushResult>;
  isOfflineError(error: unknown): boolean;
  listOutbox(): Promise<OutboxItem[]>;
}

const mockState = vi.hoisted(() => {
  const storage = new Map<string, string>();
  const calls: Array<{ endpoint: string; options: { method?: string; body?: unknown } }> = [];
  let uuidCounter = 0;
  return {
    storage,
    calls,
    nextUuid: () => {
      uuidCounter += 1;
      return `00000000-0000-4000-8000-${String(uuidCounter).padStart(12, '0')}`;
    },
  };
});

// Resolve through the mobile package so tests use the same RN/Expo modules as the app,
// without hard-coding pnpm's machine-specific storage paths.
const mobileRequire = createRequire(resolve(process.cwd(), 'apps/mobile/package.json'));
const resolvedMobileModules = {
  reactNative: mobileRequire.resolve('react-native'),
  asyncStorage: mobileRequire.resolve('@react-native-async-storage/async-storage'),
  expoCrypto: mobileRequire.resolve('expo-crypto'),
  expoWebBrowser: mobileRequire.resolve('expo-web-browser'),
  expoNotifications: mobileRequire.resolve('expo-notifications'),
  expoConstants: mobileRequire.resolve('expo-constants'),
};

vi.doMock(resolvedMobileModules.reactNative, () => ({
  Platform: { OS: 'android' },
}));
vi.doMock(resolvedMobileModules.asyncStorage, () => ({
  default: {
    getItem: async (key: string) => mockState.storage.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      mockState.storage.set(key, value);
    },
    removeItem: async (key: string) => {
      mockState.storage.delete(key);
    },
    clear: async () => {
      mockState.storage.clear();
    },
    getAllKeys: async () => [...mockState.storage.keys()],
    multiRemove: async (keys: string[]) => {
      for (const key of keys) mockState.storage.delete(key);
    },
  },
}));
vi.doMock(resolvedMobileModules.expoCrypto, () => ({
  randomUUID: () => mockState.nextUuid(),
}));
vi.doMock(resolvedMobileModules.expoWebBrowser, () => ({
  openAuthSessionAsync: async () => ({ type: 'cancel' }),
}));
vi.doMock(resolvedMobileModules.expoNotifications, () => ({}));
vi.doMock(resolvedMobileModules.expoConstants, () => ({
  default: { expoConfig: { extra: {} } },
}));

const apiComposePath = resolve(process.cwd(), 'apps/mobile/src/lib/api-compose.ts');
const offlineCachePath = resolve(process.cwd(), 'apps/mobile/src/lib/offline-cache.ts');
if (!existsSync(apiComposePath) || !existsSync(offlineCachePath)) {
  throw new Error('Expected real mobile production modules to exist');
}

// Load the real production modules at runtime while keeping their React Native/Expo type
// dependencies out of the root NodeNext TypeScript program.
const {
  createSendIdempotencyKey,
  normalizeSendResult,
  sendMail,
  withNewSendIdempotencyKey,
} = (await import(pathToFileURL(apiComposePath).href)) as ApiComposeModule;
const {
  OFFLINE_OUTBOX_KEY,
  countOutbox,
  enqueueOutboxItem,
  flushOutbox,
  isOfflineError,
  listOutbox,
} = (await import(pathToFileURL(offlineCachePath).href)) as OfflineCacheModule;

const baseRequest: SendMailRequest = {
  accountId: 'acct_1',
  to: ['alice@example.com'],
  subject: 'Hello',
  body: 'Plain body',
  htmlBody: '<p>Plain body</p>',
};

type MockResponse = { ok: boolean; status?: number; body?: unknown; throws?: Error };

function mockFetchResponses(responses: MockResponse[]): void {
  const fetchMock = vi.fn(async (url: string, init: { method?: string; body?: string }) => {
    const next = responses.shift();
    if (!next) throw new Error(`Unexpected fetch to ${url}`);
    mockState.calls.push({
      endpoint: String(url),
      options: {
        method: init.method,
        body: init.body ? JSON.parse(init.body) : undefined,
      },
    });
    if (next.throws) throw next.throws;
    const status = next.status ?? (next.ok ? 200 : 500);
    const body = next.body ?? (next.ok ? { status: 'SENT' } : { error: { code: 'FAILED', message: 'failed' } });
    return {
      ok: next.ok,
      status,
      statusText: next.ok ? 'OK' : 'Error',
      headers: new Headers(),
      json: async () => body,
    } as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
}

beforeEach(() => {
  mockState.storage.clear();
  mockState.calls.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('native send idempotency helper', () => {
  it('generates a distinct valid key for every new logical send', () => {
    const first = createSendIdempotencyKey();
    const second = createSendIdempotencyKey();
    expect(first).toMatch(/^[\x21-\x7e]{1,256}$/);
    expect(second).toMatch(/^[\x21-\x7e]{1,256}$/);
    expect(first).not.toBe(second);
  });

  it('builds a fresh payload without mutating the input or recycling an existing key', () => {
    const input = { ...baseRequest, idempotencyKey: 'draft-key-must-not-be-reused' };
    const first = withNewSendIdempotencyKey(input);
    const second = withNewSendIdempotencyKey(input);
    expect(input.idempotencyKey).toBe('draft-key-must-not-be-reused');
    expect(first.idempotencyKey).not.toBe(input.idempotencyKey);
    expect(second.idempotencyKey).not.toBe(input.idempotencyKey);
    expect(first.idempotencyKey).not.toBe(second.idempotencyKey);
    expect(first.to).toEqual(baseRequest.to);
    expect(first.subject).toBe(baseRequest.subject);
  });
});

describe('sendMail production path', () => {
  it('posts the key in the /v1/mail/send body and reuses it when the same payload is retried', async () => {
    mockFetchResponses([
      { ok: false, status: 0, throws: new TypeError('Network request failed') },
      { ok: true, status: 200, body: { status: 'SENT' } },
    ]);
    const payload = withNewSendIdempotencyKey({
      ...baseRequest,
      cc: ['cc@example.com'],
      bcc: ['bcc@example.com'],
      inReplyTo: '<one@example.com>',
      references: ['<one@example.com>'],
      undoSendSeconds: 5,
      importance: 'high',
    });

    await expect(sendMail(payload)).rejects.toThrow('Network request failed');
    expect(mockState.calls).toHaveLength(1);
    expect(mockState.calls[0]!.endpoint).toContain('/v1/mail/send');
    expect(mockState.calls[0]!.options.method).toBe('POST');
    expect(mockState.calls[0]!.options.body).toEqual(payload);

    const result = await sendMail(payload);
    expect(result).toEqual({ status: 'sent', jobId: undefined, sendAt: undefined });
    expect(mockState.calls).toHaveLength(2);
    const retried = mockState.calls[1]!.options.body;
    expect(retried).toEqual(payload);
    expect((retried as SendMailRequest).idempotencyKey).toBe(payload.idempotencyKey);
  });

  it('preserves legacy unkeyed requests', async () => {
    mockFetchResponses([{ ok: true, status: 200, body: { status: 'SENT' } }]);
    await sendMail(baseRequest);
    const sent = mockState.calls[0]!.options.body as SendMailRequest;
    expect(sent).toEqual(baseRequest);
    expect('idempotencyKey' in sent).toBe(false);
  });

  it('preserves scheduled and Undo Send semantics with a unique key', async () => {
    mockFetchResponses([
      { ok: true, status: 202, body: { status: 'SCHEDULED', job: { jobId: 'job_1', sendAt: '2030-01-01T10:00:00.000Z' } } },
      { ok: true, status: 202, body: { status: 'PENDING', jobId: 'job_2', sendAt: '2029-12-01T00:00:00.000Z' } },
    ]);
    const scheduled = withNewSendIdempotencyKey({
      ...baseRequest,
      scheduledAt: '2030-01-01T10:00:00.000Z',
    });
    const undo = withNewSendIdempotencyKey({ ...baseRequest, undoSendSeconds: 10 });

    const scheduledResult: SendMailResult = await sendMail(scheduled);
    const undoResult: SendMailResult = await sendMail(undo);
    expect(scheduledResult).toEqual({ status: 'scheduled', jobId: 'job_1', sendAt: '2030-01-01T10:00:00.000Z' });
    expect(undoResult).toEqual({ status: 'pending', jobId: 'job_2', sendAt: '2029-12-01T00:00:00.000Z' });

    const scheduledBody = mockState.calls[0]!.options.body as SendMailRequest;
    const undoBody = mockState.calls[1]!.options.body as SendMailRequest;
    expect(scheduledBody.scheduledAt).toBe('2030-01-01T10:00:00.000Z');
    expect(scheduledBody.undoSendSeconds).toBeUndefined();
    expect(undoBody.undoSendSeconds).toBe(10);
    expect(undoBody.scheduledAt).toBeUndefined();
    expect(scheduledBody.idempotencyKey).not.toBe(undoBody.idempotencyKey);
  });
});

describe('offline outbox round trip', () => {
  it('persists the first-submit key, survives rehydration, and sends the same key on retries', async () => {
    mockFetchResponses([
      { ok: false, status: 0, throws: new TypeError('Network request failed') },
      { ok: false, status: 503, body: { error: { code: 'UNAVAILABLE', message: 'try later' } } },
      { ok: true, status: 200, body: { status: 'SENT' } },
    ]);

    const firstPayload = withNewSendIdempotencyKey(baseRequest);
    await expect(sendMail(firstPayload)).rejects.toThrow('Network request failed');
    expect(isOfflineError(new TypeError('Network request failed'))).toBe(true);
    expect(isOfflineError(Object.assign(new Error('Unauthorized'), { status: 401 }))).toBe(false);

    const enqueued = await enqueueOutboxItem(firstPayload);
    expect(enqueued.payload.idempotencyKey).toBe(firstPayload.idempotencyKey);

    // Simulate app rehydration: clear module-cached data by reading the persisted JSON key directly.
    const raw = mockState.storage.get(OFFLINE_OUTBOX_KEY);
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw!)[0].payload.idempotencyKey).toBe(firstPayload.idempotencyKey);

    const listed: OutboxItem[] = await listOutbox();
    expect(listed).toHaveLength(1);
    expect(listed[0]!.payload.idempotencyKey).toBe(firstPayload.idempotencyKey);

    const sentKeys: Array<string | undefined> = [];
    const firstFlush = await flushOutbox(async (item) => {
      sentKeys.push(item.payload.idempotencyKey);
      await sendMail(item.payload);
    });
    expect(firstFlush).toEqual({ sent: 0, failed: 1, remaining: 1 });

    const afterRetryItems = await listOutbox();
    expect(afterRetryItems).toHaveLength(1);
    expect(afterRetryItems[0]!.attempts).toBe(1);
    expect(afterRetryItems[0]!.payload.idempotencyKey).toBe(firstPayload.idempotencyKey);

    const secondFlush = await flushOutbox(async (item) => {
      sentKeys.push(item.payload.idempotencyKey);
      await sendMail(item.payload);
    });
    expect(secondFlush).toEqual({ sent: 1, failed: 0, remaining: 0 });
    expect(await countOutbox()).toBe(0);
    expect(sentKeys).toEqual([firstPayload.idempotencyKey, firstPayload.idempotencyKey]);

    const sentBodies = mockState.calls.map((call) => call.options.body as SendMailRequest);
    expect(sentBodies.map((body) => body.idempotencyKey)).toEqual([
      firstPayload.idempotencyKey,
      firstPayload.idempotencyKey,
      firstPayload.idempotencyKey,
    ]);
  });

  it('keeps distinct keys for two fresh submits queued in the same outbox', async () => {
    const first = withNewSendIdempotencyKey({ ...baseRequest, subject: 'First' });
    const second = withNewSendIdempotencyKey({ ...baseRequest, subject: 'Second' });
    await enqueueOutboxItem(first);
    await enqueueOutboxItem(second);
    const items = await listOutbox();
    expect(items).toHaveLength(2);
    expect(items[0]!.payload.idempotencyKey).not.toBe(items[1]!.payload.idempotencyKey);
  });

  it('normalizes send responses without inventing a sent status', () => {
    expect(normalizeSendResult({ status: 'SENT' })).toEqual({ status: 'sent', jobId: undefined, sendAt: undefined });
    expect(normalizeSendResult({ status: 'pending', jobId: 'j1' })).toEqual({
      status: 'pending',
      jobId: 'j1',
      sendAt: undefined,
    });
    expect(normalizeSendResult({ status: 'SCHEDULED', job: { id: 'j2', scheduledAt: '2030-01-01T00:00:00Z' } })).toEqual({
      status: 'scheduled',
      jobId: 'j2',
      sendAt: '2030-01-01T00:00:00Z',
    });
  });
});
