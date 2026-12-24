import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuthSecurityStore } from '../src/auth-security-store.js';
import { createAuthSecurity, type AuthSecurity } from '../src/auth-security.js';

const SECRET = 'test-secret-that-is-stable-across-restarts';
const IDENTIFIER = 'Dana.Private@quantmail.in';
const PASSWORD = 'hunter2-correct-horse';
const IP = '203.0.113.77';

let dir: string;
let dbPath: string;
let clock = 1_000_000;
const opened: AuthSecurityStore[] = [];

interface Sent {
  status: number;
  payload: { error?: { code?: string; retryAfterSeconds?: number } };
}

function open(secret = SECRET): { guard: AuthSecurity; store: AuthSecurityStore; sent: Sent[] } {
  const store = new AuthSecurityStore(dbPath);
  opened.push(store);
  const sent: Sent[] = [];
  const guard = createAuthSecurity({
    store,
    secret,
    getUserById: () => null,
    getUserByEmail: () => null,
    getUserByHandle: () => null,
    setPassword: () => undefined,
    issueLogin: () => ({ token: 't', body: {} }),
    sendMail: async () => undefined,
    mailFrom: 'x@quantmail.in',
    clientKey: (req) => (req as unknown as { ip: string }).ip,
    readBody: async () => ({}),
    sendJson: (_res, status, payload) => {
      sent.push({ status, payload: payload as Sent['payload'] });
    },
    sendNoContent: () => undefined,
    webauthn: { origins: ['http://localhost'], allowLocalhost: true },
    now: () => clock,
  });
  return { guard, store, sent };
}

const reqFrom = (ip: string): IncomingMessage => ({ ip }) as unknown as IncomingMessage;
const res = {} as ServerResponse;

function rows(): { key: string; count: number; reset_at: number }[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT key, count, reset_at FROM as_counters').all() as never;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'login-guard-'));
  dbPath = join(dir, 'auth-security.sqlite');
  clock = 1_000_000;
});

