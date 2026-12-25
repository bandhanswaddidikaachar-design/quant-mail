/** QuantDrive R2 configuration and presigning wrapper. */
import { presignSigV4, encodeS3Path, type SigV4PresignResult } from './sigv4.js';

export const DEFAULT_DRIVE_BUCKET = 'quantmail-drive';
export const DRIVE_PRESIGN_TTL_SECONDS = 15 * 60;
/** Downloads are short-lived: anyone holding the URL can read the object. */
export const DRIVE_DOWNLOAD_PRESIGN_TTL_SECONDS = 5 * 60;
/**
 * A pending reservation can only receive its PUT while the 15 minute upload URL is valid. It is
 * considered abandoned one full extra TTL later, so a PUT that finished just before expiry can still
 * be completed.
 */
export const DRIVE_PENDING_EXPIRY_MS = (DRIVE_PRESIGN_TTL_SECONDS + DRIVE_PRESIGN_TTL_SECONDS) * 1000;
/** A `complete` call holds a claim this long; the reaper skips claimed rows. Must exceed the HEAD timeout. */
export const DRIVE_CLAIM_TTL_MS = 2 * 60 * 1000;
export const DRIVE_HEAD_TIMEOUT_MS = 15 * 1000;
/** Orphan tombstones are retried this many times, then left for a manual or lifecycle cleanup. */
export const DRIVE_ORPHAN_MAX_ATTEMPTS = 10;
export const DEFAULT_QUOTA_LIMIT_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB
export const R2_REGION = 'auto';

export interface DriveConfig {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /** Optional quota override; defaults to 5 GB. */
  defaultLimitBytes?: number;
}

export interface DriveEnv {
  QUANTDRIVE_R2_ACCOUNT_ID?: string;
  QUANTDRIVE_R2_ACCESS_KEY_ID?: string;
  QUANTDRIVE_R2_SECRET_ACCESS_KEY?: string;
  QUANTDRIVE_R2_BUCKET?: string;
  [key: string]: string | undefined;
}

/** Returns config when all required env vars are present, otherwise null (503 DRIVE_DISABLED). */
export function readDriveConfig(env: DriveEnv = process.env): DriveConfig | null {
  const accountId = env['QUANTDRIVE_R2_ACCOUNT_ID']?.trim() ?? '';
  const accessKeyId = env['QUANTDRIVE_R2_ACCESS_KEY_ID']?.trim() ?? '';
  const secretAccessKey = env['QUANTDRIVE_R2_SECRET_ACCESS_KEY']?.trim() ?? '';
  if (!accountId || !accessKeyId || !secretAccessKey) return null;
  const bucket = env['QUANTDRIVE_R2_BUCKET']?.trim() || DEFAULT_DRIVE_BUCKET;
  return { accountId, accessKeyId, secretAccessKey, bucket };
}

/**
 * Optional dev-only endpoint override (QUANTDRIVE_R2_ENDPOINT). Accepted only for https://, or for
 * http:// on the loopback host (127.0.0.1 / localhost), so an override can never send signed
 * requests to a plain-HTTP remote host. Anything else is ignored and the production host is used.
 */
export function r2EndpointOverride(env: DriveEnv = process.env): URL | null {
  const raw = env['QUANTDRIVE_R2_ENDPOINT']?.trim() ?? '';
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  const allowed = url.protocol === 'https:' || (url.protocol === 'http:' && loopback);
  return allowed ? url : null;
}

/**
 * Signing host for R2 requests. The override changes only the host; the path stays path-style
 * (/<bucket>/<key>), which is what MinIO and other S3-compatible stores expect.
 */
export function r2Host(config: Pick<DriveConfig, 'accountId'>, env: DriveEnv = process.env): string {
  const override = r2EndpointOverride(env);
  if (override) return override.host;
  return `${config.accountId}.r2.cloudflarestorage.com`;
}

/** Object key is always `<ownerId>/<fileId>`; no user-supplied filename ever appears in the key. */
export function driveObjectKey(ownerId: string, fileId: string): string {
  return `${ownerId}/${fileId}`;
}

/**
 * Key for a version uploaded through a multipart session: `<ownerId>/<fileId>/<sessionId>`. Each
 * version gets its own key, so a new or retried upload can never overwrite the bytes of an existing
 * version. The legacy `<ownerId>/<fileId>` key stays the object of version 1 for older files.
 */
export function driveSessionObjectKey(ownerId: string, fileId: string, sessionId: string): string {
  return `${ownerId}/${fileId}/${sessionId}`;
}

export interface PresignR2Options {
  method: 'GET' | 'PUT' | 'HEAD' | 'DELETE' | 'POST';
  key: string;
  ttlSeconds?: number;
  now?: Date;
  headers?: Record<string, string>;
  extraQuery?: Record<string, string>;
}

export function presignR2(config: DriveConfig, opts: PresignR2Options): SigV4PresignResult {
  const override = r2EndpointOverride(process.env);
  const host = r2Host(config, process.env);
  const scheme = override?.protocol === 'http:' ? 'http' : 'https';
  const canonicalUri = `/${encodeS3Path(config.bucket)}/${encodeS3Path(opts.key)}`;
  return presignSigV4({
    method: opts.method,
    host,
    scheme,
    canonicalUri,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    region: R2_REGION,
    service: 's3',
    expiresInSeconds: opts.ttlSeconds ?? DRIVE_PRESIGN_TTL_SECONDS,
    now: opts.now,
    headers: opts.headers,
    extraQuery: opts.extraQuery,
  });
}
