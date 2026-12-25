import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface TestMessage {
  id: string;
  threadId: string;
  body: string;
  htmlBody?: string | null;
  sentAt: string;
  createdAt: string;
  [key: string]: unknown;
}

interface BoundsModule {
  OFFLINE_MESSAGE_BODY_LIMIT: number;
  OFFLINE_THREAD_DETAIL_LIMIT: number;
  capThreadMessages(messages: TestMessage[], limit?: number): { messages: TestMessage[]; trimmedCount: number };
  pickEvictions(index: Record<string, number>, keys: string[], limit?: number, protectedKey?: string): string[];
  compactAccessIndex(index: Record<string, number>, keys: string[], evicted: string[]): Record<string, number>;
  sanitizeAccessIndex(value: unknown): Record<string, number>;
}

interface CacheModule {
  OFFLINE_OUTBOX_KEY: string;
  OFFLINE_THREAD_INDEX_KEY: string;
  OFFLINE_THREAD_LIMIT: number;
  clearOfflineCache(accountId?: string | null): Promise<void>;
  enqueueOutboxItem(input: unknown): Promise<{ id: string }>;
  listOutbox(): Promise<Array<{ id: string }>>;
  loadCachedThread(accountId: string, threadId: string): Promise<{ messages: TestMessage[] } | null>;
  offlineThreadKey(accountId: string, threadId: string): string;
  saveCachedThread(accountId: string, thread: unknown, messages: unknown[], cachedAt?: number): Promise<void>;
}

const mockState = vi.hoisted(() => ({ storage: new Map<string, string>() }));

const mobileRequire = createRequire(resolve(process.cwd(), 'apps/mobile/package.json'));
const resolved = {
  reactNative: mobileRequire.resolve('react-native'),
  asyncStorage: mobileRequire.resolve('@react-native-async-storage/async-storage'),
  expoCrypto: mobileRequire.resolve('expo-crypto'),
  expoWebBrowser: mobileRequire.resolve('expo-web-browser'),
  expoNotifications: mobileRequire.resolve('expo-notifications'),
  expoConstants: mobileRequire.resolve('expo-constants'),
};

vi.doMock(resolved.reactNative, () => ({ Platform: { OS: 'android' } }));
vi.doMock(resolved.asyncStorage, () => ({
  default: {
    getItem: async (key: string) => mockState.storage.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      mockState.storage.set(key, value);
    },
    removeItem: async (key: string) => {
      mockState.storage.delete(key);
    },
    getAllKeys: async () => [...mockState.storage.keys()],
    multiRemove: async (keys: string[]) => {
      for (const key of keys) mockState.storage.delete(key);
    },
  },
}));
vi.doMock(resolved.expoCrypto, () => ({ randomUUID: () => '00000000-0000-4000-8000-000000000001' }));
vi.doMock(resolved.expoWebBrowser, () => ({ openAuthSessionAsync: async () => ({ type: 'cancel' }) }));
vi.doMock(resolved.expoNotifications, () => ({}));
vi.doMock(resolved.expoConstants, () => ({ default: { expoConfig: { extra: {} } } }));

const bounds = (await import(
  pathToFileURL(resolve(process.cwd(), 'apps/mobile/src/lib/offline-cache-bounds.ts')).href
)) as BoundsModule;
const cache = (await import(
  pathToFileURL(resolve(process.cwd(), 'apps/mobile/src/lib/offline-cache.ts')).href
)) as CacheModule;

function makeMessages(count: number, threadId = 't'): TestMessage[] {
  return Array.from({ length: count }, (_, i) => {
    const stamp = new Date(Date.UTC(2025, 0, 1, 0, i)).toISOString();
    return {
      id: `m${i}`,
      threadId,
      from: 'a@example.com',
      subject: 'S',
      body: `body-${i}`,
      htmlBody: `<p>body-${i}</p>`,
      sentAt: stamp,
      createdAt: stamp,
    };
  });
}

function makeThread(id: string): Record<string, unknown> {
  return { threadId: id, subject: `Subject ${id}`, messageCount: 1 };
}

beforeEach(() => {
  mockState.storage.clear();
});

describe('capThreadMessages', () => {
  it('leaves threads at or under the cap untouched', () => {
    const messages = makeMessages(bounds.OFFLINE_MESSAGE_BODY_LIMIT);
    const result = bounds.capThreadMessages(messages);
    expect(result.trimmedCount).toBe(0);
    expect(result.messages).toBe(messages);
  });

  it('keeps bodies for the newest 50 and headers for the rest, preserving order and count', () => {
    const messages = makeMessages(60);
    const { messages: capped, trimmedCount } = bounds.capThreadMessages(messages);
    expect(trimmedCount).toBe(10);
    expect(capped).toHaveLength(60);
    expect(capped.map((m) => m.id)).toEqual(messages.map((m) => m.id));
    for (let i = 0; i < 10; i += 1) {
      expect(capped[i]!.body).toBe('');
      expect(capped[i]!.htmlBody).toBeNull();
      expect(capped[i]!.sentAt).toBe(messages[i]!.sentAt);
    }
    for (let i = 10; i < 60; i += 1) expect(capped[i]!.body).toBe(`body-${i}`);
  });

  it('ranks by sentAt, not array position', () => {
    const messages = makeMessages(5).reverse(); // newest first
    const { messages: capped } = bounds.capThreadMessages(messages, 2);
    expect(capped.filter((m) => m.body !== '').map((m) => m.id).sort()).toEqual(['m3', 'm4']);
  });
});