afterEach(() => {
  while (opened.length) opened.pop()!.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('login brute-force counters persist in the auth-security SQLite file', () => {
  it('keeps failure counts and the lockout across a store reopen', () => {
    const first = open();
    for (let i = 0; i < 9; i += 1) first.guard.recordLoginFailure(IDENTIFIER, reqFrom(IP));
    expect(first.guard.guardLogin(IDENTIFIER, reqFrom(IP), res)).toBe(true);
    first.store.close();

    // Simulated restart: new store and new guard on the same file.
    const second = open();
    expect(second.guard.guardLogin(IDENTIFIER, reqFrom(IP), res)).toBe(true); // 9 of 10: still allowed
    second.guard.recordLoginFailure(IDENTIFIER, reqFrom(IP)); // 10th failure
    expect(second.guard.guardLogin(IDENTIFIER, reqFrom(IP), res)).toBe(false);
    expect(second.sent.at(-1)?.status).toBe(429);
    expect(second.sent.at(-1)?.payload.error?.code).toBe('TOO_MANY_ATTEMPTS');
    second.store.close();

    const third = open();
    expect(third.guard.guardLogin(IDENTIFIER, reqFrom('198.51.100.9'), res)).toBe(false); // lock is per account
    expect(third.guard.guardLogin('someone-else', reqFrom('198.51.100.9'), res)).toBe(true);
  });

  it('matches the same account however it is typed', () => {
    const a = open();
    for (let i = 0; i < 10; i += 1) a.guard.recordLoginFailure('dana.private', reqFrom(IP));
    a.store.close();
    const b = open();
    expect(b.guard.guardLogin('@Dana.Private', reqFrom('192.0.2.1'), res)).toBe(false);
  });

  it('locks a client IP after 50 failures across identifiers, and survives reopen', () => {
    const a = open();
    for (let i = 0; i < 50; i += 1) a.guard.recordLoginFailure(`user-${i}`, reqFrom(IP));
    a.store.close();
    const b = open();
    expect(b.guard.guardLogin('fresh-user', reqFrom(IP), res)).toBe(false);
    expect(b.guard.guardLogin('fresh-user', reqFrom('192.0.2.50'), res)).toBe(true);
  });

  it('unlocks when the 15 minute window ends, and reports the remaining time', () => {
    const a = open();
    for (let i = 0; i < 10; i += 1) a.guard.recordLoginFailure(IDENTIFIER, reqFrom(IP));
    a.store.close();

    const b = open();
    clock += 14 * 60 + 59;
    expect(b.guard.guardLogin(IDENTIFIER, reqFrom(IP), res)).toBe(false);
    expect(b.sent.at(-1)?.payload.error?.retryAfterSeconds).toBe(1);
    clock += 1;
    expect(b.guard.guardLogin(IDENTIFIER, reqFrom(IP), res)).toBe(true);
    b.guard.recordLoginFailure(IDENTIFIER, reqFrom(IP)); // new window starts at 1
    expect(b.store.peekCounter(rows().find((r) => r.key.startsWith('login:i:'))!.key, clock).count).toBe(1);
  });

  it('counts only failures: success clears the account counter, guard checks add nothing', () => {
    const a = open();
    for (let i = 0; i < 5; i += 1) a.guard.guardLogin(IDENTIFIER, reqFrom(IP), res);
    expect(rows()).toEqual([]);
    for (let i = 0; i < 9; i += 1) a.guard.recordLoginFailure(IDENTIFIER, reqFrom(IP));
    a.guard.recordLoginSuccess(IDENTIFIER);
    a.store.close();
    const b = open();
    b.guard.recordLoginFailure(IDENTIFIER, reqFrom(IP));
    expect(b.guard.guardLogin(IDENTIFIER, reqFrom(IP), res)).toBe(true);
    expect(rows().filter((r) => r.key.startsWith('login:i:'))[0]?.count).toBe(1);
  });

  it('prunes expired rows and keeps live ones', () => {
    const a = open();
    a.guard.recordLoginFailure('old-user', reqFrom('192.0.2.1'));
    clock += 16 * 60;
    a.guard.recordLoginFailure('new-user', reqFrom('192.0.2.2'));
    expect(rows()).toHaveLength(4);
    a.store.pruneExpired(clock);
    const left = rows();
    expect(left).toHaveLength(2);
    expect(left.every((r) => r.reset_at > clock)).toBe(true);
  });

  it('stores no identifier, IP, password or token in the rows', () => {
    const a = open();
    for (let i = 0; i < 3; i += 1) a.guard.recordLoginFailure(IDENTIFIER, reqFrom(IP));
    a.store.close();
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const dump = JSON.stringify(db.prepare('SELECT * FROM as_counters').all()).toLowerCase();
    const cols = (db.prepare('PRAGMA table_info(as_counters)').all() as { name: string }[]).map((c) => c.name);
    db.close();
    expect(cols).toEqual(['key', 'count', 'reset_at']);
    for (const secret of [IDENTIFIER, 'dana', 'private', IP, '203.0.113', PASSWORD, SECRET]) {
      expect(dump).not.toContain(secret.toLowerCase());
    }
    for (const r of rows()) expect(r.key).toMatch(/^login:[ic]:[A-Za-z0-9_-]{32}$/);
  });

  it('uses synchronous=FULL on the file connection', () => {
    // synchronous is per connection, so read it from the store's own handle.
    const probe = new AuthSecurityStore(dbPath);
    opened.push(probe);
    const inner = (probe as unknown as { db: DatabaseSync }).db;
    expect((inner.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous).toBe(2);
  });

  it('keys the client IP with the secret: not a plain SHA-256 of the IP, and different per secret', () => {
    const plain = createHash('sha256').update(IP).digest('base64url').slice(0, 32);
    const a = open('secret-one');
    a.guard.recordLoginFailure(IDENTIFIER, reqFrom(IP));
    const keysOne = rows().map((r) => r.key);
    a.store.close();
    expect(keysOne).not.toContain(`login:c:${plain}`);
    // Brute-forcing every IPv4 address with plain SHA-256 must not reproduce the stored key.
    for (let i = 0; i < 256; i += 1) {
      const guess = createHash('sha256').update(`203.0.113.${i}`).digest('base64url').slice(0, 32);
      expect(keysOne).not.toContain(`login:c:${guess}`);
    }
    const b = open('secret-two');
    b.guard.recordLoginFailure(IDENTIFIER, reqFrom(IP));
    const clientKeys = rows().filter((r) => r.key.startsWith('login:c:'));
    expect(clientKeys).toHaveLength(2); // one row per secret, so the keys differ
  });

  it('documents the limit: a different HMAC secret does not see old counters', () => {
    const a = open('secret-one');
    for (let i = 0; i < 10; i += 1) a.guard.recordLoginFailure(IDENTIFIER, reqFrom(IP));
    for (let i = 0; i < 50; i += 1) a.guard.recordLoginFailure(`user-${i}`, reqFrom('192.0.2.7'));
    a.store.close();
    const b = open('secret-two');
    expect(b.guard.guardLogin(IDENTIFIER, reqFrom('192.0.2.200'), res)).toBe(true);
    expect(b.guard.guardLogin('fresh-user', reqFrom('192.0.2.7'), res)).toBe(true);
    // The same secret still sees both locks.
    b.store.close();
    const c = open('secret-one');
    expect(c.guard.guardLogin(IDENTIFIER, reqFrom('192.0.2.200'), res)).toBe(false);
    expect(c.guard.guardLogin('fresh-user', reqFrom('192.0.2.7'), res)).toBe(false);
  });
});
