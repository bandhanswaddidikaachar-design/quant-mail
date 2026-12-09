/**
 * Signing keys for Quant ID. One EC P-256 (ES256) key, stored encrypted at rest:
 * AES-256-GCM with a key derived from QUANTID_KEY_SECRET by HKDF-SHA256, kid as AAD.
 * Without a key secret (dev mode only) the key is generated per process and not stored.
 */
import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

type Row = Record<string, unknown>;

export interface QuantIdPrivateJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  d: string;
  kid: string;
  alg: 'ES256';
  use: 'sig';
}

const HKDF_SALT = Buffer.from('quant-id/jwks/salt/v1', 'utf8');
const HKDF_INFO = Buffer.from('quant-id/jwks/v1', 'utf8');
const FORMAT_VERSION = 'v1';

function deriveKey(secret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'utf8'), HKDF_SALT, HKDF_INFO, 32));
}

/** RFC 7638 thumbprint, the same kid oidc-provider would compute. */
export function jwkThumbprint(jwk: { crv: string; kty: string; x: string; y: string }): string {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return createHash('sha256').update(canonical).digest('base64url');
}

export function generateSigningJwk(): QuantIdPrivateJwk {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' }) as { x?: string; y?: string; d?: string };
  if (!jwk.x || !jwk.y || !jwk.d) throw new Error('Quant ID could not export the generated signing key');
  const base = { kty: 'EC' as const, crv: 'P-256' as const, x: jwk.x, y: jwk.y };
  return { ...base, d: jwk.d, kid: jwkThumbprint(base), alg: 'ES256', use: 'sig' };
}

export function encryptJwk(jwk: QuantIdPrivateJwk, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(secret), iv);
  cipher.setAAD(Buffer.from(jwk.kid, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(jwk), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [FORMAT_VERSION, iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join('.');
}

export function decryptJwk(blob: string, kid: string, secret: string): QuantIdPrivateJwk {
  const parts = blob.split('.');
  const [version, ivPart, tagPart, ctPart] = parts;
  if (parts.length !== 4 || version !== FORMAT_VERSION || !ivPart || !tagPart || !ctPart) {
    throw new Error(`Quant ID signing key ${kid} has an unknown storage format`);
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(secret), Buffer.from(ivPart, 'base64url'));
    decipher.setAAD(Buffer.from(kid, 'utf8'));
    decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
    const plain = Buffer.concat([decipher.update(Buffer.from(ctPart, 'base64url')), decipher.final()]);
    const jwk = JSON.parse(plain.toString('utf8')) as QuantIdPrivateJwk;
    if (jwk.kid !== kid) throw new Error('kid mismatch');
    return jwk;
  } catch {
    throw new Error(
      `Quant ID signing key ${kid} could not be decrypted; QUANTID_KEY_SECRET does not match the key store`,
    );
  }
}

/**
 * Load the stored signing keys (newest first), creating one when the store is empty.
 * With `secret === null` returns a fresh in-memory key and touches nothing.
 */
export function loadOrCreateSigningKeys(db: DatabaseSync, secret: string | null): QuantIdPrivateJwk[] {
  if (secret === null) return [generateSigningJwk()];

  db.exec(`
    CREATE TABLE IF NOT EXISTS quantid_keys (
      kid TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      jwk_enc TEXT NOT NULL
    );
  `);
  const select = db.prepare('SELECT kid, jwk_enc FROM quantid_keys ORDER BY created_at DESC, kid ASC');
  let rows = select.all() as Row[];
  if (rows.length === 0) {
    const jwk = generateSigningJwk();
    // Another process may have created a key at the same moment; keep whichever is stored.
    db.prepare('INSERT OR IGNORE INTO quantid_keys (kid, created_at, jwk_enc) VALUES (?, ?, ?)').run(
      jwk.kid,
      Date.now(),
      encryptJwk(jwk, secret),
    );
    rows = select.all() as Row[];
  }
  return rows.map((row) => decryptJwk(String(row['jwk_enc']), String(row['kid']), secret));
}
