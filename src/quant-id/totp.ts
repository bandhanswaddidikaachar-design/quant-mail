/**
 * QuantID Authenticator 2FA: RFC 6238 TOTP (SHA-1, 6 digits, 30 second step, +/-1 window),
 * replay-safe verification persisted per account, single-use recovery codes, and a pure
 * TypeScript QR code SVG generator for `otpauth://` enrollment URIs.
 *
 * TOTP secrets are encrypted at rest with AES-256-GCM. The key is derived from the QuantID
 * `keySecret` with HKDF-SHA256 and a fixed domain-separated salt/info, so a database file
 * never contains a plaintext secret. Recovery codes are stored only as per-code salted
 * SHA-256 hashes. Plaintext secrets and recovery codes are returned once and never logged.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const RECOVERY_CODE_COUNT = 10;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RECOVERY_CODE_LENGTH = 8;
const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;
const SECRET_BYTES = 20;
const ENC_VERSION = 'v1';
const ENC_AAD = Buffer.from('quantid-totp-v1', 'utf8');
const HKDF_SALT = Buffer.from('quantid-totp-v1-salt', 'utf8');
const HKDF_INFO = Buffer.from('quantid-totp-secret-aes-256-gcm', 'utf8');

export interface TotpStoreOptions {
  dbPath?: string;
  db?: DatabaseSync;
  keySecret?: string | null;
  now?: () => number;
  issuerName?: string;
}

export interface TotpGenerateOptions {
  /** Explicit RFC 6238 time-step counter T. Overrides `nowMs` (tests). */
  timeStep?: number;
  digits?: number;
  nowMs?: number;
}

// ---------------------------------------------------------------------------
// Base32 (RFC 4648, no padding)
// ---------------------------------------------------------------------------

