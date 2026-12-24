/**
 * Per-owner outbound send quota (hourly and daily fixed windows).
 *
 * `consume` reserves units all-or-nothing and, when over quota, reports how many seconds until
 * the blocking window resets (for a Retry-After header). A reservation can be partly or fully
 * refunded, so a send that failed, or a batch that stopped early, does not use up the quota.
 * State is per process and is lost on restart, like the other in-memory limiters in server.ts.
 */

export const DEFAULT_SEND_LIMIT_PER_HOUR = 60;
export const DEFAULT_SEND_LIMIT_PER_DAY = 300;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_TRACKED_OWNERS = 10_000;

export interface SendRateLimiterOptions {
  perHour?: number;
  perDay?: number;
  now?: () => number;
}

export type SendQuotaResult =
  | {
      ok: true;
      /** Gives back up to `units` (default: all still held) if the window has not rolled over. */
      refund: (units?: number) => void;
    }
  | { ok: false; retryAfterSeconds: number; window: 'hour' | 'day'; max: number };

/** Thrown when an owner is over the send quota. `statusCode` 429 maps to a Retry-After response. */
export class SendRateLimitError extends Error {
  readonly code = 'RATE_LIMITED';
  readonly statusCode = 429;
  constructor(
    readonly retryAfterSeconds: number,
    readonly window: 'hour' | 'day',
    readonly max: number,
  ) {
    super(`Send limit reached (${max} per ${window}). Try again in ${retryAfterSeconds} seconds.`);
    this.name = 'SendRateLimitError';
  }
}

export interface SendRateLimiter {
  readonly perHour: number;
  readonly perDay: number;
  consume(ownerId: string, units?: number): SendQuotaResult;
}

/** A positive integer from an env string or number, otherwise the fallback. */
export function parseSendLimit(raw: string | number | undefined, fallback: number): number {
  if (raw === undefined || raw === null) return fallback;
  const value = typeof raw === 'number' ? raw : Number(String(raw).trim());
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

interface OwnerWindows {
  hourStart: number;
  hourCount: number;
  dayStart: number;
  dayCount: number;
}

export function createSendRateLimiter(options: SendRateLimiterOptions = {}): SendRateLimiter {
  const perHour = parseSendLimit(options.perHour, DEFAULT_SEND_LIMIT_PER_HOUR);
  const perDay = parseSendLimit(options.perDay, DEFAULT_SEND_LIMIT_PER_DAY);
  const now = options.now ?? Date.now;
  const owners = new Map<string, OwnerWindows>();

  return {
    perHour,
    perDay,
    consume(ownerId, units = 1) {
      const count = Number.isInteger(units) && units > 0 ? units : 0;
      if (count === 0) return { ok: true, refund: () => {} };
      const key = ownerId.trim().toLowerCase();
      const t = now();

      if (owners.size > MAX_TRACKED_OWNERS) {
        for (const [k, w] of owners) {
          if (t - w.dayStart >= DAY_MS) owners.delete(k);
        }
      }

      let w = owners.get(key);
      if (!w) {
        w = { hourStart: t, hourCount: 0, dayStart: t, dayCount: 0 };
        owners.set(key, w);
      }
      if (t - w.hourStart >= HOUR_MS) {
        w.hourStart = t;
        w.hourCount = 0;
      }
      if (t - w.dayStart >= DAY_MS) {
        w.dayStart = t;
        w.dayCount = 0;
      }

      const hourWait = w.hourCount + count > perHour ? w.hourStart + HOUR_MS - t : 0;
      const dayWait = w.dayCount + count > perDay ? w.dayStart + DAY_MS - t : 0;
      if (hourWait > 0 || dayWait > 0) {
        // Report the window that has to roll over last, since the caller must wait for both.
        const byDay = dayWait > hourWait;
        return {
          ok: false,
          retryAfterSeconds: Math.max(1, Math.ceil(Math.max(hourWait, dayWait) / 1000)),
          window: byDay ? 'day' : 'hour',
          max: byDay ? perDay : perHour,
        };
      }

      w.hourCount += count;
      w.dayCount += count;
      const hourStart = w.hourStart;
      const dayStart = w.dayStart;
      let remaining = count;
      return {
        ok: true,
        refund: (give = remaining) => {
          const back = Math.min(Math.max(0, Math.floor(give)), remaining);
          if (back === 0) return;
          remaining -= back;
          const current = owners.get(key);
          if (!current) return;
          if (current.hourStart === hourStart) current.hourCount = Math.max(0, current.hourCount - back);
          if (current.dayStart === dayStart) current.dayCount = Math.max(0, current.dayCount - back);
        },
      };
    },
  };
}
