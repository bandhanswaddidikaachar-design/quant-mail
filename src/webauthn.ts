/**
 * Dependency-free WebAuthn (passkey) verification built on node:crypto.
 *
 * The production image copies only dist/ and package.json (no node_modules),
 * so this module must not import any runtime dependency.
 *
 * Scope:
 * - "none" attestation only. We do not trust or record authenticator make/model.
 * - Credential keys: ES256 (-7), EdDSA/Ed25519 (-8), RS256 (-257).
 * - User presence is always required; user verification is required by default.
 * - All inputs are treated as untrusted request data and bounds-checked.
 */
import {
  constants,
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type WebAuthnErrorCode =
  | 'BAD_ENCODING'
  | 'BAD_CBOR'
  | 'BAD_AUTH_DATA'
  | 'BAD_CLIENT_DATA'
  | 'BAD_CREDENTIAL'
  | 'WRONG_TYPE'
  | 'CHALLENGE_MISMATCH'
  | 'ORIGIN_MISMATCH'
  | 'CROSS_ORIGIN'
  | 'RP_ID_MISMATCH'
  | 'USER_NOT_PRESENT'
  | 'USER_NOT_VERIFIED'
  | 'UNSUPPORTED_ATTESTATION'
  | 'UNSUPPORTED_KEY'
  | 'CREDENTIAL_ID_MISMATCH'
  | 'USER_HANDLE_MISMATCH'
  | 'BAD_SIGNATURE'
  | 'SIGN_COUNT_REGRESSION';

export class WebAuthnError extends Error {
  readonly code: WebAuthnErrorCode;

  constructor(code: WebAuthnErrorCode, message: string) {
    super(message);
    this.name = 'WebAuthnError';
    this.code = code;
  }
}

function fail(code: WebAuthnErrorCode, message: string): never {
  throw new WebAuthnError(code, message);
}

// ---------------------------------------------------------------------------
// Constants and small helpers
// ---------------------------------------------------------------------------

export const SUPPORTED_ALGORITHMS: readonly number[] = [-7, -8, -257];

const MAX_ENCODED_LENGTH = 65_536;
const MAX_CBOR_DEPTH = 16;
const MAX_CREDENTIAL_ID_LENGTH = 1023;
const MAX_TRANSPORTS = 8;
const KNOWN_TRANSPORTS = new Set(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']);

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_BE = 0x08;
const FLAG_BS = 0x10;
const FLAG_AT = 0x40;
const FLAG_ED = 0x80;

const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;
const LOCALHOST_ORIGIN_RE = /^http:\/\/localhost(?::\d{1,5})?$/;

export function toBase64url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

/** Strict base64url decode: no padding, no '+' or '/', bounded length. */
export function fromBase64url(value: unknown, maxLength = MAX_ENCODED_LENGTH): Uint8Array {
  if (
    typeof value !== 'string' ||
    value.length > maxLength ||
    value.length % 4 === 1 ||
    !BASE64URL_RE.test(value)
  ) {
    fail('BAD_ENCODING', 'Expected a base64url string.');
  }
  return new Uint8Array(Buffer.from(value, 'base64url'));
}

/** 32 random bytes, base64url encoded. */
export function generateChallenge(): string {
  return toBase64url(randomBytes(32));
}

function sha256(data: Uint8Array | string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(data).digest());
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

/** Constant-time string comparison that does not leak length. */
function stringsEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

function copyBytes(buf: Uint8Array, start: number, end: number): Uint8Array {
  return new Uint8Array(buf.subarray(start, end));
}

function asRecord(value: unknown, code: WebAuthnErrorCode, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(code, `Expected ${what} to be an object.`);
  }
  return value as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// CBOR (RFC 8949) — the subset WebAuthn needs
// ---------------------------------------------------------------------------

export interface CborDecodeOptions {
  /** Reject trailing bytes after the first item. Defaults to true. */
  strict?: boolean;
}

function cborFail(message: string): never {
  fail('BAD_CBOR', message);
}

function byteAt(buf: Uint8Array, offset: number): number {
  const value = buf[offset];
  if (value === undefined) cborFail('Unexpected end of CBOR data.');
  return value;
}

function readArgument(buf: Uint8Array, info: number, offset: number): { value: number; offset: number } {
  if (info < 24) return { value: info, offset };
  const size = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : 0;
  if (size === 0) cborFail('Indefinite lengths and reserved values are not supported.');
  if (offset + size > buf.length) cborFail('Unexpected end of CBOR data.');
  const view = new DataView(buf.buffer, buf.byteOffset + offset, size);
  let value: number;
  if (size === 1) value = view.getUint8(0);
  else if (size === 2) value = view.getUint16(0);
  else if (size === 4) value = view.getUint32(0);
  else {
    const big = view.getBigUint64(0);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) cborFail('CBOR integer is too large.');
    value = Number(big);
  }
  return { value, offset: offset + size };
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    cborFail('Invalid UTF-8 in CBOR text string.');
  }
}