export function base32Encode(bytes: Uint8Array): string {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    buffer = (buffer << 8) | (bytes[i] ?? 0);
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

export function base32Decode(input: string): Buffer {
  const cleaned = String(input ?? '')
    .replace(/[\s-]+/g, '')
    .replace(/=+$/g, '')
    .toUpperCase();
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i] ?? '';
    const value = BASE32_ALPHABET.indexOf(ch);
    if (value === -1) throw new Error('Invalid base32 input');
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >>> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

// ---------------------------------------------------------------------------
// TOTP (RFC 6238 / RFC 4226)
// ---------------------------------------------------------------------------

export function generateTotp(secretBase32: string, options: TotpGenerateOptions = {}): string {
  const digits = options.digits ?? TOTP_DIGITS;
  if (!Number.isInteger(digits) || digits < 6 || digits > 10) {
    throw new Error('TOTP digits must be an integer between 6 and 10');
  }
  let step: number;
  if (options.timeStep !== undefined) {
    if (!Number.isFinite(options.timeStep)) throw new Error('TOTP timeStep must be a finite number');
    step = Math.floor(options.timeStep);
  } else {
    const nowMs = options.nowMs ?? Date.now();
    step = Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
  }
  if (step < 0) throw new Error('TOTP time step cannot be negative');

  const key = base32Decode(secretBase32);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const binary =
    (((digest[offset] ?? 0) & 0x7f) << 24) |
    (((digest[offset + 1] ?? 0) & 0xff) << 16) |
    (((digest[offset + 2] ?? 0) & 0xff) << 8) |
    ((digest[offset + 3] ?? 0) & 0xff);
  const modulo = 10 ** digits;
  return String(binary % modulo).padStart(digits, '0');
}

function normalizeTotpCode(code: unknown): string {
  return String(code ?? '')
    .replace(/[\s-]+/g, '')
    .trim();
}

function codesEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

interface TotpMatch {
  step: number;
}

function matchTotpWindow(secretBase32: string, code: string, nowMs: number): TotpMatch | null {
  if (!/^\d{6,10}$/.test(code)) return null;
  const current = Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
  for (const delta of [0, -1, 1]) {
    const step = current + delta;
    if (step < 0) continue;
    const candidate = generateTotp(secretBase32, { timeStep: step, digits: code.length });
    if (codesEqual(candidate, code)) return { step };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Secret encryption at rest (AES-256-GCM)
// ---------------------------------------------------------------------------

let ephemeralProcessKey: Buffer | null = null;

function ephemeralKey(): Buffer {
  if (!ephemeralProcessKey) ephemeralProcessKey = randomBytes(32);
  return ephemeralProcessKey;
}

function deriveKey(keySecret: string): Buffer {
  const derived = hkdfSync('sha256', Buffer.from(keySecret, 'utf8'), HKDF_SALT, HKDF_INFO, 32);
  return Buffer.from(derived);
}

function encryptSecret(key: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(ENC_AAD);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_VERSION}.${iv.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

function decryptSecret(key: Buffer, encoded: string): string | null {
  const parts = encoded.split('.');
  if (parts.length !== 4 || parts[0] !== ENC_VERSION) return null;
  const [, ivPart, tagPart, cipherPart] = parts;
  if (!ivPart || !tagPart || !cipherPart) return null;
  try {
    const iv = Buffer.from(ivPart, 'base64url');
    const tag = Buffer.from(tagPart, 'base64url');
    const ciphertext = Buffer.from(cipherPart, 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(ENC_AAD);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Recovery codes (salted SHA-256, single use)
// ---------------------------------------------------------------------------

function generateRecoveryCode(): string {
  const bytes = randomBytes(RECOVERY_CODE_LENGTH);
  let raw = '';
  for (let i = 0; i < bytes.length; i += 1) {
    raw += RECOVERY_ALPHABET[(bytes[i] ?? 0) & 31];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function normalizeRecoveryCode(code: unknown): string {
  return String(code ?? '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
}

function hashRecoveryCode(normalized: string, saltHex?: string): string {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : randomBytes(16);
  const digest = createHash('sha256')
    .update('quantid-recovery-v1:', 'utf8')
    .update(salt)
    .update(normalized, 'utf8')
    .digest('hex');
  return `sha256$${salt.toString('hex')}$${digest}`;
}

function verifyRecoveryHash(normalized: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'sha256') return false;
  const saltHex = parts[1] ?? '';
  const expectedHex = parts[2] ?? '';
  if (!/^[0-9a-f]{32}$/.test(saltHex) || !/^[0-9a-f]{64}$/.test(expectedHex)) return false;
  const actual = hashRecoveryCode(normalized, saltHex).split('$')[2] ?? '';
  return codesEqual(actual, expectedHex);
}

// ---------------------------------------------------------------------------
// Pure TypeScript QR code (byte mode, EC level M, versions 1..16)
// ---------------------------------------------------------------------------

const QR_ALIGNMENT_POSITIONS: Record<number, readonly number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
  11: [6, 30, 54],
  12: [6, 32, 58],
  13: [6, 34, 62],
  14: [6, 26, 46, 66],
  15: [6, 26, 48, 70],
  16: [6, 26, 50, 74],
};

interface QrVersionSpec {
  /** Total codewords (data + error correction). */
  total: number;
  ecPerBlock: number;
  blocks: number;
}

const QR_VERSION_M: Record<number, QrVersionSpec> = {
  1: { total: 26, ecPerBlock: 10, blocks: 1 },
  2: { total: 44, ecPerBlock: 16, blocks: 1 },
  3: { total: 70, ecPerBlock: 26, blocks: 1 },
  4: { total: 100, ecPerBlock: 18, blocks: 2 },
  5: { total: 134, ecPerBlock: 24, blocks: 2 },
  6: { total: 172, ecPerBlock: 16, blocks: 4 },
  7: { total: 196, ecPerBlock: 18, blocks: 4 },
  8: { total: 242, ecPerBlock: 22, blocks: 4 },
  9: { total: 292, ecPerBlock: 22, blocks: 5 },
  10: { total: 346, ecPerBlock: 26, blocks: 5 },
  11: { total: 404, ecPerBlock: 30, blocks: 5 },
  12: { total: 466, ecPerBlock: 22, blocks: 8 },
  13: { total: 532, ecPerBlock: 22, blocks: 9 },
  14: { total: 581, ecPerBlock: 24, blocks: 9 },
  15: { total: 655, ecPerBlock: 24, blocks: 10 },
  16: { total: 733, ecPerBlock: 28, blocks: 10 },
};

const QR_MAX_VERSION = 16;

function qrDataCodewords(version: number): number {
  const spec = QR_VERSION_M[version];
  if (!spec) throw new Error(`Unsupported QR version ${version}`);
  return spec.total - spec.ecPerBlock * spec.blocks;
}

function qrCountBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

function qrGfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function qrReedSolomonDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      result[j] = qrGfMultiply(result[j] ?? 0, root);
      if (j + 1 < degree) result[j] = (result[j] ?? 0) ^ (result[j + 1] ?? 0);
    }
    root = qrGfMultiply(root, 0x02);
  }
  return result;
}

function qrReedSolomonRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (let i = 0; i < data.length; i += 1) {
    const factor = (data[i] ?? 0) ^ (result[0] ?? 0);
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let j = 0; j < result.length; j += 1) {
      result[j] = (result[j] ?? 0) ^ qrGfMultiply(divisor[j] ?? 0, factor);
    }
  }
  return result;
}

class QrBitBuffer {
  private readonly bits: number[] = [];

  get length(): number {
    return this.bits.length;
  }

  append(value: number, bitCount: number): void {
    for (let i = bitCount - 1; i >= 0; i -= 1) {
      this.bits.push((value >>> i) & 1);
    }
  }

  toCodewords(): Uint8Array {
    const out = new Uint8Array(Math.ceil(this.bits.length / 8));
    for (let i = 0; i < this.bits.length; i += 1) {
      if (this.bits[i]) out[i >>> 3] = (out[i >>> 3] ?? 0) | (1 << (7 - (i & 7)));
    }
    return out;
  }
}

function chooseQrVersion(byteLength: number): number {
  for (let version = 1; version <= QR_MAX_VERSION; version += 1) {
    const capacityBits = qrDataCodewords(version) * 8;
    const needed = 4 + qrCountBits(version) + byteLength * 8;
    if (needed <= capacityBits) return version;
  }
  throw new Error('QR payload is too large to encode');
}

function buildQrCodewords(bytes: Uint8Array): { version: number; codewords: Uint8Array } {
  const version = chooseQrVersion(bytes.length);
  const spec = QR_VERSION_M[version];
  if (!spec) throw new Error(`Unsupported QR version ${version}`);
  const totalData = qrDataCodewords(version);
  const capacityBits = totalData * 8;

  const buffer = new QrBitBuffer();
  buffer.append(0b0100, 4);
  buffer.append(bytes.length, qrCountBits(version));
  for (let i = 0; i < bytes.length; i += 1) buffer.append(bytes[i] ?? 0, 8);

  const terminator = Math.min(4, capacityBits - buffer.length);
  if (terminator > 0) buffer.append(0, terminator);
  const padToByte = (8 - (buffer.length % 8)) % 8;
  if (padToByte > 0) buffer.append(0, padToByte);

  const data = new Uint8Array(totalData);
  const encoded = buffer.toCodewords();
  data.set(encoded.subarray(0, Math.min(encoded.length, data.length)));
  let padIndex = encoded.length;
  let padByte = 0xec;
  while (padIndex < totalData) {
    data[padIndex] = padByte;
    padByte = padByte === 0xec ? 0x11 : 0xec;
    padIndex += 1;
  }

  // Split data into short blocks first, then long blocks (standard QR interleaving).
  const shortBlockLength = Math.floor(totalData / spec.blocks);
  const longBlockCount = totalData % spec.blocks;
  const shortBlockCount = spec.blocks - longBlockCount;
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  const divisor = qrReedSolomonDivisor(spec.ecPerBlock);
  let cursor = 0;
  for (let b = 0; b < spec.blocks; b += 1) {
    const blockLength = shortBlockLength + (b >= shortBlockCount ? 1 : 0);
    const block = data.subarray(cursor, cursor + blockLength);
    cursor += blockLength;
    dataBlocks.push(block);
    ecBlocks.push(qrReedSolomonRemainder(block, divisor));
  }

  const codewords = new Uint8Array(spec.total);
  let outIndex = 0;
  const maxBlockLength = shortBlockLength + (longBlockCount > 0 ? 1 : 0);
  for (let i = 0; i < maxBlockLength; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        codewords[outIndex] = block[i] ?? 0;
        outIndex += 1;
      }
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const block of ecBlocks) {
      codewords[outIndex] = block[i] ?? 0;
      outIndex += 1;
    }
  }
  return { version, codewords };
}

function qrMaskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function qrFormatBits(mask: number): number {
  // EC level M has format bits 00.
  const data = (0b00 << 3) | mask;
  let remainder = data;
  for (let i = 0; i < 10; i += 1) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  return ((data << 10) | remainder) ^ 0x5412;
}

function qrVersionBits(version: number): number {
  let remainder = version;
  for (let i = 0; i < 12; i += 1) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
  return (version << 12) | remainder;
}

function qrBit(value: number, index: number): boolean {
  return ((value >>> index) & 1) !== 0;
}

interface QrGrid {
  size: number;
  modules: Uint8Array;
  functions: Uint8Array;
}

function qrSetFunction(grid: QrGrid, x: number, y: number, dark: boolean): void {
  if (x < 0 || y < 0 || x >= grid.size || y >= grid.size) return;
  const index = y * grid.size + x;
  grid.modules[index] = dark ? 1 : 0;
  grid.functions[index] = 1;
}

function qrDrawFinder(grid: QrGrid, x0: number, y0: number): void {
  for (let dy = -1; dy <= 7; dy += 1) {
    for (let dx = -1; dx <= 7; dx += 1) {
      const inPattern = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
      const dark =
        inPattern &&
        (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4));
      qrSetFunction(grid, x0 + dx, y0 + dy, dark);
    }
  }
}

