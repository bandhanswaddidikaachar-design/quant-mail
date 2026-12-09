import { describe, expect, it } from 'vitest';
import { AuthSecurityStore, type PasskeyRecord } from '../src/auth-security-store.js';

const passkey = (over: Partial<PasskeyRecord> = {}): PasskeyRecord => ({
  id: 'cred-1',
  ownerId: 'owner-a',
  name: 'MacBook',
  publicKey: 'pk',
  alg: -7,
  signCount: 0,
  transports: ['internal', 'hybrid'],
  backedUp: true,
  deviceType: 'multiDevice',
  createdAt: 100,
  lastUsedAt: null,
  ...over,
});

describe('AuthSecurityStore', () => {
  it('records, lists and revokes sessions scoped to the owner', () => {
    const s = new AuthSecurityStore(':memory:');
    s.recordSession({ id: 's1', ownerId: 'a', createdAt: 100, expiresAt: 10_000, userAgent: 'UA', clientLabel: 'QuantMail web' });
    s.recordSession({ id: 's2', ownerId: 'a', createdAt: 200, expiresAt: 10_000, userAgent: null, clientLabel: null });
    s.recordSession({ id: 's3', ownerId: 'b', createdAt: 200, expiresAt: 10_000, userAgent: null, clientLabel: null });
    // INSERT OR IGNORE keeps the first row
    s.recordSession({ id: 's1', ownerId: 'b', createdAt: 999, expiresAt: 1, userAgent: 'x', clientLabel: 'x' });
    expect(s.getSession('s1')?.ownerId).toBe('a');

    s.touchSession('s1', 130); // under 60s: ignored
    expect(s.getSession('s1')?.lastSeenAt).toBe(100);
    s.touchSession('s1', 300);
    expect(s.listActiveSessions('a', 400).map((r) => r.id)).toEqual(['s1', 's2']);

    expect(s.revokeSession('b', 's1', 500)).toBe(false);
    expect(s.revokeSession('a', 's1', 500)).toBe(true);
    expect(s.revokeSession('a', 's1', 501)).toBe(false);
    expect(s.listActiveSessions('a', 600).map((r) => r.id)).toEqual(['s2']);
    s.close();
  });

  it('revokes other / all sessions and never lowers sessions_valid_after', () => {
    const s = new AuthSecurityStore();
    for (const id of ['x', 'y', 'z']) s.recordSession({ id, ownerId: 'a', createdAt: 100, expiresAt: 10_000, userAgent: null, clientLabel: null });
    expect(s.revokeOtherSessions('a', 'x', 200)).toBe(2);
    expect(s.listActiveSessions('a', 300).map((r) => r.id)).toEqual(['x']);
    expect(s.revokeAllSessions('a', 300)).toBe(1);

    expect(s.getSessionsValidAfter('a')).toBe(0);
    s.setSessionsValidAfter('a', 500);
    s.setSessionsValidAfter('a', 400);
    expect(s.getSessionsValidAfter('a')).toBe(500);
    s.recordSession({ id: 'old', ownerId: 'a', createdAt: 450, expiresAt: 10_000, userAgent: null, clientLabel: null });
    s.recordSession({ id: 'new', ownerId: 'a', createdAt: 600, expiresAt: 10_000, userAgent: null, clientLabel: null });
    expect(s.listActiveSessions('a', 700).map((r) => r.id)).toEqual(['new']);
    s.close();
  });

  it('counts hits in a fixed window', () => {
    const s = new AuthSecurityStore();
    expect(s.hitCounter('k', 60, 0)).toBe(1);
    expect(s.hitCounter('k', 60, 10)).toBe(2);
    expect(s.peekCounter('k', 20)).toEqual({ count: 2, resetAt: 60 });
    expect(s.hitCounter('k', 60, 60)).toBe(1);
    s.clearCounter('k');
    expect(s.peekCounter('k', 61).count).toBe(0);
    s.close();
  });

  it('stores reset requests separately with their own attempts', () => {
    const s = new AuthSecurityStore();
    s.putResetRequest({ id: 'r1', ownerId: 'a', codeHash: 'hash1', expiresAt: 900 });
    s.putResetRequest({ id: 'r2', ownerId: 'a', codeHash: 'hash2', expiresAt: 1000 });
    expect(s.incrementResetAttempts('r1')).toBe(1);
    expect(s.getResetRequest('r2')).toEqual({ id: 'r2', ownerId: 'a', codeHash: 'hash2', expiresAt: 1000, attempts: 0 });
    s.deleteResetRequest('r1');
    expect(s.getResetRequest('r1')).toBeUndefined();
    s.putResetRequest({ id: 'r3', ownerId: 'b', codeHash: 'hash3', expiresAt: 1000 });
    s.deleteResetRequestsForOwner('a');
    expect(s.getResetRequest('r2')).toBeUndefined();
    expect(s.getResetRequest('r3')?.ownerId).toBe('b');
    s.close();
  });

  it('creates a stable WebAuthn user handle per owner', () => {
    const s = new AuthSecurityStore();
    let n = 0;
    const make = () => `h${++n}`;
    expect(s.getOrCreateUserHandle('a', make)).toBe('h1');
    expect(s.getOrCreateUserHandle('a', make)).toBe('h1');
    expect(s.getOrCreateUserHandle('b', make)).toBe('h2');
    expect(s.findOwnerByUserHandle('h2')).toBe('b');
    expect(s.findOwnerByUserHandle('nope')).toBeUndefined();
    s.close();
  });

  it('manages passkeys with owner scoping', () => {
    const s = new AuthSecurityStore();
    s.addPasskey(passkey());
    s.addPasskey(passkey({ id: 'cred-2', createdAt: 200, transports: [], backedUp: false, deviceType: 'singleDevice' }));
    expect(() => s.addPasskey(passkey({ ownerId: 'owner-b' }))).toThrowError(expect.objectContaining({ code: 'PASSKEY_EXISTS' }));

    expect(s.listPasskeys('owner-a').map((p) => p.id)).toEqual(['cred-1', 'cred-2']);
    expect(s.getPasskey('cred-1')).toEqual(passkey());
    expect(s.countPasskeys('owner-a')).toBe(2);

    expect(s.renamePasskey('owner-b', 'cred-1', 'Stolen')).toBeUndefined();
    expect(s.renamePasskey('owner-a', 'cred-1', 'Work laptop')?.name).toBe('Work laptop');

    s.recordPasskeyUse('cred-1', 7, false, 300);
    expect(s.getPasskey('cred-1')).toMatchObject({ signCount: 7, backedUp: false, lastUsedAt: 300 });

    expect(s.deletePasskey('owner-b', 'cred-2')).toBe(false);
    expect(s.deletePasskey('owner-a', 'cred-2')).toBe(true);
    expect(s.countPasskeys('owner-a')).toBe(1);
    s.close();
  });

  it('hands out challenges once and refuses expired ones', () => {
    const s = new AuthSecurityStore();
    const base = { kind: 'login' as const, challenge: 'c', ownerId: null, origin: 'https://quantmail.in', rpId: 'quantmail.in' };
    s.putChallenge({ id: 'c1', expiresAt: 100, ...base });
    s.putChallenge({ id: 'c2', expiresAt: 100, ...base });
    expect(s.takeChallenge('c1', 50)).toMatchObject({ id: 'c1', ownerId: null, rpId: 'quantmail.in' });
    expect(s.takeChallenge('c1', 50)).toBeUndefined();
    expect(s.takeChallenge('c2', 100)).toBeUndefined();
    expect(s.takeChallenge('c2', 50)).toBeUndefined(); // consumed even when expired
    s.close();
  });

  it('prunes expired rows', () => {
    const s = new AuthSecurityStore();
    s.putChallenge({ id: 'c', kind: 'register', challenge: 'x', ownerId: 'a', origin: 'o', rpId: 'r', expiresAt: 10 });
    s.putResetRequest({ id: 'r', ownerId: 'a', codeHash: 'h', expiresAt: 10 });
    s.hitCounter('k', 10, 0);
    s.pruneExpired(20);
    expect(s.takeChallenge('c', 0)).toBeUndefined();
    expect(s.getResetRequest('r')).toBeUndefined();
    expect(s.peekCounter('k', 0).count).toBe(0);
    s.close();
  });
});