function decodeAt(buf: Uint8Array, offset: number, depth: number): { value: unknown; offset: number } {
  if (depth > MAX_CBOR_DEPTH) cborFail('CBOR nesting is too deep.');
  const initial = byteAt(buf, offset);
  const major = initial >> 5;
  const info = initial & 0x1f;

  if (major === 7) {
    if (info === 20) return { value: false, offset: offset + 1 };
    if (info === 21) return { value: true, offset: offset + 1 };
    if (info === 22) return { value: null, offset: offset + 1 };
    if (info === 23) return { value: undefined, offset: offset + 1 };
    cborFail('Floats and other CBOR simple values are not supported.');
  }
  if (major === 6) cborFail('CBOR tags are not supported.');

  const head = readArgument(buf, info, offset + 1);
  let cursor = head.offset;

  if (major === 0) return { value: head.value, offset: cursor };
  if (major === 1) return { value: -1 - head.value, offset: cursor };

  if (major === 2 || major === 3) {
    const end = cursor + head.value;
    if (end > buf.length) cborFail('Unexpected end of CBOR data.');
    const bytes = copyBytes(buf, cursor, end);
    return { value: major === 2 ? bytes : decodeUtf8(bytes), offset: end };
  }

  // Arrays and maps: every element takes at least one byte, so a declared
  // count larger than the remaining input is malformed. This also stops
  // huge declared lengths before any loop runs.
  const remaining = buf.length - cursor;
  if (major === 4) {
    if (head.value > remaining) cborFail('CBOR array length exceeds input.');
    const items: unknown[] = [];
    for (let i = 0; i < head.value; i += 1) {
      const item = decodeAt(buf, cursor, depth + 1);
      items.push(item.value);
      cursor = item.offset;
    }
    return { value: items, offset: cursor };
  }

  // major === 5
  if (head.value * 2 > remaining) cborFail('CBOR map length exceeds input.');
  const map = new Map<unknown, unknown>();
  for (let i = 0; i < head.value; i += 1) {
    const key = decodeAt(buf, cursor, depth + 1);
    if (typeof key.value !== 'number' && typeof key.value !== 'string') {
      cborFail('CBOR map keys must be integers or text strings.');
    }
    if (map.has(key.value)) cborFail('Duplicate CBOR map key.');
    const entry = decodeAt(buf, key.offset, depth + 1);
    map.set(key.value, entry.value);
    cursor = entry.offset;
  }
  return { value: map, offset: cursor };
}

/** Decode one CBOR item starting at `offset`; returns the offset just past it. */
export function decodeCborItem(buf: Uint8Array, offset: number): { value: unknown; offset: number } {
  return decodeAt(buf, offset, 0);
}

export function decodeCbor(buf: Uint8Array, options: CborDecodeOptions = {}): unknown {
  const { value, offset } = decodeAt(buf, 0, 0);
  if (options.strict !== false && offset !== buf.length) cborFail('Trailing bytes after CBOR item.');
  return value;
}

// ---------------------------------------------------------------------------
// Authenticator data
// ---------------------------------------------------------------------------

export interface AuthenticatorData {
  rpIdHash: Uint8Array;
  flags: number;
  up: boolean;
  uv: boolean;
  be: boolean;
  bs: boolean;
  at: boolean;
  ed: boolean;
  signCount: number;
  aaguid?: Uint8Array;
  credentialId?: Uint8Array;
  /** Raw COSE_Key bytes. */
  credentialPublicKey?: Uint8Array;
}

function authDataFail(message: string): never {
  fail('BAD_AUTH_DATA', message);
}