function qrDrawFormatBits(grid: QrGrid, mask: number): void {
  const bits = qrFormatBits(mask);
  const size = grid.size;
  for (let i = 0; i <= 5; i += 1) qrSetFunction(grid, 8, i, qrBit(bits, i));
  qrSetFunction(grid, 8, 7, qrBit(bits, 6));
  qrSetFunction(grid, 8, 8, qrBit(bits, 7));
  qrSetFunction(grid, 7, 8, qrBit(bits, 8));
  for (let i = 9; i < 15; i += 1) qrSetFunction(grid, 14 - i, 8, qrBit(bits, i));
  for (let i = 0; i < 8; i += 1) qrSetFunction(grid, size - 1 - i, 8, qrBit(bits, i));
  for (let i = 8; i < 15; i += 1) qrSetFunction(grid, 8, size - 15 + i, qrBit(bits, i));
  qrSetFunction(grid, 8, size - 8, true);
}

function qrDrawVersionBits(grid: QrGrid, version: number): void {
  if (version < 7) return;
  const bits = qrVersionBits(version);
  const size = grid.size;
  for (let i = 0; i < 18; i += 1) {
    const bit = qrBit(bits, i);
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    qrSetFunction(grid, a, b, bit);
    qrSetFunction(grid, b, a, bit);
  }
}

