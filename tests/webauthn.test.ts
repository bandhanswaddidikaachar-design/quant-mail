import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  WebAuthnError,
  coseToPublicKey,
  decodeCbor,
  fromBase64url,
  generateChallenge,
  isAllowedOrigin,
  parseAuthenticatorData,
  parseOriginList,
  resolveRpId,
  toBase64url,
  verifyAuthentication,
  verifyRegistration,
} from '../src/webauthn.js';

// ---------------------------------------------------------------------------
// Minimal CBOR encoder for building authenticator fixtures
// ---------------------------------------------------------------------------

type Cbor = number | string | boolean | null | Uint8Array | Cbor[] | Map<number | string, Cbor>;

function head(major: number, value: number): number[] {
  if (value < 24) return [(major << 5) | value];
  if (value < 0x100) return [(major << 5) | 24, value];
  if (value < 0x10000) return [(major << 5) | 25, value >> 8, value & 0xff];
  return [(major << 5) | 26, (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function cbor(value: Cbor): Uint8Array {
  const out: number[] = [];
  const write = (v: Cbor): void => {
    if (typeof v === 'number') out.push(...(v >= 0 ? head(0, v) : head(1, -1 - v)));
    else if (typeof v === 'string') {
      const bytes = Buffer.from(v, 'utf8');
      out.push(...head(3, bytes.length), ...bytes);
    } else if (typeof v === 'boolean') out.push(v ? 0xf5 : 0xf4);
    else if (v === null) out.push(0xf6);
    else if (v instanceof Uint8Array) out.push(...head(2, v.length), ...v);
    else if (Array.isArray(v)) {
      out.push(...head(4, v.length));
      v.forEach(write);
    } else {
      out.push(...head(5, v.size));
      for (const [k, item] of v) {
        write(k);
        write(item);
      }
    }
  };
  write(value);
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------------------
// Fake authenticator
// ---------------------------------------------------------------------------

const RP_ID = 'quantmail.in';
const ORIGIN = 'https://quantmail.in';
const ORIGINS = [ORIGIN];

const sha256 = (data: Uint8Array | string): Uint8Array => new Uint8Array(createHash('sha256').update(data).digest());

type KeyKind = 'es256' | 'ed25519' | 'rs256';

interface FakeKey {
  kind: KeyKind;
  privateKey: KeyObject;
  cose: Uint8Array;
}

function makeKey(kind: KeyKind): FakeKey {
  if (kind === 'es256') {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const cose = cbor(
      new Map<number, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, 'base64url')],
        [-3, Buffer.from(jwk.y!, 'base64url')],
      ]),
    );
    return { kind, privateKey, cose };
  }
  if (kind === 'ed25519') {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const jwk = publicKey.export({ format: 'jwk' });
    const cose = cbor(
      new Map<number, Cbor>([
        [1, 1],
        [3, -8],
        [-1, 6],
        [-2, Buffer.from(jwk.x!, 'base64url')],
      ]),
    );
    return { kind, privateKey, cose };
  }
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = cbor(
    new Map<number, Cbor>([
      [1, 3],
      [3, -257],
      [-1, Buffer.from(jwk.n!, 'base64url')],
      [-2, Buffer.from(jwk.e!, 'base64url')],
    ]),
  );
  return { kind, privateKey, cose };
}

function signWith(key: FakeKey, data: Uint8Array): Uint8Array {
  if (key.kind === 'ed25519') return new Uint8Array(sign(null, data, key.privateKey));
  if (key.kind === 'es256') return new Uint8Array(sign('sha256', data, { key: key.privateKey, dsaEncoding: 'der' }));
  return new Uint8Array(sign('sha256', data, key.privateKey));
}

interface AuthDataOptions {
  rpId?: string;
  flags?: number;
  signCount?: number;
  credentialId?: Uint8Array;
  cose?: Uint8Array;
}