function parseAuthenticatorDataUnchecked(buf: Uint8Array): AuthenticatorData {
  if (buf.length < 37) authDataFail('Authenticator data is too short.');
  const flags = byteAt(buf, 32);
  const result: AuthenticatorData = {
    rpIdHash: copyBytes(buf, 0, 32),
    flags,
    up: (flags & FLAG_UP) !== 0,
    uv: (flags & FLAG_UV) !== 0,
    be: (flags & FLAG_BE) !== 0,
    bs: (flags & FLAG_BS) !== 0,
    at: (flags & FLAG_AT) !== 0,
    ed: (flags & FLAG_ED) !== 0,
    signCount: new DataView(buf.buffer, buf.byteOffset + 33, 4).getUint32(0),
  };
  let cursor = 37;

  if (result.at) {
    if (cursor + 18 > buf.length) authDataFail('Attested credential data is truncated.');
    result.aaguid = copyBytes(buf, cursor, cursor + 16);
    const idLength = (byteAt(buf, cursor + 16) << 8) | byteAt(buf, cursor + 17);
    cursor += 18;
    if (idLength === 0 || idLength > MAX_CREDENTIAL_ID_LENGTH) authDataFail('Invalid credential ID length.');
    if (cursor + idLength > buf.length) authDataFail('Credential ID is truncated.');
    result.credentialId = copyBytes(buf, cursor, cursor + idLength);
    cursor += idLength;
    const key = decodeAt(buf, cursor, 0);
    result.credentialPublicKey = copyBytes(buf, cursor, key.offset);
    cursor = key.offset;
  }

  if (result.ed) {
    const extensions = decodeAt(buf, cursor, 0);
    if (!(extensions.value instanceof Map)) authDataFail('Extensions must be a CBOR map.');
    cursor = extensions.offset;
  }

  if (cursor !== buf.length) authDataFail('Trailing bytes in authenticator data.');
  return result;
}

export function parseAuthenticatorData(buf: Uint8Array): AuthenticatorData {
  try {
    return parseAuthenticatorDataUnchecked(buf);
  } catch (error) {
    if (error instanceof WebAuthnError && error.code === 'BAD_AUTH_DATA') throw error;
    authDataFail('Malformed authenticator data.');
  }
}

// ---------------------------------------------------------------------------
// COSE keys (RFC 9053)
// ---------------------------------------------------------------------------

function keyFail(message: string): never {
  fail('UNSUPPORTED_KEY', message);
}

function coseBytes(map: Map<unknown, unknown>, label: number): Uint8Array | undefined {
  const value = map.get(label);
  return value instanceof Uint8Array ? value : undefined;
}

export function coseToPublicKey(cose: Uint8Array): { key: KeyObject; alg: number } {
  let decoded: unknown;
  try {
    decoded = decodeCbor(cose);
  } catch {
    keyFail('Public key is not valid CBOR.');
  }
  if (!(decoded instanceof Map)) keyFail('Public key must be a COSE map.');

  const kty = decoded.get(1);
  const alg = decoded.get(3);
  let jwk: JsonWebKey;
  let algorithm: number;

  if (kty === 2 && alg === -7) {
    const x = coseBytes(decoded, -2);
    const y = coseBytes(decoded, -3);
    if (decoded.get(-1) !== 1 || !x || !y || x.length !== 32 || y.length !== 32) {
      keyFail('Only P-256 EC2 keys are supported.');
    }
    jwk = { kty: 'EC', crv: 'P-256', x: toBase64url(x), y: toBase64url(y) };
    algorithm = -7;
  } else if (kty === 1 && alg === -8) {
    const x = coseBytes(decoded, -2);
    if (decoded.get(-1) !== 6 || !x || x.length !== 32) keyFail('Only Ed25519 OKP keys are supported.');
    jwk = { kty: 'OKP', crv: 'Ed25519', x: toBase64url(x) };
    algorithm = -8;
  } else if (kty === 3 && alg === -257) {
    const n = coseBytes(decoded, -1);
    const e = coseBytes(decoded, -2);
    if (!n || !e || n.length < 256 || n.length > 1024 || e.length === 0 || e.length > 8) {
      keyFail('RSA keys must be 2048 to 8192 bits.');
    }
    jwk = { kty: 'RSA', n: toBase64url(n), e: toBase64url(e) };
    algorithm = -257;
  } else {
    keyFail('Unsupported key type or algorithm.');
  }

  try {
    return { key: createPublicKey({ key: jwk, format: 'jwk' }), alg: algorithm };
  } catch {
    keyFail('Invalid public key.');
  }
}

