import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';

import {
  base32Decode,
  base32Encode,
  generateTotp,
  generateTotpQrSvg,
  RECOVERY_CODE_COUNT,
  TotpStore,
} from '../src/quant-id/totp.js';

const KEY_SECRET = 'test-only-totp-key-secret-not-real-000001';
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890', 'ascii'));

const tempDirs: string[] = [];
const stores: TotpStore[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'quantid-totp-'));
  tempDirs.push(dir);
  return dir;
}

function makeStore(options: ConstructorParameters<typeof TotpStore>[0] = {}): TotpStore {
  const store = new TotpStore(options);
  stores.push(store);
  return store;
}

function readAllDbBytes(dbPath: string): Buffer {
  const parts: Buffer[] = [];
  for (const suffix of ['', '-wal', '-shm']) {
    const path = `${dbPath}${suffix}`;
    if (existsSync(path)) parts.push(readFileSync(path));
  }
  return Buffer.concat(parts);
}

afterEach(() => {
  while (stores.length > 0) {
    const store = stores.pop();
    try {
      store?.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('base32 and TOTP primitives', () => {
  it('encodes and decodes RFC 4648 base32 without padding', () => {
    expect(base32Encode(Buffer.from('foobar', 'ascii'))).toBe('MZXW6YTBOI');
    expect(base32Encode(Buffer.from('f', 'ascii'))).toBe('MY');
    expect(base32Decode('MZXW6YTBOI').toString('ascii')).toBe('foobar');
    expect(base32Decode('mzxw 6ytb oi======').toString('ascii')).toBe('foobar');
    const bytes = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    expect(base32Decode(base32Encode(bytes)).equals(bytes)).toBe(true);
    expect(() => base32Decode('NOT!BASE32')).toThrow(/Invalid base32/);
  });

  it('matches RFC 6238 SHA-1 test vectors', () => {
    expect(RFC_SECRET).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(generateTotp(RFC_SECRET, { nowMs: 59_000 })).toBe('287082');
    expect(generateTotp(RFC_SECRET, { nowMs: 59_000, digits: 8 })).toBe('94287082');
    expect(generateTotp(RFC_SECRET, { nowMs: 1_111_111_109_000, digits: 8 })).toBe('07081804');
    expect(generateTotp(RFC_SECRET, { nowMs: 1_111_111_111_000, digits: 8 })).toBe('14050471');
    expect(generateTotp(RFC_SECRET, { nowMs: 1_234_567_890_000, digits: 8 })).toBe('89005924');
    expect(generateTotp(RFC_SECRET, { nowMs: 2_000_000_000_000, digits: 8 })).toBe('69279037');
    expect(generateTotp(RFC_SECRET, { nowMs: 20_000_000_000_000, digits: 8 })).toBe('65353130');
  });

  it('supports an explicit time-step counter override', () => {
    expect(generateTotp(RFC_SECRET, { timeStep: 1 })).toBe('287082');
    expect(generateTotp(RFC_SECRET, { timeStep: 1, digits: 8 })).toBe('94287082');
    expect(() => generateTotp(RFC_SECRET, { digits: 4 })).toThrow(/digits/);
  });
});

describe('TOTP QR SVG', () => {
  it('produces a real inline QR SVG with quiet zone, finder path and no scripts', () => {
    const uri =
      'otpauth://totp/QuantID:alice%40example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=QuantID&algorithm=SHA1&digits=6&period=30';
    const svg = generateTotpQrSvg(uri);
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('role="img"');
    expect(svg).toContain('aria-label="QR code for QuantID authenticator enrollment"');
    expect(svg).not.toContain('<script');
    expect(svg).not.toContain('href=');
    expect(svg).not.toContain('<image');
    expect(svg).not.toContain('<foreignObject');
    const viewBox = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
    expect(viewBox).toBeTruthy();
    const width = Number(viewBox?.[1]);
    const height = Number(viewBox?.[2]);
    expect(width).toBe(height);
    expect(width).toBeGreaterThanOrEqual(45);
    expect(width).toBeLessThanOrEqual(185);
    // White background rect plus at least one black module path.
    expect(svg).toContain(`<rect width="${width}" height="${height}" fill="#FFFFFF"/>`);
    const pathMatch = /<path d="([^"]+)" fill="#000000"\/>/.exec(svg);
    expect(pathMatch?.[1]?.length).toBeGreaterThan(100);
    // Deterministic for the same URI, different for a different one.
    expect(generateTotpQrSvg(uri)).toBe(svg);
    expect(generateTotpQrSvg(uri.replace('alice', 'bob'))).not.toBe(svg);
    // Larger payloads pick larger versions automatically.
    const longSvg = generateTotpQrSvg(`${uri}&extra=${'x'.repeat(120)}`);
    const longViewBox = /viewBox="0 0 (\d+) (\d+)"/.exec(longSvg);
    expect(Number(longViewBox?.[1])).toBeGreaterThan(width);
    // Empty input is rejected.
    expect(() => generateTotpQrSvg('')).toThrow();
    // Quiet zone: every dark path coordinate starts at least at module 4.
    for (const match of pathMatch?.[1]?.matchAll(/M(\d+) (\d+)h/g) ?? []) {
      expect(Number(match[1])).toBeGreaterThanOrEqual(4);
      expect(Number(match[2])).toBeGreaterThanOrEqual(4);
    }
  });
});

describe('TotpStore', () => {
  it('begins and confirms enrollment, advances the replay step and returns 10 recovery codes', () => {
    let step = 100;
    const now = () => step * 30_000 + 5_000;
    const dir = makeTempDir();
    const store = makeStore({ dbPath: join(dir, 'totp.sqlite'), keySecret: KEY_SECRET, now });

    expect(store.isEnabled('usr_1')).toBe(false);
    expect(store.verifyCode('usr_1', '000000')).toBe(false);

    const enrollment = store.beginEnrollment('usr_1', 'alice+tag@example.com');
    expect(enrollment.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(enrollment.otpauthUri).toBe(
      `otpauth://totp/QuantID:alice%2Btag%40example.com?secret=${enrollment.secret}&issuer=QuantID&algorithm=SHA1&digits=6&period=30`,
    );
    expect(enrollment.qrSvg).toContain('aria-label="QR code for QuantID authenticator enrollment"');
    expect(store.isEnabled('usr_1')).toBe(false);
    // Pending secret is not active yet.
    expect(store.verifyCode('usr_1', generateTotp(enrollment.secret, { timeStep: step }))).toBe(false);

    // A wrong code does not confirm or enable.
    const wrong = generateTotp(enrollment.secret, { timeStep: step }) === '000000' ? '111111' : '000000';
    const failed = store.confirmEnrollment('usr_1', wrong);
    expect(failed.ok).toBe(false);
    expect(store.isEnabled('usr_1')).toBe(false);

    const code = generateTotp(enrollment.secret, { timeStep: step });
    const confirmed = store.confirmEnrollment('usr_1', code);
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) throw new Error('unreachable');
    expect(confirmed.recoveryCodes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(RECOVERY_CODE_COUNT).toBe(10);
    expect(new Set(confirmed.recoveryCodes).size).toBe(10);
    for (const recovery of confirmed.recoveryCodes) {
      expect(recovery).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    }
    expect(store.isEnabled('usr_1')).toBe(true);
    expect(store.remainingRecoveryCodes('usr_1')).toBe(10);
    // The confirmation code advanced last_used_step: same-step replay is rejected.
    expect(store.verifyCode('usr_1', code)).toBe(false);
  });

  it('rejects same-step replay and does not advance last_used_step on failed attempts', () => {
    let step = 200;
    const store = makeStore({ dbPath: ':memory:', keySecret: null, now: () => step * 30_000 });
    const { secret } = store.beginEnrollment('usr_replay', 'replay@example.com');
    const confirmCode = generateTotp(secret, { timeStep: step });
    expect(store.confirmEnrollment('usr_replay', confirmCode).ok).toBe(true);
    expect(store.verifyCode('usr_replay', confirmCode)).toBe(false);

    step = 201;
    const code201 = generateTotp(secret, { timeStep: 201 });
    // Failed attempt at step 202 must not advance the replay counter.
    const wrong = code201 === '000000' ? '111111' : '000000';
    expect(store.verifyCode('usr_replay', wrong)).toBe(false);
    expect(store.verifyCode('usr_replay', code201)).toBe(true);
    // Second use of the same code in the same step is a replay.
    expect(store.verifyCode('usr_replay', code201)).toBe(false);
    // Reusing a code from an earlier step is rejected too.
    expect(store.verifyCode('usr_replay', confirmCode)).toBe(false);
    step = 202;
    expect(store.verifyCode('usr_replay', code201)).toBe(false);
    const code202 = generateTotp(secret, { timeStep: 202 });
    expect(store.verifyCode('usr_replay', code202)).toBe(true);
  });

  it('accepts a code one step ahead and one step behind the current clock', () => {
    let step = 300;
    const store = makeStore({ dbPath: ':memory:', keySecret: null, now: () => step * 30_000 });
    const { secret } = store.beginEnrollment('usr_skew', 'skew@example.com');
    // Confirm with the current code.
    expect(store.confirmEnrollment('usr_skew', generateTotp(secret, { timeStep: 300 })).ok).toBe(true);

    // Clock at step 301, code generated for step 302 (+1 skew) is accepted.
    step = 301;
    const code302 = generateTotp(secret, { timeStep: 302 });
    expect(store.verifyCode('usr_skew', code302)).toBe(true);
    // Once step 302 was consumed, the in-window step 301 code is older and rejected.
    expect(store.verifyCode('usr_skew', generateTotp(secret, { timeStep: 301 }))).toBe(false);

    // Backward skew: a fresh account confirms using step 299 while the clock is at 300.
    step = 300;
    const second = store.beginEnrollment('usr_skew2', 'skew2@example.com');
    expect(store.confirmEnrollment('usr_skew2', generateTotp(second.secret, { timeStep: 299 })).ok).toBe(true);
    // Step 300 is newer than the used step 299, so the code succeeds.
    expect(store.verifyCode('usr_skew2', generateTotp(second.secret, { timeStep: 300 }))).toBe(true);
    // Step 299 is now an old replay.
    expect(store.verifyCode('usr_skew2', generateTotp(second.secret, { timeStep: 299 }))).toBe(false);
  });

  it('accepts a code formatted with spaces or dashes', () => {
    const store = makeStore({ dbPath: ':memory:', keySecret: null, now: () => 500 * 30_000 });
    const { secret } = store.beginEnrollment('usr_fmt', 'fmt@example.com');
    const code = generateTotp(secret, { timeStep: 500 });
    const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
    expect(store.confirmEnrollment('usr_fmt', spaced).ok).toBe(true);
  });

  it('consumes recovery codes once, normalizes input, and supports regeneration', () => {
    let step = 400;
    const store = makeStore({ dbPath: ':memory:', keySecret: null, now: () => step * 30_000 });
    const { secret } = store.beginEnrollment('usr_rec', 'rec@example.com');
    const confirmed = store.confirmEnrollment('usr_rec', generateTotp(secret, { timeStep: step }));
    if (!confirmed.ok) throw new Error('confirm failed');
    const codes = confirmed.recoveryCodes;

    // Normalized input: lowercase, space instead of dash.
    const normalized = `${codes[0]?.slice(0, 4).toLowerCase()} ${codes[0]?.slice(5).toLowerCase()}`;
    expect(store.verifyRecoveryCode('usr_rec', normalized)).toBe(true);
    expect(store.verifyRecoveryCode('usr_rec', codes[0] ?? '')).toBe(false);
    expect(store.remainingRecoveryCodes('usr_rec')).toBe(9);
    expect(store.verifyRecoveryCode('usr_rec', 'AAAAAAAA')).toBe(false);
    expect(store.remainingRecoveryCodes('usr_rec')).toBe(9);
    expect(store.verifyRecoveryCode('usr_rec', codes[1] ?? '')).toBe(true);
    expect(store.remainingRecoveryCodes('usr_rec')).toBe(8);

    step = 401;
    const regenerated = store.regenerateRecoveryCodes('usr_rec');
    expect(regenerated).toHaveLength(10);
    expect(store.remainingRecoveryCodes('usr_rec')).toBe(10);
    // Old codes no longer work.
    expect(store.verifyRecoveryCode('usr_rec', codes[2] ?? '')).toBe(false);
    expect(store.verifyRecoveryCode('usr_rec', regenerated[0] ?? '')).toBe(true);
    expect(store.remainingRecoveryCodes('usr_rec')).toBe(9);

    // Unknown accounts are clearly handled.
    expect(store.regenerateRecoveryCodes('usr_missing')).toEqual([]);
    expect(store.remainingRecoveryCodes('usr_missing')).toBe(0);
    expect(store.verifyRecoveryCode('usr_missing', regenerated[1] ?? '')).toBe(false);
  });

  it('disables TOTP, removes recovery codes and reports whether an enabled record existed', () => {
    let step = 500;
    const store = makeStore({ dbPath: ':memory:', keySecret: null, now: () => step * 30_000 });
    const { secret } = store.beginEnrollment('usr_dis', 'dis@example.com');
    const confirmed = store.confirmEnrollment('usr_dis', generateTotp(secret, { timeStep: step }));
    if (!confirmed.ok) throw new Error('confirm failed');

    expect(store.disable('usr_dis')).toBe(true);
    expect(store.isEnabled('usr_dis')).toBe(false);
    expect(store.remainingRecoveryCodes('usr_dis')).toBe(0);
    expect(store.verifyRecoveryCode('usr_dis', confirmed.recoveryCodes[0] ?? '')).toBe(false);
    step = 501;
    expect(store.verifyCode('usr_dis', generateTotp(secret, { timeStep: step }))).toBe(false);
    expect(store.disable('usr_dis')).toBe(false);
    expect(store.regenerateRecoveryCodes('usr_dis')).toEqual([]);
    expect(store.confirmEnrollment('usr_dis', '123456').ok).toBe(false);
  });

  it('replaces a pending enrollment and ignores a stale pending secret', () => {
    const step = 600;
    const store = makeStore({ dbPath: ':memory:', keySecret: null, now: () => step * 30_000 });
    const first = store.beginEnrollment('usr_pending', 'pending@example.com');
    const second = store.beginEnrollment('usr_pending', 'pending@example.com');
    expect(second.secret).not.toBe(first.secret);
    expect(store.confirmEnrollment('usr_pending', generateTotp(first.secret, { timeStep: step })).ok).toBe(false);
    expect(store.isEnabled('usr_pending')).toBe(false);
    expect(store.confirmEnrollment('usr_pending', generateTotp(second.secret, { timeStep: step })).ok).toBe(true);
    expect(store.isEnabled('usr_pending')).toBe(true);
  });

  it('encrypts TOTP secrets at rest and stores only salted recovery code hashes', () => {
    let step = 700;
    const dir = makeTempDir();
    const dbPath = join(dir, 'encrypted.sqlite');
    const store = makeStore({ dbPath, keySecret: KEY_SECRET, now: () => step * 30_000 });
    const { secret } = store.beginEnrollment('usr_enc', 'enc@example.com');
    const confirmed = store.confirmEnrollment('usr_enc', generateTotp(secret, { timeStep: step }));
    if (!confirmed.ok) throw new Error('confirm failed');
    store.close();

    const rawBytes = readAllDbBytes(dbPath);
    expect(rawBytes.includes(Buffer.from(secret, 'ascii'))).toBe(false);
    for (const code of confirmed.recoveryCodes) {
      expect(rawBytes.includes(Buffer.from(code, 'ascii'))).toBe(false);
      expect(rawBytes.includes(Buffer.from(code.replace('-', ''), 'ascii'))).toBe(false);
    }

    const db = new DatabaseSync(dbPath);
    try {
      const row = db.prepare('SELECT enc_secret, pending_enc_secret, enabled_at, last_used_step FROM quantid_totp WHERE account_id = ?').get('usr_enc') as Record<string, unknown>;
      expect(typeof row['enc_secret']).toBe('string');
      expect(String(row['enc_secret'])).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      expect(String(row['enc_secret'])).not.toContain(secret);
      expect(row['pending_enc_secret']).toBeNull();
      expect(Number(row['enabled_at'])).toBeGreaterThan(0);
      expect(Number(row['last_used_step'])).toBe(step);

      const hashRows = db.prepare('SELECT code_hash FROM quantid_recovery_codes WHERE account_id = ?').all('usr_enc') as Record<string, unknown>[];
      expect(hashRows).toHaveLength(10);
      for (const hashRow of hashRows) {
        const hash = String(hashRow['code_hash']);
        expect(hash).toMatch(/^sha256\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
        for (const code of confirmed.recoveryCodes) {
          expect(hash).not.toContain(code);
          expect(hash).not.toContain(code.replace('-', ''));
        }
      }
    } finally {
      db.close();
    }

    // A new store with the same keySecret can still verify; a different key cannot decrypt.
    const reopened = makeStore({ dbPath, keySecret: KEY_SECRET, now: () => step * 30_000 });
    expect(reopened.isEnabled('usr_enc')).toBe(true);
    step = 701;
    expect(reopened.verifyCode('usr_enc', generateTotp(secret, { timeStep: step }))).toBe(true);
    reopened.close();

    const wrongKey = makeStore({ dbPath, keySecret: 'test-only-other-key-secret-not-real-0002', now: () => step * 30_000 });
    expect(wrongKey.isEnabled('usr_enc')).toBe(true);
    expect(wrongKey.verifyCode('usr_enc', generateTotp(secret, { timeStep: step + 1 }))).toBe(false);
    expect(wrongKey.confirmEnrollment('usr_enc', '123456').ok).toBe(false);
  });

  it('allows an ephemeral key only for in-memory databases and refuses file persistence without keySecret', () => {
    const dir = makeTempDir();
    expect(() => new TotpStore({ dbPath: join(dir, 'no-key.sqlite'), keySecret: null })).toThrow(/keySecret/);
    expect(() => new TotpStore({ dbPath: join(dir, 'no-key-2.sqlite') })).toThrow(/keySecret/);

    const memory = makeStore({ dbPath: ':memory:', keySecret: null, now: () => 800 * 30_000 });
    const { secret } = memory.beginEnrollment('usr_mem', 'mem@example.com');
    expect(memory.confirmEnrollment('usr_mem', generateTotp(secret, { timeStep: 800 })).ok).toBe(true);
    expect(memory.isEnabled('usr_mem')).toBe(true);

    const supplied = new DatabaseSync(':memory:');
    try {
      const store = new TotpStore({ db: supplied, keySecret: null });
      const begun = store.beginEnrollment('usr_supplied', 'supplied@example.com');
      expect(begun.secret).toMatch(/^[A-Z2-7]+$/);
      store.close();
      // close() must not close a database supplied by the caller.
      const row = supplied.prepare('SELECT COUNT(*) AS n FROM quantid_totp').get() as { n: number };
      expect(Number(row.n)).toBe(1);
    } finally {
      supplied.close();
    }
  });
});