describe('pickEvictions', () => {
  it('evicts least recently used first and only the excess', () => {
    const keys = ['a', 'b', 'c', 'd'];
    const index = { a: 40, b: 10, c: 30, d: 20 };
    expect(bounds.pickEvictions(index, keys, 2)).toEqual(['b', 'd']);
    expect(bounds.pickEvictions(index, keys, 4)).toEqual([]);
  });

  it('evicts records missing from the index before indexed ones', () => {
    expect(bounds.pickEvictions({ a: 5, b: 6 }, ['a', 'b', 'legacy'], 2)).toEqual(['legacy']);
  });

  it('never evicts the protected key', () => {
    expect(bounds.pickEvictions({ a: 1, b: 2, c: 3 }, ['a', 'b', 'c'], 2, 'a')).toEqual(['b']);
  });

  it('compacts the index to surviving keys and ignores junk', () => {
    expect(bounds.compactAccessIndex({ a: 1, b: 2, ghost: 3 }, ['a', 'b'], ['a'])).toEqual({ b: 2 });
    expect(bounds.sanitizeAccessIndex({ a: 1, b: 'x', c: Number.NaN })).toEqual({ a: 1 });
    expect(bounds.sanitizeAccessIndex([1, 2])).toEqual({});
  });
});

describe('offline cache storage behavior', () => {
  it('caps stored messages per thread', async () => {
    await cache.saveCachedThread('acct', makeThread('big'), makeMessages(70, 'big'));
    const loaded = await cache.loadCachedThread('acct', 'big');
    expect(loaded?.messages).toHaveLength(70);
    expect(loaded?.messages.filter((m) => m.body !== '')).toHaveLength(50);
    expect(loaded?.messages[69]!.body).toBe('body-69');
  });

  it('prunes to the thread limit on save, evicting least recently used', async () => {
    const limit = cache.OFFLINE_THREAD_LIMIT;
    const now = vi.spyOn(Date, 'now');
    let clock = 1_000;
    now.mockImplementation(() => (clock += 1));
    for (let i = 0; i < limit; i += 1) {
      await cache.saveCachedThread('acct', makeThread(`t${i}`), makeMessages(1, `t${i}`));
    }
    // Reading t0 makes it most recently used, so t1 becomes the oldest.
    await cache.loadCachedThread('acct', 't0');
    await cache.saveCachedThread('acct', makeThread('extra'), makeMessages(1, 'extra'));
    now.mockRestore();

    const detailKeys = [...mockState.storage.keys()].filter((k) => k.startsWith('quantmail_offline_thread_'));
    expect(detailKeys).toHaveLength(limit);
    expect(mockState.storage.has(cache.offlineThreadKey('acct', 't1'))).toBe(false);
    expect(mockState.storage.has(cache.offlineThreadKey('acct', 't0'))).toBe(true);
    expect(mockState.storage.has(cache.offlineThreadKey('acct', 'extra'))).toBe(true);

    const index = JSON.parse(mockState.storage.get(cache.OFFLINE_THREAD_INDEX_KEY)!) as Record<string, number>;
    expect(Object.keys(index)).toHaveLength(limit);
    expect(index[cache.offlineThreadKey('acct', 't1')]).toBeUndefined();
  });

  it('clearOfflineCache removes the index (unscoped) and scoped clears only that account', async () => {
    await cache.saveCachedThread('a1', makeThread('x'), []);
    await cache.saveCachedThread('a2', makeThread('y'), []);
    await cache.clearOfflineCache('a1');
    const index = JSON.parse(mockState.storage.get(cache.OFFLINE_THREAD_INDEX_KEY)!) as Record<string, number>;
    expect(Object.keys(index)).toEqual([cache.offlineThreadKey('a2', 'y')]);

    await cache.clearOfflineCache();
    expect(mockState.storage.has(cache.OFFLINE_THREAD_INDEX_KEY)).toBe(false);
    expect([...mockState.storage.keys()]).toEqual([]);
  });

  it('never prunes or touches queued outbox items', async () => {
    const queued = await cache.enqueueOutboxItem({ accountId: 'acct', to: ['a@b.c'], subject: 's', body: 'b' });
    for (let i = 0; i < cache.OFFLINE_THREAD_LIMIT + 20; i += 1) {
      await cache.saveCachedThread('acct', makeThread(`t${i}`), makeMessages(2, `t${i}`));
    }
    const outbox = await cache.listOutbox();
    expect(outbox.map((item) => item.id)).toEqual([queued.id]);
    expect(mockState.storage.has(cache.OFFLINE_OUTBOX_KEY)).toBe(true);
    expect(cache.OFFLINE_THREAD_INDEX_KEY).not.toBe(cache.OFFLINE_OUTBOX_KEY);
  });
});