function verifySignature(alg: number, key: KeyObject, data: Uint8Array, signature: Uint8Array): boolean {
  try {
    if (alg === -7) return verify('sha256', data, { key, dsaEncoding: 'der' }, signature);
    if (alg === -8) return verify(null, data, key, signature);
    if (alg === -257) return verify('sha256', data, { key, padding: constants.RSA_PKCS1_PADDING }, signature);
  } catch {
    return false;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Origin / RP ID policy
// ---------------------------------------------------------------------------

/** Parse a comma-separated origin list (e.g. QUANTMAIL_WEBAUTHN_ORIGINS); invalid entries are dropped. */
export function parseOriginList(value: string | undefined): string[] {
  if (!value) return [];
  const origins = new Set<string>();
  for (const part of value.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const url = new URL(trimmed);
      if (url.protocol === 'https:' || url.protocol === 'http:') origins.add(url.origin);
    } catch {
      // Ignore invalid entries.
    }
  }
  return [...origins];
}

/** Exact match against the allowlist; optionally any http://localhost:<port> (development only). */
export function isAllowedOrigin(origin: unknown, allowedOrigins: readonly string[], allowLocalhost: boolean): origin is string {
  if (typeof origin !== 'string') return false;
  if (allowedOrigins.includes(origin)) return true;
  return allowLocalhost && LOCALHOST_ORIGIN_RE.test(origin);
}

/** Use the configured RP ID when the origin is that host or a subdomain of it; otherwise the origin's host. */
export function resolveRpId(origin: string, configuredRpId?: string): string {
  const host = new URL(origin).hostname.toLowerCase();
  const rpId = configuredRpId?.trim().toLowerCase();
  if (rpId && (host === rpId || host.endsWith(`.${rpId}`))) return rpId;
  return host;
}

// ---------------------------------------------------------------------------
// Ceremony checks shared by registration and authentication
// ---------------------------------------------------------------------------

interface CeremonyExpectation {
  expectedChallenge: string;
  expectedOrigins: readonly string[];
  expectedRpId: string;
  /** Defaults to true. */
  requireUserVerification?: boolean;
}

function checkClientData(encoded: unknown, type: 'webauthn.create' | 'webauthn.get', expected: CeremonyExpectation): Uint8Array {
  const raw = fromBase64url(encoded);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    fail('BAD_CLIENT_DATA', 'clientDataJSON is not valid JSON.');
  }
  const data = asRecord(parsed, 'BAD_CLIENT_DATA', 'clientDataJSON');
  if (data.type !== type) fail('WRONG_TYPE', `Expected a ${type} ceremony.`);
  if (typeof data.challenge !== 'string' || !stringsEqual(data.challenge, expected.expectedChallenge)) {
    fail('CHALLENGE_MISMATCH', 'Challenge does not match.');
  }
  if (typeof data.origin !== 'string' || !expected.expectedOrigins.includes(data.origin)) {
    fail('ORIGIN_MISMATCH', 'Origin is not allowed.');
  }
  if (data.crossOrigin === true) fail('CROSS_ORIGIN', 'Cross-origin ceremonies are not allowed.');
  return raw;
}

function checkAuthenticatorFlags(auth: AuthenticatorData, expected: CeremonyExpectation): void {
  if (!bytesEqual(auth.rpIdHash, sha256(expected.expectedRpId))) fail('RP_ID_MISMATCH', 'RP ID hash does not match.');
  if (!auth.up) fail('USER_NOT_PRESENT', 'User presence is required.');
  if (expected.requireUserVerification !== false && !auth.uv) fail('USER_NOT_VERIFIED', 'User verification is required.');
  if (auth.bs && !auth.be) authDataFail('Backup state set on a credential that cannot be backed up.');
}

function checkCredentialEnvelope(value: unknown): { credential: Record<string, unknown>; response: Record<string, unknown> } {
  const credential = asRecord(value, 'BAD_CREDENTIAL', 'credential');
  if (credential.type !== undefined && credential.type !== 'public-key') fail('BAD_CREDENTIAL', 'Unsupported credential type.');
  const response = asRecord(credential.response, 'BAD_CREDENTIAL', 'credential.response');
  return { credential, response };
}

function checkCredentialId(credential: Record<string, unknown>, expectedId: string): void {
  for (const field of [credential.id, credential.rawId]) {
    if (field !== undefined && (typeof field !== 'string' || !stringsEqual(field, expectedId))) {
      fail('CREDENTIAL_ID_MISMATCH', 'Credential ID does not match.');
    }
  }
}

