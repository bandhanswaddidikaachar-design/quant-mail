/**
 * QuantMail Mobile - Offline cache and outbox.
 *
 * Thread lists (last 100 per account+folder), thread details, and queued sends are persisted in
 * AsyncStorage. Everything is best-effort and never throws on storage failures, so offline use
 * degrades to an empty cache instead of crashing a screen.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Message, Thread } from '../types';
import type { SendMailRequest } from './api-compose';
import { isApiError } from './api-client';
import {
  OFFLINE_MESSAGE_BODY_LIMIT,
  capThreadMessages,
  compactAccessIndex,
  pickEvictions,
  sanitizeAccessIndex,
  touchAccessIndex,
} from './offline-cache-bounds';
import type { ThreadAccessIndex } from './offline-cache-bounds';

export const OFFLINE_THREAD_LIMIT = 100;
export const OFFLINE_OUTBOX_KEY = 'quantmail_offline_outbox';
/** LRU index: thread-detail storage key -> last access time. Matches neither prefix below. */
export const OFFLINE_THREAD_INDEX_KEY = 'quantmail_offline_lru_index';

const THREADS_PREFIX = 'quantmail_offline_threads_';
const THREAD_DETAIL_PREFIX = 'quantmail_offline_thread_';

export interface CachedThread {
  thread: Thread;
  messages: Message[];
  cachedAt: number;
}

export interface OutboxItem {
  id: string;
  createdAt: number;
  updatedAt: number;
  attempts: number;
  lastError?: string;
  payload: SendMailRequest;
}

export type OutboxEnqueueInput =
  | SendMailRequest
  | {
      payload: SendMailRequest;
      id?: string;
      createdAt?: number;
      updatedAt?: number;
      attempts?: number;
      lastError?: string;
    };

export interface OutboxFlushResult {
  sent: number;
  failed: number;
  remaining: number;
}

function accountSegment(accountId: string | null | undefined): string {
  const value = (accountId ?? '').trim();
  return value.length > 0 ? value : 'default';
}

export function offlineThreadsKey(accountId: string | null | undefined, folder: string): string {
  return `${THREADS_PREFIX}${accountSegment(accountId)}_${(folder || 'INBOX').toUpperCase()}`;
}

export function offlineThreadKey(accountId: string | null | undefined, threadId: string): string {
  return `${THREAD_DETAIL_PREFIX}${accountSegment(accountId)}_${threadId}`;
}

