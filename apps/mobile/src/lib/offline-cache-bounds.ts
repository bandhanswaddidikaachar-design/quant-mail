/**
 * Pure bounds logic for the offline thread cache. No React Native or AsyncStorage imports, so it
 * can be unit tested directly. offline-cache.ts applies these helpers to real storage.
 */

import type { Message } from '../types';

/** Max cached thread-detail records across all accounts. */
export const OFFLINE_THREAD_DETAIL_LIMIT = 100;
/** Messages per thread that keep their full body. Older ones keep headers only. */
export const OFFLINE_MESSAGE_BODY_LIMIT = 50;

/** Storage key -> last access time (ms since epoch). */
export type ThreadAccessIndex = Record<string, number>;

function messageTime(message: Message): number {
  const parsed = Date.parse(message.sentAt ?? message.createdAt ?? '');
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Drops the heavy content of a message and keeps routing/display headers. */
export function toHeaderOnlyMessage(message: Message): Message {
  const { phishingSignals: _phishingSignals, ...rest } = message;
  return { ...rest, body: '', htmlBody: null };
}

/**
 * Keeps full bodies for the newest `bodyLimit` messages (by sentAt, later array position wins
 * ties) and reduces every older message to its headers. Order and length are preserved.
 */
export function capThreadMessages(
  messages: Message[],
  bodyLimit: number = OFFLINE_MESSAGE_BODY_LIMIT,
): { messages: Message[]; trimmedCount: number } {
  if (!Array.isArray(messages)) return { messages: [], trimmedCount: 0 };
  const limit = Math.max(0, Math.floor(bodyLimit));
  if (messages.length <= limit) return { messages, trimmedCount: 0 };
  const newest = messages
    .map((message, index) => ({ index, time: messageTime(message) }))
    .sort((left, right) => right.time - left.time || right.index - left.index)
    .slice(0, limit);
  const keep = new Set(newest.map((entry) => entry.index));
  return {
    messages: messages.map((message, index) => (keep.has(index) ? message : toHeaderOnlyMessage(message))),
    trimmedCount: messages.length - limit,
  };
}

/** Validates a parsed index: only string keys with finite numeric times survive. */
export function sanitizeAccessIndex(value: unknown): ThreadAccessIndex {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: ThreadAccessIndex = {};
  for (const [key, time] of Object.entries(value as Record<string, unknown>)) {
    if (typeof time === 'number' && Number.isFinite(time)) result[key] = time;
  }
  return result;
}

export function touchAccessIndex(index: ThreadAccessIndex, key: string, now: number): ThreadAccessIndex {
  return { ...index, [key]: now };
}

/**
 * Picks the storage keys to evict so at most `limit` remain, least recently used first.
 * `existingKeys` is what is actually in storage: entries missing from the index count as time 0
 * (legacy records, evicted first) and index entries with no stored record are ignored.
 * `protectedKey` (the record just written) is never evicted.
 */
export function pickEvictions(
  index: ThreadAccessIndex,
  existingKeys: string[],
  limit: number = OFFLINE_THREAD_DETAIL_LIMIT,
  protectedKey?: string,
): string[] {
  const max = Math.max(0, Math.floor(limit));
  const unique = [...new Set(existingKeys)];
  if (unique.length <= max) return [];
  const ranked = unique
    .map((key, order) => ({ key, order, time: index[key] ?? 0 }))
    .sort((left, right) => left.time - right.time || left.order - right.order);
  const evict: string[] = [];
  let excess = unique.length - max;
  for (const entry of ranked) {
    if (excess <= 0) break;
    if (entry.key === protectedKey) continue;
    evict.push(entry.key);
    excess -= 1;
  }
  return evict;
}

/** Index restricted to keys still in storage and not evicted. */
export function compactAccessIndex(
  index: ThreadAccessIndex,
  existingKeys: string[],
  evicted: string[],
): ThreadAccessIndex {
  const alive = new Set(existingKeys);
  for (const key of evicted) alive.delete(key);
  const result: ThreadAccessIndex = {};
  for (const [key, time] of Object.entries(index)) {
    if (alive.has(key)) result[key] = time;
  }
  return result;
}