function formatAaguid(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export interface VerifyRegistrationInput extends CeremonyExpectation {
  /** The PublicKeyCredential JSON sent by the browser (untrusted). */
  credential: unknown;
  supportedAlgorithms?: readonly number[];
}

export interface VerifiedRegistration {
  credentialId: string;
  /** COSE_Key bytes, base64url. */
  publicKey: string;
  alg: number;
  signCount: number;
  aaguid: string;
  backedUp: boolean;
  deviceType: 'multiDevice' | 'singleDevice';
  transports: string[];
  userVerified: boolean;
}

export function verifyRegistration(input: VerifyRegistrationInput): VerifiedRegistration {
  const { credential, response } = checkCredentialEnvelope(input.credential);
  checkClientData(response.clientDataJSON, 'webauthn.create', input);

  const attestation = decodeCbor(fromBase64url(response.attestationObject));
  if (!(attestation instanceof Map)) cborFail('attestationObject must be a CBOR map.');
  if (attestation.get('fmt') !== 'none') fail('UNSUPPORTED_ATTESTATION', 'Only "none" attestation is accepted.');
  const statement = attestation.get('attStmt');
  if (!(statement instanceof Map) || statement.size !== 0) {
    fail('UNSUPPORTED_ATTESTATION', '"none" attestation must have an empty statement.');
  }
  const authBytes = attestation.get('authData');
  if (!(authBytes instanceof Uint8Array)) authDataFail('authData is missing.');

  const auth = parseAuthenticatorData(authBytes);
  checkAuthenticatorFlags(auth, input);
  if (!auth.at || !auth.aaguid || !auth.credentialId || !auth.credentialPublicKey) {
    authDataFail('Attested credential data is missing.');
  }

  const credentialId = toBase64url(auth.credentialId);
  checkCredentialId(credential, credentialId);

  const { alg } = coseToPublicKey(auth.credentialPublicKey);
  if (!(input.supportedAlgorithms ?? SUPPORTED_ALGORITHMS).includes(alg)) keyFail('Algorithm is not allowed.');

  const transports = Array.isArray(response.transports)
    ? [...new Set(response.transports.filter((t): t is string => typeof t === 'string' && KNOWN_TRANSPORTS.has(t)))].slice(0, MAX_TRANSPORTS)
    : [];

  return {
    credentialId,
    publicKey: toBase64url(auth.credentialPublicKey),
    alg,
    signCount: auth.signCount,
    aaguid: formatAaguid(auth.aaguid),
    backedUp: auth.bs,
    deviceType: auth.be ? 'multiDevice' : 'singleDevice',
    transports,
    userVerified: auth.uv,
  };
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

export interface StoredPasskeyCredential {
  /** base64url credential ID. */
  id: string;
  /** base64url COSE_Key. */
  publicKey: string;
  alg: number;
  signCount: number;
}

export interface VerifyAuthenticationInput extends CeremonyExpectation {
  /** The PublicKeyCredential JSON sent by the browser (untrusted). */
  credential: unknown;
  storedCredential: StoredPasskeyCredential;
  /** When set, the assertion must carry this exact userHandle (base64url). */
  expectedUserHandle?: string;
}

export interface VerifiedAuthentication {
  credentialId: string;
  newSignCount: number;
  userHandle: string | null;
  userVerified: boolean;
  backedUp: boolean;
  deviceType: 'multiDevice' | 'singleDevice';
}

export function verifyAuthentication(input: VerifyAuthenticationInput): VerifiedAuthentication {
  const stored = input.storedCredential;
  const { credential, response } = checkCredentialEnvelope(input.credential);
  checkCredentialId(credential, stored.id);

  const clientDataRaw = checkClientData(response.clientDataJSON, 'webauthn.get', input);
  const authBytes = fromBase64url(response.authenticatorData);
  const auth = parseAuthenticatorData(authBytes);
  if (auth.at) authDataFail('Assertions must not carry attested credential data.');
  checkAuthenticatorFlags(auth, input);

  let userHandle: string | null = null;
  if (response.userHandle !== undefined && response.userHandle !== null && response.userHandle !== '') {
    fromBase64url(response.userHandle, 128);
    userHandle = response.userHandle as string;
  }
  if (input.expectedUserHandle !== undefined && (userHandle === null || !stringsEqual(userHandle, input.expectedUserHandle))) {
    fail('USER_HANDLE_MISMATCH', 'User handle does not match.');
  }

  const signature = fromBase64url(response.signature, 2048);
  const { key, alg } = coseToPublicKey(fromBase64url(stored.publicKey));
  if (alg !== stored.alg) keyFail('Stored algorithm does not match the stored key.');
  const signedData = Buffer.concat([authBytes, sha256(clientDataRaw)]);
  if (!verifySignature(alg, key, signedData, signature)) fail('BAD_SIGNATURE', 'Signature verification failed.');

  // WebAuthn §7.2 step 22: if either counter is nonzero, the new one must be greater.
  if ((auth.signCount !== 0 || stored.signCount !== 0) && auth.signCount <= stored.signCount) {
    fail('SIGN_COUNT_REGRESSION', 'Signature counter did not increase; the authenticator may be cloned.');
  }

  return {
    credentialId: stored.id,
    newSignCount: auth.signCount,
    userHandle,
    userVerified: auth.uv,
    backedUp: auth.bs,
    deviceType: auth.be ? 'multiDevice' : 'singleDevice',
  };
}