async function readJson<T>(key: string): Promise<T | null> {
  try {
    const raw = await AsyncStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function writeJson(key: string, value: unknown): Promise<void> {
  try {
    await AsyncStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or unavailable: callers still have the in-memory screen state.
  }
}

// ---------------------------------------------------------------------------
// Thread list and detail cache
// ---------------------------------------------------------------------------

export async function loadCachedThreads(
  accountId: string | null | undefined,
  folder: string,
): Promise<Thread[]> {
  const parsed = await readJson<unknown>(offlineThreadsKey(accountId, folder));
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((item): item is Thread => Boolean(item) && typeof item === 'object' && typeof (item as Thread).threadId === 'string')
    .slice(0, OFFLINE_THREAD_LIMIT);
}

/** Saves the newest threads for an account+folder, trimmed to the last 100. */
export async function saveCachedThreads(
  accountId: string | null | undefined,
  folder: string,
  threads: Thread[],
): Promise<void> {
  const trimmed = Array.isArray(threads) ? threads.slice(0, OFFLINE_THREAD_LIMIT) : [];
  await writeJson(offlineThreadsKey(accountId, folder), trimmed);
}

// LRU index. Read-modify-write is serialized so concurrent saves do not drop each other's entries.
let indexChain: Promise<unknown> = Promise.resolve();

function withIndexLock<T>(task: () => Promise<T>): Promise<T> {
  const run = indexChain.then(task, task);
  indexChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function readAccessIndex(): Promise<ThreadAccessIndex> {
  return sanitizeAccessIndex(await readJson<unknown>(OFFLINE_THREAD_INDEX_KEY));
}

async function touchThreadAccess(key: string): Promise<void> {
  await withIndexLock(async () => {
    const index = await readAccessIndex();
    await writeJson(OFFLINE_THREAD_INDEX_KEY, touchAccessIndex(index, key, Date.now()));
  });
}

/** Records the write in the LRU index and removes least recently used thread records past the cap. */
async function recordAccessAndPrune(savedKey: string): Promise<void> {
  await withIndexLock(async () => {
    let index = touchAccessIndex(await readAccessIndex(), savedKey, Date.now());
    try {
      const existing = (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith(THREAD_DETAIL_PREFIX));
      const evicted = pickEvictions(index, existing, OFFLINE_THREAD_LIMIT, savedKey);
      if (evicted.length > 0) await AsyncStorage.multiRemove(evicted);
      index = compactAccessIndex(index, existing, evicted);
    } catch {
      // Pruning is best-effort; keep the touched index.
    }
    await writeJson(OFFLINE_THREAD_INDEX_KEY, index);
  });
}

export async function loadCachedThread(
  accountId: string | null | undefined,
  threadId: string,
): Promise<CachedThread | null> {
  const key = offlineThreadKey(accountId, threadId);
  const parsed = await readJson<unknown>(key);
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Partial<CachedThread> & Partial<Thread>;
  let result: CachedThread | null = null;
  if (record.thread && typeof record.thread === 'object' && typeof record.thread.threadId === 'string') {
    result = {
      thread: record.thread,
      messages: Array.isArray(record.messages) ? record.messages : [],
      cachedAt: typeof record.cachedAt === 'number' ? record.cachedAt : 0,
    };
  } else if (typeof record.threadId === 'string') {
    // Older shape: a bare Thread object.
    const bare = record as Thread;
    result = { thread: bare, messages: Array.isArray(bare.messages) ? bare.messages : [], cachedAt: 0 };
  }
  if (result) await touchThreadAccess(key).catch(() => undefined);
  return result;
}

/**
 * Saves one thread. Only the newest OFFLINE_MESSAGE_BODY_LIMIT messages keep their bodies; older
 * ones keep headers. After the write, the least recently used thread records beyond
 * OFFLINE_THREAD_LIMIT are removed.
 */
export async function saveCachedThread(
  accountId: string | null | undefined,
  thread: Thread,
  messages: Message[] = [],
  cachedAt: number = Date.now(),
): Promise<void> {
  if (!thread || typeof thread.threadId !== 'string') return;
  const key = offlineThreadKey(accountId, thread.threadId);
  const cappedMessages = capThreadMessages(messages, OFFLINE_MESSAGE_BODY_LIMIT).messages;
  const cappedThread = Array.isArray(thread.messages)
    ? { ...thread, messages: capThreadMessages(thread.messages, OFFLINE_MESSAGE_BODY_LIMIT).messages }
    : thread;
  await writeJson(key, { thread: cappedThread, messages: cappedMessages, cachedAt });
  await recordAccessAndPrune(key).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Outbox
// ---------------------------------------------------------------------------

let outboxChain: Promise<unknown> = Promise.resolve();
let flushPromise: Promise<OutboxFlushResult> | null = null;

function withOutboxLock<T>(task: () => Promise<T>): Promise<T> {
  const run = outboxChain.then(task, task);
  outboxChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function normalizeOutboxItem(raw: unknown): OutboxItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Partial<OutboxItem>;
  if (typeof record.id !== 'string' || !record.payload || typeof record.payload !== 'object') return null;
  const now = Date.now();
  return {
    id: record.id,
    createdAt: typeof record.createdAt === 'number' ? record.createdAt : now,
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : now,
    attempts: typeof record.attempts === 'number' ? record.attempts : 0,
    ...(typeof record.lastError === 'string' ? { lastError: record.lastError } : {}),
    payload: record.payload,
  };
}

async function readOutboxRaw(): Promise<OutboxItem[]> {
  const parsed = await readJson<unknown>(OFFLINE_OUTBOX_KEY);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((item) => normalizeOutboxItem(item))
    .filter((item): item is OutboxItem => item !== null)
    .sort((left, right) => left.createdAt - right.createdAt);
}

async function writeOutboxRaw(items: OutboxItem[]): Promise<void> {
  await writeJson(OFFLINE_OUTBOX_KEY, items);
}

function makeOutboxId(): string {
  return `outbox_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function shortError(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Send failed';
  return message.replace(/\s+/g, ' ').trim().slice(0, 200) || 'Send failed';
}

export async function enqueueOutboxItem(input: OutboxEnqueueInput): Promise<OutboxItem> {
  const wrapped =
    input && typeof input === 'object' && 'payload' in input && input.payload && typeof input.payload === 'object'
      ? (input as { payload: SendMailRequest; id?: string; createdAt?: number; updatedAt?: number; attempts?: number; lastError?: string })
      : null;
  const payload = (wrapped ? wrapped.payload : (input as SendMailRequest)) as SendMailRequest;
  const now = Date.now();
  const item: OutboxItem = {
    id: wrapped?.id && typeof wrapped.id === 'string' ? wrapped.id : makeOutboxId(),
    createdAt: typeof wrapped?.createdAt === 'number' ? wrapped.createdAt : now,
    updatedAt: typeof wrapped?.updatedAt === 'number' ? wrapped.updatedAt : now,
    attempts: typeof wrapped?.attempts === 'number' ? wrapped.attempts : 0,
    ...(typeof wrapped?.lastError === 'string' ? { lastError: wrapped.lastError } : {}),
    payload,
  };
  await withOutboxLock(async () => {
    const items = await readOutboxRaw();
    items.push(item);
    await writeOutboxRaw(items);
  });
  return item;
}

export async function listOutbox(): Promise<OutboxItem[]> {
  return withOutboxLock(() => readOutboxRaw());
}

export async function countOutbox(): Promise<number> {
  return withOutboxLock(async () => (await readOutboxRaw()).length);
}

export async function removeOutboxItem(id: string): Promise<boolean> {
  if (typeof id !== 'string' || id.length === 0) return false;
  return withOutboxLock(async () => {
    const items = await readOutboxRaw();
    const next = items.filter((item) => item.id !== id);
    if (next.length === items.length) return false;
    await writeOutboxRaw(next);
    return true;
  });
}

export async function updateOutboxItem(
  id: string,
  patch: Partial<Omit<OutboxItem, 'id'>>,
): Promise<OutboxItem | null> {
  if (typeof id !== 'string' || id.length === 0) return null;
  return withOutboxLock(async () => {
    const items = await readOutboxRaw();
    const index = items.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const current = items[index]!;
    const updated: OutboxItem = {
      ...current,
      ...patch,
      id: current.id,
      updatedAt: typeof patch.updatedAt === 'number' ? patch.updatedAt : Date.now(),
    };
    items[index] = updated;
    await writeOutboxRaw(items);
    return updated;
  });
}

/**
 * Sends queued items sequentially. Successfully sent items are removed; failures stay queued
 * with their attempt count and last error so a later flush can retry them.
 */
export function flushOutbox(sendFn: (item: OutboxItem) => Promise<unknown>): Promise<OutboxFlushResult> {
  if (flushPromise) return flushPromise;
  const run = (async (): Promise<OutboxFlushResult> => {
    const items = await listOutbox();
    let sent = 0;
    let failed = 0;
    for (const item of items) {
      try {
        await sendFn(item);
        const removed = await removeOutboxItem(item.id);
        if (removed) sent += 1;
        else failed += 1;
      } catch (error) {
        failed += 1;
        await updateOutboxItem(item.id, {
          attempts: item.attempts + 1,
          lastError: shortError(error),
        });
      }
    }
    const remaining = await countOutbox();
    return { sent, failed, remaining };
  })();
  flushPromise = run.finally(() => {
    flushPromise = null;
  });
  return flushPromise;
}

// ---------------------------------------------------------------------------
// Cleanup and network-error detection
// ---------------------------------------------------------------------------

/** Clears cached mail (and outbox) for one account, or everything when no account is given. */
export async function clearOfflineCache(accountId?: string | null): Promise<void> {
  const scoped = typeof accountId === 'string' && accountId.trim().length > 0;
  const segment = scoped ? accountSegment(accountId) : '';
  try {
    const keys = await AsyncStorage.getAllKeys();
    const doomed = keys.filter((key) => {
      if (!scoped) {
        return (
          key.startsWith(THREADS_PREFIX) ||
          key.startsWith(THREAD_DETAIL_PREFIX) ||
          key === OFFLINE_THREAD_INDEX_KEY ||
          key === OFFLINE_OUTBOX_KEY
        );
      }
      return (
        key.startsWith(`${THREADS_PREFIX}${segment}_`) ||
        key.startsWith(`${THREAD_DETAIL_PREFIX}${segment}_`)
      );
    });
    if (doomed.length > 0) {
      await AsyncStorage.multiRemove(doomed);
    }
    if (scoped) {
      // Drop this account's entries from the shared index; remove the index when nothing is left.
      await withIndexLock(async () => {
        const index = await readAccessIndex();
        const prefix = `${THREAD_DETAIL_PREFIX}${segment}_`;
        const next: ThreadAccessIndex = {};
        for (const [key, time] of Object.entries(index)) {
          if (!key.startsWith(prefix)) next[key] = time;
        }
        if (Object.keys(next).length === 0) await AsyncStorage.removeItem(OFFLINE_THREAD_INDEX_KEY);
        else await writeJson(OFFLINE_THREAD_INDEX_KEY, next);
      });
    }
  } catch {
    // Best-effort cleanup.
  }

  await withOutboxLock(async () => {
    const items = await readOutboxRaw();
    const next = scoped
      ? items.filter((item) => {
          const itemAccountId = item.payload?.accountId;
          return typeof itemAccountId !== 'string' || itemAccountId !== segment;
        })
      : [];
    if (next.length !== items.length) {
      await writeOutboxRaw(next);
    }
  });
}

/**
 * True when a failure looks like a connectivity problem (offline, timeout, DNS/fetch failure)
 * rather than an HTTP error from the server. Real server/auth errors return false.
 */
export function isOfflineError(error: unknown): boolean {
  if (isApiError(error)) return error.status === 0;
  if (!error || typeof error !== 'object') return false;
  const record = error as { name?: unknown; message?: unknown; code?: unknown };
  const name = typeof record.name === 'string' ? record.name : '';
  const message = typeof record.message === 'string' ? record.message : '';
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  if (typeof record.code === 'string' && /^(ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN)$/i.test(record.code)) {
    return true;
  }
  if (name === 'TypeError') return true;
  return /network request failed|failed to fetch|fetch failed|load failed|timed out|timeout|offline|no internet|internet connection|connection (?:lost|refused|failed)/i.test(
    message,
  );
}
