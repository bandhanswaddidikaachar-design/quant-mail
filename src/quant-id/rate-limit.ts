/**
 * Login throttling for the Quant ID password form. Fixed windows, per process: with one
 * process per SQLite file (the supported deployment) that is the whole server.
 *
 * Every attempt counts and is checked before scrypt runs, so a flood of guesses cannot burn
 * CPU or try more than `perAccount` passwords against one account per window.
 */
import type { IncomingMessage } from 'node:http';

const MAX_TRACKED_KEYS = 10_000;

export interface QuantIdLoginLimits {
  /** Attempts per client IP per window. */
  perIp: number;
  /** Attempts per account (or unknown identifier) per window. */
  perAccount: number;
  windowMs: number;
}

export const DEFAULT_LOGIN_LIMITS: Readonly<QuantIdLoginLimits> = {
  perIp: 50,
  perAccount: 10,
  windowMs: 15 * 60 * 1000,
};

interface Window {
  count: number;
  resetAt: number;
}

export interface FixedWindowLimiter {
  /** Count one attempt. Returns 0 when allowed, else seconds until the window resets. */
  hit(key: string): number;
}

/**
 * Prevents an unbounded key map under a flood of distinct keys (spoofed X-Forwarded-For values,
 * random account names). Expired windows are pruned first; if the cap is still reached, a NEW
 * unknown key is refused (fail closed) instead of being inserted, while keys already tracked
 * keep their own budget. `maxKeys` is a parameter so tests can use a small cap.
 */
export function createFixedWindowLimiter(
  limit: number,
  windowMs: number,
  now: () => number = Date.now,
  maxKeys: number = MAX_TRACKED_KEYS,
): FixedWindowLimiter {
  const windows = new Map<string, Window>();
  return {
    hit(key) {
      const t = now();
      let w = windows.get(key);
      if (w && w.resetAt <= t) {
        windows.delete(key);
        w = undefined;
      }
      if (!w) {
        if (windows.size >= maxKeys) {
          // Prune everything that has expired, tracking the soonest live reset for Retry-After.
          let minReset = Infinity;
          for (const [k, win] of windows) {
            if (win.resetAt <= t) windows.delete(k);
            else if (win.resetAt < minReset) minReset = win.resetAt;
          }
          if (windows.size >= maxKeys) {
            const resetAt = minReset === Infinity ? t + windowMs : minReset;
            return Math.max(1, Math.ceil((resetAt - t) / 1000));
          }
        }
        w = { count: 0, resetAt: t + windowMs };
        windows.set(key, w);
      }
      w.count += 1;
      return w.count > limit ? Math.max(1, Math.ceil((w.resetAt - t) / 1000)) : 0;
    },
  };
}

/**
 * Client IP. Behind the proxy (trustProxy) the last X-Forwarded-For hop is the address the
 * proxy saw; earlier hops are client-supplied and ignored.
 */
export function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  const peer = req.socket?.remoteAddress ?? 'unknown';
  if (!trustProxy) return peer;
  const header = req.headers['x-forwarded-for'];
  const raw = Array.isArray(header) ? header.join(',') : header;
  const last = raw?.split(',').map((part) => part.trim()).filter(Boolean).pop();
  return last ?? peer;
}

export interface LoginThrottle {
  /** Returns 0 when the attempt may proceed, else a Retry-After in seconds. */
  check(ip: string, accountKey: string): number;
}

export function createLoginThrottle(limits: QuantIdLoginLimits, now?: () => number): LoginThrottle {
  const byIp = createFixedWindowLimiter(limits.perIp, limits.windowMs, now);
  const byAccount = createFixedWindowLimiter(limits.perAccount, limits.windowMs, now);
  return {
    check(ip, accountKey) {
      // An IP already over its budget ends the attempt here: do not charge the account limiter,
      // so one noisy IP cannot grow or exhaust other accounts' bookkeeping.
      const ipWait = byIp.hit(ip);
      if (ipWait > 0) return ipWait;
      return byAccount.hit(accountKey);
    },
  };
}