function qrDrawFunctionPatterns(grid: QrGrid, version: number): void {
  const size = grid.size;
  // Timing patterns.
  for (let i = 0; i < size; i += 1) {
    qrSetFunction(grid, 6, i, i % 2 === 0);
    qrSetFunction(grid, i, 6, i % 2 === 0);
  }
  // Finder patterns and separators.
  qrDrawFinder(grid, 0, 0);
  qrDrawFinder(grid, size - 7, 0);
  qrDrawFinder(grid, 0, size - 7);
  // Alignment patterns.
  const positions = QR_ALIGNMENT_POSITIONS[version] ?? [];
  const first = positions[0] ?? 0;
  const last = positions[positions.length - 1] ?? 0;
  for (const cx of positions) {
    for (const cy of positions) {
      if ((cx === first && cy === first) || (cx === first && cy === last) || (cx === last && cy === first)) {
        continue;
      }
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const dark = Math.max(Math.abs(dx), Math.abs(dy)) !== 1;
          qrSetFunction(grid, cx + dx, cy + dy, dark);
        }
      }
    }
  }
  // Reserve format areas (values are rewritten per mask) and mark the dark module.
  qrDrawFormatBits(grid, 0);
  qrDrawVersionBits(grid, version);
}

function qrPlaceData(grid: QrGrid, codewords: Uint8Array): void {
  const size = grid.size;
  const totalBits = codewords.length * 8;
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        const index = y * size + x;
        if (!grid.functions[index]) {
          let dark = false;
          if (bitIndex < totalBits) {
            dark = ((codewords[bitIndex >>> 3] ?? 0) >>> (7 - (bitIndex & 7)) & 1) !== 0;
          }
          bitIndex += 1;
          grid.modules[index] = dark ? 1 : 0;
        }
      }
    }
  }
}