function authData(options: AuthDataOptions): Uint8Array {
  const parts: Uint8Array[] = [sha256(options.rpId ?? RP_ID)];
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(options.signCount ?? 0);
  parts.push(Uint8Array.of(options.flags ?? 0x05), counter);
  if (options.credentialId && options.cose) {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(options.credentialId.length);
    parts.push(new Uint8Array(16), length, options.credentialId, options.cose);
  }
  return Buffer.concat(parts);
}

function clientData(type: string, challenge: string, origin = ORIGIN, extra: Record<string, unknown> = {}): string {
  return toBase64url(Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...extra })));
}

const CREDENTIAL_ID = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
const CREDENTIAL_ID_B64 = toBase64url(CREDENTIAL_ID);
// UP | UV | BE | BS | AT
const REGISTER_FLAGS = 0x01 | 0x04 | 0x08 | 0x10 | 0x40;

interface RegistrationOptions {
  key: FakeKey;
  challenge: string;
  origin?: string;
  type?: string;
  rpId?: string;
  flags?: number;
  fmt?: string;
  attStmt?: Map<string, Cbor>;
  extra?: Record<string, unknown>;
}

function registrationCredential(options: RegistrationOptions): Record<string, unknown> {
  const attestationObject = cbor(
    new Map<string, Cbor>([
      ['fmt', options.fmt ?? 'none'],
      ['attStmt', options.attStmt ?? new Map()],
      [
        'authData',
        authData({ rpId: options.rpId, flags: options.flags ?? REGISTER_FLAGS, credentialId: CREDENTIAL_ID, cose: options.key.cose }),
      ],
    ]),
  );
  return {
    id: CREDENTIAL_ID_B64,
    rawId: CREDENTIAL_ID_B64,
    type: 'public-key',
    response: {
      clientDataJSON: clientData(options.type ?? 'webauthn.create', options.challenge, options.origin, options.extra),
      attestationObject: toBase64url(attestationObject),
      transports: ['internal', 'hybrid', 'bogus'],
    },
  };
}

interface AssertionOptions {
  key: FakeKey;
  challenge: string;
  origin?: string;
  type?: string;
  rpId?: string;
  flags?: number;
  signCount?: number;
  userHandle?: string | null;
  tamper?: boolean;
}

function assertionCredential(options: AssertionOptions): Record<string, unknown> {
  const auth = authData({ rpId: options.rpId, flags: options.flags ?? 0x05, signCount: options.signCount ?? 0 });
  const clientDataJSON = clientData(options.type ?? 'webauthn.get', options.challenge, options.origin);
  const signature = signWith(options.key, Buffer.concat([auth, sha256(fromBase64url(clientDataJSON))]));
  if (options.tamper) signature[signature.length - 1] = (signature[signature.length - 1] ?? 0) ^ 0xff;
  return {
    id: CREDENTIAL_ID_B64,
    rawId: CREDENTIAL_ID_B64,
    type: 'public-key',
    response: {
      clientDataJSON,
      authenticatorData: toBase64url(auth),
      signature: toBase64url(signature),
      userHandle: options.userHandle === undefined ? 'dXNlci1oYW5kbGU' : options.userHandle,
    },
  };
}

function expectCode(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(WebAuthnError);
  expect((caught as WebAuthnError).code).toBe(code);
}