function qrApplyMask(grid: QrGrid, mask: number): Uint8Array {
  const size = grid.size;
  const out = new Uint8Array(grid.modules);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const index = y * size + x;
      if (!grid.functions[index] && qrMaskBit(mask, x, y)) {
        out[index] = out[index] ? 0 : 1;
      }
    }
  }
  return out;
}

function qrPenalty(modules: Uint8Array, size: number): number {
  let penalty = 0;
  const get = (x: number, y: number): number => modules[y * size + x] ?? 0;

  // N1: runs of five or more same-colored modules.
  for (let y = 0; y < size; y += 1) {
    let runColor = -1;
    let runLength = 0;
    for (let x = 0; x < size; x += 1) {
      const color = get(x, y);
      if (color === runColor) {
        runLength += 1;
      } else {
        if (runLength >= 5) penalty += 3 + (runLength - 5);
        runColor = color;
        runLength = 1;
      }
    }
    if (runLength >= 5) penalty += 3 + (runLength - 5);
  }
  for (let x = 0; x < size; x += 1) {
    let runColor = -1;
    let runLength = 0;
    for (let y = 0; y < size; y += 1) {
      const color = get(x, y);
      if (color === runColor) {
        runLength += 1;
      } else {
        if (runLength >= 5) penalty += 3 + (runLength - 5);
        runColor = color;
        runLength = 1;
      }
    }
    if (runLength >= 5) penalty += 3 + (runLength - 5);
  }

  // N2: 2x2 blocks of the same color.
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const color = get(x, y);
      if (color === get(x + 1, y) && color === get(x, y + 1) && color === get(x + 1, y + 1)) {
        penalty += 3;
      }
    }
  }

  // N3: finder-like pattern 1:1:3:1:1 with four light modules on either side.
  const forward = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const backward = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const scan = (length: number, at: (i: number) => number): void => {
    for (let i = 0; i + 11 <= length; i += 1) {
      let matchForward = true;
      let matchBackward = true;
      for (let j = 0; j < 11; j += 1) {
        const value = at(i + j);
        if (value !== forward[j]) matchForward = false;
        if (value !== backward[j]) matchBackward = false;
        if (!matchForward && !matchBackward) break;
      }
      if (matchForward) penalty += 40;
      if (matchBackward) penalty += 40;
    }
  };
  for (let y = 0; y < size; y += 1) scan(size, (i) => get(i, y));
  for (let x = 0; x < size; x += 1) scan(size, (i) => get(x, i));

  // N4: balance of dark and light modules.
  let dark = 0;
  for (let i = 0; i < modules.length; i += 1) dark += modules[i] ? 1 : 0;
  const total = size * size;
  penalty += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
  return penalty;
}

function buildQrMatrix(text: string): { size: number; modules: Uint8Array } {
  const bytes = Buffer.from(text, 'utf8');
  const { version, codewords } = buildQrCodewords(bytes);
  const size = version * 4 + 17;
  const base: QrGrid = {
    size,
    modules: new Uint8Array(size * size),
    functions: new Uint8Array(size * size),
  };
  qrDrawFunctionPatterns(base, version);
  qrPlaceData(base, codewords);

  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestModules: Uint8Array | null = null;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate: QrGrid = {
      size,
      modules: qrApplyMask(base, mask),
      functions: base.functions,
    };
    qrDrawFormatBits(candidate, mask);
    const score = qrPenalty(candidate.modules, size);
    if (score < bestPenalty) {
      bestPenalty = score;
      bestMask = mask;
      bestModules = candidate.modules;
    }
  }
  const finalGrid: QrGrid = {
    size,
    modules: bestModules ?? base.modules,
    functions: base.functions,
  };
  qrDrawFormatBits(finalGrid, bestMask);
  return { size, modules: finalGrid.modules };
}

export function generateTotpQrSvg(otpauthUri: string): string {
  if (typeof otpauthUri !== 'string' || otpauthUri.length === 0) {
    throw new Error('otpauth URI is required to generate a QR code');
  }
  const { size, modules } = buildQrMatrix(otpauthUri);
  const border = 4;
  const dimension = size + border * 2;
  const segments: string[] = [];
  for (let y = 0; y < size; y += 1) {
    let x = 0;
    while (x < size) {
      if (modules[y * size + x]) {
        let run = 1;
        while (x + run < size && modules[y * size + x + run]) run += 1;
        segments.push(`M${x + border} ${y + border}h${run}v1h-${run}z`);
        x += run;
      } else {
        x += 1;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dimension} ${dimension}" width="${dimension}" height="${dimension}" role="img" aria-label="QR code for QuantID authenticator enrollment" shape-rendering="crispEdges"><rect width="${dimension}" height="${dimension}" fill="#FFFFFF"/><path d="${segments.join('')}" fill="#000000"/></svg>`;
}

// ---------------------------------------------------------------------------
// TotpStore
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

const TOTP_SCHEMA = `
CREATE TABLE IF NOT EXISTS quantid_totp (
  account_id TEXT PRIMARY KEY,
  enc_secret TEXT,
  pending_enc_secret TEXT,
  enabled_at INTEGER,
  last_used_step INTEGER NOT NULL DEFAULT -1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS quantid_recovery_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_quantid_recovery_codes_account ON quantid_recovery_codes (account_id);
`;

const str = (value: unknown): string => (typeof value === 'string' ? value : String(value ?? ''));
const num = (value: unknown): number => (typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : Number(value ?? 0));

function validateAccountId(accountId: string): string {
  if (typeof accountId !== 'string' || accountId.length === 0) {
    throw new Error('Account id is required');
  }
  return accountId;
}

export class TotpStore {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly key: Buffer;
  private readonly now: () => number;
  private readonly issuerName: string;

  constructor(options: TotpStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.issuerName = options.issuerName?.trim() || 'QuantID';

    const keySecret = options.keySecret;
    if (typeof keySecret === 'string' && keySecret.length > 0) {
      this.key = deriveKey(keySecret);
    } else {
      // An ephemeral per-process key is only safe when secrets are not persisted to a file.
      const opensFileDb = !options.db && typeof options.dbPath === 'string' && options.dbPath !== ':memory:';
      if (opensFileDb) {
        throw new Error('TotpStore requires keySecret to persist TOTP secrets to a database file');
      }
      this.key = ephemeralKey();
    }

    if (options.db) {
      this.db = options.db;
      this.ownsDb = false;
    } else {
      const dbPath = options.dbPath ?? ':memory:';
      this.db = new DatabaseSync(dbPath);
      this.ownsDb = true;
      if (dbPath !== ':memory:') {
        this.db.exec('PRAGMA busy_timeout = 5000;');
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA synchronous = NORMAL;');
      }
    }
    this.db.exec(TOTP_SCHEMA);
  }

  close(): void {
    if (this.ownsDb) {
      try {
        this.db.close();
      } catch {
        // already closed
      }
    }
  }

  private getTotpRow(accountId: string): Row | undefined {
    return this.db
      .prepare('SELECT account_id, enc_secret, pending_enc_secret, enabled_at, last_used_step FROM quantid_totp WHERE account_id = ?')
      .get(accountId) as Row | undefined;
  }

  private decryptActiveSecret(row: Row | undefined): string | null {
    if (!row || row['enabled_at'] === null || row['enabled_at'] === undefined) return null;
    const enc = row['enc_secret'];
    if (typeof enc !== 'string' || !enc) return null;
    return decryptSecret(this.key, enc);
  }

  isEnabled(accountId: string): boolean {
    if (!accountId) return false;
    const row = this.getTotpRow(accountId);
    return Boolean(row && row['enabled_at'] !== null && row['enabled_at'] !== undefined && typeof row['enc_secret'] === 'string' && row['enc_secret']);
  }

  beginEnrollment(accountId: string, email: string): { secret: string; otpauthUri: string; qrSvg: string } {
    validateAccountId(accountId);
    if (typeof email !== 'string' || email.trim().length === 0) {
      throw new Error('Email is required to begin authenticator enrollment');
    }
    const secret = base32Encode(randomBytes(SECRET_BYTES));
    const issuer = this.issuerName;
    const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(email.trim())}`;
    const otpauthUri = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
    const qrSvg = generateTotpQrSvg(otpauthUri);
    const encrypted = encryptSecret(this.key, secret);
    const timestamp = this.now();
    this.db
      .prepare(
        `INSERT INTO quantid_totp (account_id, enc_secret, pending_enc_secret, enabled_at, last_used_step, created_at, updated_at)
         VALUES (?, NULL, ?, NULL, -1, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
           pending_enc_secret = excluded.pending_enc_secret,
           updated_at = excluded.updated_at`,
      )
      .run(accountId, encrypted, timestamp, timestamp);
    return { secret, otpauthUri, qrSvg };
  }

  confirmEnrollment(accountId: string, code: string): { ok: true; recoveryCodes: string[] } | { ok: false; error: string } {
    if (!accountId) return { ok: false, error: 'Account id is required' };
    const row = this.getTotpRow(accountId);
    const pending = row?.['pending_enc_secret'];
    if (typeof pending !== 'string' || !pending) {
      return { ok: false, error: 'No pending authenticator enrollment' };
    }
    const secret = decryptSecret(this.key, pending);
    if (!secret) {
      return { ok: false, error: 'Pending authenticator enrollment could not be read' };
    }
    const normalized = normalizeTotpCode(code);
    const matched = matchTotpWindow(secret, normalized, this.now());
    if (!matched) {
      return { ok: false, error: 'Invalid authenticator code' };
    }

    const plaintextCodes = Array.from({ length: RECOVERY_CODE_COUNT }, () => generateRecoveryCode());
    const hashes = plaintextCodes.map((plain) => hashRecoveryCode(normalizeRecoveryCode(plain)));
    const timestamp = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.getTotpRow(accountId);
      if (!current || current['pending_enc_secret'] !== pending) {
        this.db.exec('ROLLBACK');
        return { ok: false, error: 'No pending authenticator enrollment' };
      }
      this.db
        .prepare(
          `UPDATE quantid_totp
           SET enc_secret = pending_enc_secret,
               pending_enc_secret = NULL,
               enabled_at = ?,
               last_used_step = ?,
               updated_at = ?
           WHERE account_id = ?`,
        )
        .run(timestamp, matched.step, timestamp, accountId);
      this.db.prepare('DELETE FROM quantid_recovery_codes WHERE account_id = ?').run(accountId);
      const insert = this.db.prepare('INSERT INTO quantid_recovery_codes (account_id, code_hash, used_at) VALUES (?, ?, NULL)');
      for (const hash of hashes) insert.run(accountId, hash);
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
    return { ok: true, recoveryCodes: plaintextCodes };
  }

  verifyCode(accountId: string, code: string): boolean {
    if (!accountId) return false;
    const row = this.getTotpRow(accountId);
    const secret = this.decryptActiveSecret(row);
    if (!secret) return false;
    const normalized = normalizeTotpCode(code);
    if (!/^\d{6,10}$/.test(normalized)) return false;
    const matched = matchTotpWindow(secret, normalized, this.now());
    if (!matched) return false;
    // Atomic replay guard: only advance when the matched step is newer than every used step.
    const result = this.db
      .prepare(
        `UPDATE quantid_totp
         SET last_used_step = ?, updated_at = ?
         WHERE account_id = ? AND enabled_at IS NOT NULL AND enc_secret IS NOT NULL AND last_used_step < ?`,
      )
      .run(matched.step, this.now(), accountId, matched.step);
    return Number(result.changes) > 0;
  }

  verifyRecoveryCode(accountId: string, code: string): boolean {
    if (!accountId) return false;
    if (!this.isEnabled(accountId)) return false;
    const normalized = normalizeRecoveryCode(code);
    if (normalized.length !== RECOVERY_CODE_LENGTH) return false;
    const rows = this.db
      .prepare('SELECT id, code_hash FROM quantid_recovery_codes WHERE account_id = ? AND used_at IS NULL')
      .all(accountId) as Row[];
    for (const row of rows) {
      const hash = typeof row['code_hash'] === 'string' ? row['code_hash'] : '';
      if (!verifyRecoveryHash(normalized, hash)) continue;
      const result = this.db
        .prepare('UPDATE quantid_recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL')
        .run(this.now(), num(row['id']));
      return Number(result.changes) > 0;
    }
    return false;
  }

  disable(accountId: string): boolean {
    if (!accountId) return false;
    const row = this.getTotpRow(accountId);
    if (!row) return false;
    const wasEnabled = Boolean(row['enabled_at'] !== null && row['enabled_at'] !== undefined && row['enc_secret']);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM quantid_recovery_codes WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM quantid_totp WHERE account_id = ?').run(accountId);
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
    return wasEnabled;
  }

  /**
   * Generates a fresh set of single-use recovery codes for an enabled account, invalidating
   * every previous code. Returns `[]` when authenticator 2FA is not enabled.
   */
  regenerateRecoveryCodes(accountId: string): string[] {
    if (!accountId) return [];
    if (!this.isEnabled(accountId)) return [];
    const plaintextCodes = Array.from({ length: RECOVERY_CODE_COUNT }, () => generateRecoveryCode());
    const hashes = plaintextCodes.map((plain) => hashRecoveryCode(normalizeRecoveryCode(plain)));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.isEnabled(accountId)) {
        this.db.exec('ROLLBACK');
        return [];
      }
      this.db.prepare('DELETE FROM quantid_recovery_codes WHERE account_id = ?').run(accountId);
      const insert = this.db.prepare('INSERT INTO quantid_recovery_codes (account_id, code_hash, used_at) VALUES (?, ?, NULL)');
      for (const hash of hashes) insert.run(accountId, hash);
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
    return plaintextCodes;
  }

  remainingRecoveryCodes(accountId: string): number {
    if (!accountId) return 0;
    const row = this.db
      .prepare('SELECT COUNT(*) AS remaining FROM quantid_recovery_codes WHERE account_id = ? AND used_at IS NULL')
      .get(accountId) as Row | undefined;
    return row ? num(row['remaining']) : 0;
  }
}