function register(key: FakeKey, challenge: string) {
  return verifyRegistration({
    credential: registrationCredential({ key, challenge }),
    expectedChallenge: challenge,
    expectedOrigins: ORIGINS,
    expectedRpId: RP_ID,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('base64url', () => {
  it('round-trips bytes, including - and _', () => {
    const bytes = Uint8Array.of(0xfb, 0xff, 0xbf, 0x00, 0x01);
    const encoded = toBase64url(bytes);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(encoded).toContain('-');
    expect(encoded).toContain('_');
    expect(fromBase64url(encoded)).toEqual(bytes);
  });

  it('rejects padding, standard base64 characters, and non-strings', () => {
    expectCode(() => fromBase64url('AQ=='), 'BAD_ENCODING');
    expectCode(() => fromBase64url('a+b/'), 'BAD_ENCODING');
    expectCode(() => fromBase64url('A'), 'BAD_ENCODING');
    expectCode(() => fromBase64url(42), 'BAD_ENCODING');
    expectCode(() => fromBase64url('A'.repeat(20), 8), 'BAD_ENCODING');
  });

  it('generates 32-byte challenges', () => {
    const challenge = generateChallenge();
    expect(fromBase64url(challenge)).toHaveLength(32);
    expect(generateChallenge()).not.toBe(challenge);
  });
});

describe('decodeCbor', () => {
  it('decodes the WebAuthn subset', () => {
    const value = decodeCbor(cbor(new Map<number | string, Cbor>([['a', [1, -2, 'x', true, null]], [3, Uint8Array.of(9)]])));
    expect(value).toBeInstanceOf(Map);
    const map = value as Map<unknown, unknown>;
    expect(map.get('a')).toEqual([1, -2, 'x', true, null]);
    expect(map.get(3)).toEqual(Uint8Array.of(9));
  });

  it('rejects indefinite lengths, tags, floats, truncation, and trailing bytes', () => {
    expectCode(() => decodeCbor(Uint8Array.of(0x5f, 0x41, 0x00, 0xff)), 'BAD_CBOR'); // indefinite bytes
    expectCode(() => decodeCbor(Uint8Array.of(0x9f, 0x01, 0xff)), 'BAD_CBOR'); // indefinite array
    expectCode(() => decodeCbor(Uint8Array.of(0xc1, 0x01)), 'BAD_CBOR'); // tag 1
    expectCode(() => decodeCbor(Uint8Array.of(0xfa, 0, 0, 0, 0)), 'BAD_CBOR'); // float32
    expectCode(() => decodeCbor(Uint8Array.of(0x45, 1, 2)), 'BAD_CBOR'); // 5-byte string, 2 present
    expectCode(() => decodeCbor(Uint8Array.of(0x19, 0x01)), 'BAD_CBOR'); // truncated uint16
    expectCode(() => decodeCbor(Uint8Array.of(0x01, 0x02)), 'BAD_CBOR'); // trailing byte
    expectCode(() => decodeCbor(Uint8Array.of(0x9a, 0xff, 0xff, 0xff, 0xff)), 'BAD_CBOR'); // huge array
    expectCode(() => decodeCbor(Uint8Array.of(0xa2, 0x01, 0x01, 0x01, 0x02)), 'BAD_CBOR'); // duplicate key
    expect(decodeCbor(Uint8Array.of(0x01, 0x02), { strict: false })).toBe(1);
  });

  it('rejects deep nesting', () => {
    expectCode(() => decodeCbor(Uint8Array.from([...new Array<number>(40).fill(0x81), 0x01])), 'BAD_CBOR');
  });
});

describe('parseAuthenticatorData', () => {
  it('parses flags, counter, and attested credential data', () => {
    const key = makeKey('es256');
    const parsed = parseAuthenticatorData(authData({ flags: REGISTER_FLAGS, signCount: 7, credentialId: CREDENTIAL_ID, cose: key.cose }));
    expect(parsed).toMatchObject({ up: true, uv: true, be: true, bs: true, at: true, ed: false, signCount: 7 });
    expect(parsed.credentialId).toEqual(CREDENTIAL_ID);
    expect(parsed.credentialPublicKey).toEqual(key.cose);
  });

  it('rejects truncated and padded data', () => {
    const key = makeKey('es256');
    const full = authData({ flags: REGISTER_FLAGS, credentialId: CREDENTIAL_ID, cose: key.cose });
    expectCode(() => parseAuthenticatorData(full.subarray(0, 36)), 'BAD_AUTH_DATA');
    expectCode(() => parseAuthenticatorData(full.subarray(0, full.length - 3)), 'BAD_AUTH_DATA');
    expectCode(() => parseAuthenticatorData(Buffer.concat([full, Uint8Array.of(0)])), 'BAD_AUTH_DATA');
  });
});

describe('coseToPublicKey', () => {
  it('accepts ES256, EdDSA and RS256 keys', () => {
    expect(coseToPublicKey(makeKey('es256').cose).alg).toBe(-7);
    expect(coseToPublicKey(makeKey('ed25519').cose).alg).toBe(-8);
    expect(coseToPublicKey(makeKey('rs256').cose).alg).toBe(-257);
  });

  it('rejects unsupported curves and algorithms', () => {
    const p384 = cbor(new Map<number, Cbor>([[1, 2], [3, -35], [-1, 2], [-2, new Uint8Array(48)], [-3, new Uint8Array(48)]]));
    expectCode(() => coseToPublicKey(p384), 'UNSUPPORTED_KEY');
    const smallRsa = cbor(new Map<number, Cbor>([[1, 3], [3, -257], [-1, new Uint8Array(128).fill(1)], [-2, Uint8Array.of(1, 0, 1)]]));
    expectCode(() => coseToPublicKey(smallRsa), 'UNSUPPORTED_KEY');
    expectCode(() => coseToPublicKey(Uint8Array.of(0xff)), 'UNSUPPORTED_KEY');
  });
});

describe('verifyRegistration', () => {
  it('accepts a valid "none" attestation', () => {
    const challenge = generateChallenge();
    const result = register(makeKey('es256'), challenge);
    expect(result).toMatchObject({
      credentialId: CREDENTIAL_ID_B64,
      alg: -7,
      signCount: 0,
      aaguid: '00000000-0000-0000-0000-000000000000',
      backedUp: true,
      deviceType: 'multiDevice',
      transports: ['internal', 'hybrid'],
      userVerified: true,
    });
  });

  it('rejects ceremony mismatches', () => {
    const key = makeKey('es256');
    const challenge = generateChallenge();
    const run = (overrides: Partial<RegistrationOptions>) => () =>
      verifyRegistration({
        credential: registrationCredential({ key, challenge, ...overrides }),
        expectedChallenge: challenge,
        expectedOrigins: ORIGINS,
        expectedRpId: RP_ID,
      });
    expectCode(run({ origin: 'https://evil.example' }), 'ORIGIN_MISMATCH');
    expectCode(run({ challenge: generateChallenge() }), 'CHALLENGE_MISMATCH');
    expectCode(run({ type: 'webauthn.get' }), 'WRONG_TYPE');
    expectCode(run({ rpId: 'evil.example' }), 'RP_ID_MISMATCH');
    expectCode(run({ flags: 0x01 | 0x40 }), 'USER_NOT_VERIFIED');
    expectCode(run({ flags: 0x04 | 0x40 }), 'USER_NOT_PRESENT');
    expectCode(run({ fmt: 'packed' }), 'UNSUPPORTED_ATTESTATION');
    expectCode(run({ attStmt: new Map<string, Cbor>([['sig', new Uint8Array(4)]]) }), 'UNSUPPORTED_ATTESTATION');
    expectCode(run({ extra: { crossOrigin: true } }), 'CROSS_ORIGIN');
  });

  it('rejects a credential id that does not match the authenticator data', () => {
    const challenge = generateChallenge();
    const credential = registrationCredential({ key: makeKey('es256'), challenge });
    credential.id = toBase64url(Uint8Array.of(9, 9, 9));
    expectCode(
      () => verifyRegistration({ credential, expectedChallenge: challenge, expectedOrigins: ORIGINS, expectedRpId: RP_ID }),
      'CREDENTIAL_ID_MISMATCH',
    );
  });
});

describe('verifyAuthentication', () => {
  for (const kind of ['es256', 'ed25519', 'rs256'] as const) {
    it(`verifies a ${kind} assertion`, () => {
      const key = makeKey(kind);
      const stored = register(key, generateChallenge());
      const challenge = generateChallenge();
      const result = verifyAuthentication({
        credential: assertionCredential({ key, challenge, signCount: 5 }),
        expectedChallenge: challenge,
        expectedOrigins: ORIGINS,
        expectedRpId: RP_ID,
        storedCredential: { id: stored.credentialId, publicKey: stored.publicKey, alg: stored.alg, signCount: 0 },
        expectedUserHandle: 'dXNlci1oYW5kbGU',
      });
      expect(result).toMatchObject({ credentialId: CREDENTIAL_ID_B64, newSignCount: 5, userHandle: 'dXNlci1oYW5kbGU', userVerified: true });
    });
  }

  it('rejects tampered signatures, ceremony mismatches, and counter regressions', () => {
    const key = makeKey('es256');
    const stored = register(key, generateChallenge());
    const challenge = generateChallenge();
    const run = (overrides: Partial<AssertionOptions>, storedSignCount = 0, expectedUserHandle?: string) => () =>
      verifyAuthentication({
        credential: assertionCredential({ key, challenge, ...overrides }),
        expectedChallenge: challenge,
        expectedOrigins: ORIGINS,
        expectedRpId: RP_ID,
        storedCredential: { id: stored.credentialId, publicKey: stored.publicKey, alg: stored.alg, signCount: storedSignCount },
        expectedUserHandle,
      });
    expectCode(run({ tamper: true }), 'BAD_SIGNATURE');
    expectCode(run({ origin: 'https://quantmail.in.evil.example' }), 'ORIGIN_MISMATCH');
    expectCode(run({ challenge: generateChallenge() }), 'CHALLENGE_MISMATCH');
    expectCode(run({ type: 'webauthn.create' }), 'WRONG_TYPE');
    expectCode(run({ rpId: 'evil.example' }), 'RP_ID_MISMATCH');
    expectCode(run({ flags: 0x01 }), 'USER_NOT_VERIFIED');
    expectCode(run({ signCount: 3 }, 3), 'SIGN_COUNT_REGRESSION');
    expectCode(run({ signCount: 0 }, 3), 'SIGN_COUNT_REGRESSION');
    expectCode(run({}, 0, 'b3RoZXI'), 'USER_HANDLE_MISMATCH');
    expectCode(run({ userHandle: null }, 0, 'dXNlci1oYW5kbGU'), 'USER_HANDLE_MISMATCH');
    // A counter that stays at zero on both sides is allowed (many platform passkeys never count).
    expect(run({ signCount: 0 }, 0)().newSignCount).toBe(0);
  });

  it('rejects an assertion signed by a different key', () => {
    const stored = register(makeKey('es256'), generateChallenge());
    const challenge = generateChallenge();
    expectCode(
      () =>
        verifyAuthentication({
          credential: assertionCredential({ key: makeKey('es256'), challenge }),
          expectedChallenge: challenge,
          expectedOrigins: ORIGINS,
          expectedRpId: RP_ID,
          storedCredential: { id: stored.credentialId, publicKey: stored.publicKey, alg: stored.alg, signCount: 0 },
        }),
      'BAD_SIGNATURE',
    );
  });
});

describe('origin and RP ID policy', () => {
  it('parses origin lists and normalises entries', () => {
    expect(parseOriginList(' https://quantmail.in/ , https://mail.quantrinity.in,not a url,ftp://x ')).toEqual([
      'https://quantmail.in',
      'https://mail.quantrinity.in',
    ]);
    expect(parseOriginList(undefined)).toEqual([]);
  });

  it('allows localhost only when asked', () => {
    expect(isAllowedOrigin('https://quantmail.in', ORIGINS, false)).toBe(true);
    expect(isAllowedOrigin('http://localhost:5173', ORIGINS, false)).toBe(false);
    expect(isAllowedOrigin('http://localhost:5173', ORIGINS, true)).toBe(true);
    expect(isAllowedOrigin('http://localhost.evil.example', ORIGINS, true)).toBe(false);
    expect(isAllowedOrigin(undefined, ORIGINS, true)).toBe(false);
  });

  it('uses the configured RP ID for its own host and subdomains only', () => {
    expect(resolveRpId('https://quantmail.in', 'quantmail.in')).toBe('quantmail.in');
    expect(resolveRpId('https://app.quantmail.in', 'quantmail.in')).toBe('quantmail.in');
    expect(resolveRpId('https://mail.quantrinity.in', 'quantmail.in')).toBe('mail.quantrinity.in');
    expect(resolveRpId('https://evilquantmail.in', 'quantmail.in')).toBe('evilquantmail.in');
    expect(resolveRpId('http://localhost:5173')).toBe('localhost');
  });
});
