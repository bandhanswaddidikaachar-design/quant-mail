/**
 * QuantDrive REST routes: /v1/drive/*
 *
 * First slice: presigned upload, complete, list (keyset paging), download and delete for the
 * authenticated owner's own files. Metadata lives in a separate drive.sqlite database; blobs live
 * in Cloudflare R2, addressed by opaque `<ownerId>/<fileId>` keys (never filenames).
 */
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { RouteError, badRequest, decodeSegment, domainDbPath, notFound, type DomainRoutes, type RouteContext } from '../route-context.js';
import {
  DRIVE_CLAIM_TTL_MS,
  DRIVE_DOWNLOAD_PRESIGN_TTL_SECONDS,
  DRIVE_HEAD_TIMEOUT_MS,
  DRIVE_ORPHAN_MAX_ATTEMPTS,
  DRIVE_PENDING_EXPIRY_MS,
  DRIVE_PRESIGN_TTL_SECONDS,
  driveObjectKey,
  presignR2,
  readDriveConfig,
  type DriveConfig,
  type DriveEnv,
} from './drive-config.js';
import { awsUriEncode } from './sigv4.js';
import { DriveStore, type DriveFileRecord, type DriveQuotaUsage } from './drive-store.js';

export interface RegisterDriveRoutesOptions {
  /** Path to drive.sqlite. Defaults to drive.sqlite next to the mail DB / data dir. */
  dbPath?: string;
  /** Data directory override (QUANTMAIL_DATA_DIR). */
  dataDir?: string;
  /** Mail DB path used to locate drive.sqlite when dbPath/dataDir are absent. */
  mailDbPath?: string;
  /** Explicit R2 config (tests). When omitted, read from env. */
  config?: DriveConfig | null;
  /** Environment source (tests). Defaults to process.env. */
  env?: DriveEnv;
  /** Fetch implementation for the presigned HEAD/delete verification. Defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
  /** Background cleanup period in ms (default 10 minutes). 0 disables the timer; runCleanup() still works. */
  cleanupIntervalMs?: number;
  /** Age after which a pending reservation counts as abandoned (default 30 minutes). */
  pendingExpiryMs?: number;
}

export interface DriveCleanupResult {
  /** Pending reservations released (bytes returned to quota). */
  released: number;
  /** Orphan objects deleted from R2 (or confirmed already gone). */
  orphansDeleted: number;
  /** Tombstones dropped without deleting anything because a file row owns the key. */
  orphansSkipped: number;
  /** Orphan deletes that failed and were counted as an attempt. */
  orphansFailed: number;
}

export interface DriveRoutes extends DomainRoutes {
  /** Underlying metadata store (closed via close()). */
  store: DriveStore;
  /** Resolves the active R2 config, or null when Drive is disabled (503 DRIVE_DISABLED). */
  config: () => DriveConfig | null;
  /**
   * Releases expired pending reservations and retries orphan object deletes. Safe to call at any time.
   * Does nothing (and makes no R2 call) when Drive is disabled.
   */
  runCleanup(): Promise<DriveCleanupResult>;
}

const MAX_NAME_LENGTH = 255;
const MAX_MIME_LENGTH = 255;
const MAX_SINGLE_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024; // R2/S3 single-PUT ceiling
const MAX_CURSOR_LENGTH = 1024;

function driveDisabled(): RouteError {
  return new RouteError('DRIVE_DISABLED', 503, 'Drive storage is not configured');
}

function methodNotAllowed(allow: string): RouteError {
  return new RouteError('METHOD_NOT_ALLOWED', 405, `Method not allowed; use ${allow}`);
}

function safeOwnerId(ownerId: string): string {
  const id = (ownerId ?? '').trim();
  if (!id || id.includes('/') || id.includes('\\') || /[\u0000-\u001f\u007f]/.test(id) || id.length > 256) {
    throw new RouteError('INVALID_OWNER', 400, 'Invalid owner id');
  }
  return id;
}

function parseName(raw: unknown): string {
  if (typeof raw !== 'string') throw badRequest('name must be a string', 'INVALID_NAME');
  const name = raw.trim();
  if (!name) throw badRequest('name is required', 'INVALID_NAME');
  if (name.length > MAX_NAME_LENGTH) throw badRequest('name is too long', 'INVALID_NAME');
  if (/[\u0000-\u001f\u007f/\\]/.test(name)) throw badRequest('name contains forbidden characters', 'INVALID_NAME');
  return name;
}

function parseSize(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) throw badRequest('size must be an integer number of bytes', 'INVALID_SIZE');
  if (raw < 0) throw badRequest('size must not be negative', 'INVALID_SIZE');
  if (raw > MAX_SINGLE_UPLOAD_BYTES) throw badRequest('size exceeds the maximum single upload size', 'INVALID_SIZE');
  return raw;
}

function parseMime(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return 'application/octet-stream';
  if (typeof raw !== 'string') throw badRequest('mime must be a string', 'INVALID_MIME');
  const mime = raw.trim().toLowerCase();
  if (!mime || mime.length > MAX_MIME_LENGTH || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime)) {
    throw badRequest('mime must be a valid media type', 'INVALID_MIME');
  }
  return mime;
}

function publicFile(file: DriveFileRecord) {
  return {
    id: file.id,
    name: file.name,
    size: file.size,
    mime: file.mime,
    status: file.status,
    createdAt: file.createdAt,
    parentId: file.parentId,
  };
}

function encodeCursor(cursor: { createdAt: string; id: string }): string {
  return Buffer.from(JSON.stringify({ c: cursor.createdAt, i: cursor.id }), 'utf8').toString('base64url');
}

function decodeCursor(raw: string | null): { createdAt: string; id: string } | null {
  if (raw === null || raw === '') return null;
  if (raw.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw)) throw badRequest('Invalid cursor', 'INVALID_CURSOR');
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') throw new Error('bad cursor');
    const { c, i } = parsed as { c?: unknown; i?: unknown };
    if (typeof c !== 'string' || typeof i !== 'string' || !c || !i) throw new Error('bad cursor');
    return { createdAt: c, id: i };
  } catch {
    throw badRequest('Invalid cursor', 'INVALID_CURSOR');
  }
}

function parseLimit(raw: string | null): number {
  if (raw === null || raw === '') return 50;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) throw badRequest('limit must be a positive integer', 'INVALID_LIMIT');
  return Math.max(1, Math.min(200, n));
}

function newFileId(): string {
  return randomBytes(16).toString('hex');
}

/**
 * Content-Disposition value for a presigned GET (RFC 6266 + RFC 5987): a sanitized ASCII fallback
 * plus a percent-encoded UTF-8 filename*. Control characters (incl. CR/LF), quotes, backslashes and
 * semicolons never reach the header, so a hostile name cannot inject headers or parameters.
 */
export function attachmentDisposition(name: string): string {
  const fallback =
    name
      .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '')
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\;%]/g, '_')
      .trim()
      .slice(0, 200) || 'download';
  const encoded = awsUriEncode(name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ''));
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded || 'download'}`;
}

/**
 * Registers the QuantDrive routes. Mount with one line in server.ts's domainRoutes list:
 *   const driveRoutes = registerDriveRoutes({ mailDbPath: dbPath, dataDir: domainDataDir });
 * and append `driveRoutes` to `domainRoutes` (it closes its own store).
 */
export function registerDriveRoutes(ctx: RegisterDriveRoutesOptions = {}): DriveRoutes {
  const env = ctx.env ?? process.env;
  let explicitConfig: DriveConfig | null | undefined = ctx.config;
  const resolveConfig = (): DriveConfig | null => {
    if (explicitConfig !== undefined) return explicitConfig;
    explicitConfig = readDriveConfig(env);
    return explicitConfig;
  };

  const dbPath =
    ctx.dbPath ?? domainDbPath('drive.sqlite', ctx.mailDbPath ?? env['QUANTMAIL_DB_PATH'], ctx.dataDir ?? env['QUANTMAIL_DATA_DIR'], join, dirname);
  const store = new DriveStore(dbPath, { defaultLimitBytes: resolveConfig()?.defaultLimitBytes });
  const fetchImpl: typeof fetch = ctx.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const now = ctx.now ?? (() => new Date());
  const pendingExpiryMs = Math.max(DRIVE_PRESIGN_TTL_SECONDS * 1000, ctx.pendingExpiryMs ?? DRIVE_PENDING_EXPIRY_MS);

  const isDrivePath = (pathname: string): boolean => pathname === '/v1/drive' || pathname.startsWith('/v1/drive/');

  const requireConfig = (): DriveConfig => {
    const config = resolveConfig();
    if (!config) throw driveDisabled();
    return config;
  };

  const createUpload = async (reqCtx: RouteContext, ownerId: string, config: DriveConfig): Promise<void> => {
    const body = await reqCtx.readJson();
    const name = parseName(body['name']);
    const size = parseSize(body['size']);
    const mime = parseMime(body['mime']);
    let parentId: string | null = null;
    if (body['parentId'] !== undefined && body['parentId'] !== null) {
      if (typeof body['parentId'] !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(body['parentId'])) {
        throw badRequest('parentId must be a valid file id', 'INVALID_PARENT');
      }
      parentId = body['parentId'];
    }

    const id = newFileId();
    const createdAt = now().toISOString();
    // Free this owner's abandoned reservations first so a stale upload cannot cause a false 413.
    // DB-only: the matching R2 deletes are left to runCleanup().
    store.releaseExpired({ ownerId, nowMs: now().getTime(), pendingTtlMs: pendingExpiryMs, claimTtlMs: DRIVE_CLAIM_TTL_MS });
    const { file, quota } = store.reserveUpload({ id, ownerId, name, size, mime, parentId, createdAt });
    const key = driveObjectKey(ownerId, id);
    // Both headers are signed: R2 rejects a PUT whose length or type differs from what was reserved.
    const headers = { 'content-length': String(size), 'content-type': mime };
    const presigned = presignR2(config, { method: 'PUT', key, ttlSeconds: DRIVE_PRESIGN_TTL_SECONDS, now: now(), headers });

    reqCtx.sendJson(201, {
      upload: {
        id: file.id,
        key,
        name: file.name,
        size: file.size,
        mime: file.mime,
        status: file.status,
        createdAt: file.createdAt,
      },
      uploadId: file.id,
      method: 'PUT',
      url: presigned.url,
      headers: { 'Content-Length': headers['content-length'], 'Content-Type': headers['content-type'] },
      expiresAt: presigned.expiresAt.toISOString(),
      quota,
    });
  };

  const completeUpload = async (reqCtx: RouteContext, ownerId: string, config: DriveConfig, id: string): Promise<void> => {
    // The claim keeps the reaper away while the object is being verified.
    const file = store.claimUpload(ownerId, id, now().toISOString());
    if (!file) throw notFound('Upload not found', 'UPLOAD_NOT_FOUND');
    if (file.status === 'ready') {
      reqCtx.sendJson(200, { file: publicFile(file), quota: store.getQuota(ownerId) });
      return;
    }
    try {
      await verifyAndComplete(reqCtx, ownerId, config, file);
    } finally {
      store.releaseClaim(file.id);
    }
  };

  const verifyAndComplete = async (reqCtx: RouteContext, ownerId: string, config: DriveConfig, file: DriveFileRecord): Promise<void> => {
    const key = driveObjectKey(ownerId, file.id);
    const headUrl = presignR2(config, { method: 'HEAD', key, ttlSeconds: DRIVE_PRESIGN_TTL_SECONDS, now: now() }).url;
    let res: Response;
    try {
      res = await fetchImpl(headUrl, { method: 'HEAD', signal: AbortSignal.timeout(DRIVE_HEAD_TIMEOUT_MS) });
    } catch {
      throw new RouteError('STORAGE_UNREACHABLE', 502, 'Could not verify the uploaded object');
    }
    if (res.status === 404) {
      throw conflictLike('UPLOAD_NOT_FOUND', 409, 'Uploaded object was not found in storage');
    }
    if (!res.ok) {
      throw conflictLike('STORAGE_ERROR', 502, `Storage verification failed with status ${res.status}`);
    }

    const rawLength = res.headers.get('content-length');
    const remoteSize = rawLength === null ? NaN : Number(rawLength);
    if (!Number.isFinite(remoteSize) || remoteSize !== file.size) {
      // Release the reservation and drop the pending row so the user can retry cleanly. The stored
      // object has the wrong size and belongs to no file, so tombstone it and try to remove it.
      store.deleteFile(ownerId, file.id);
      await removeObject(config, ownerId, key, 'size_mismatch');
      throw conflictLike('SIZE_MISMATCH', 409, 'Uploaded object size does not match the reserved size');
    }

    const { file: ready, quota } = store.completeUpload(ownerId, file.id);
    reqCtx.sendJson(200, { file: publicFile(ready), quota });
  };

  const conflictLike = (code: string, status: number, message: string): RouteError => new RouteError(code, status, message);

  /** Presigned DELETE for one object key. True when R2 confirms the object is gone (2xx or 404). */
  const deleteObjectKey = async (config: DriveConfig, key: string): Promise<boolean> => {
    try {
      const delUrl = presignR2(config, { method: 'DELETE', key, ttlSeconds: DRIVE_PRESIGN_TTL_SECONDS, now: now() }).url;
      const res = await fetchImpl(delUrl, { method: 'DELETE', signal: AbortSignal.timeout(DRIVE_HEAD_TIMEOUT_MS) });
      return res.ok || res.status === 404;
    } catch {
      return false;
    }
  };

  /**
   * Deletes an object from R2 with a presigned DELETE. A tombstone is written first and cleared only
   * on success, so a failed or crashed delete leaves a record for a later reaper.
   */
  const removeObject = async (config: DriveConfig, ownerId: string, key: string, reason: string): Promise<void> => {
    store.recordOrphan({ key, ownerId, reason, createdAt: now().toISOString() });
    if (await deleteObjectKey(config, key)) store.clearOrphan(key);
  };

  let cleaning: Promise<DriveCleanupResult> | null = null;
  const cleanupOnce = async (): Promise<DriveCleanupResult> => {
    const result: DriveCleanupResult = { released: 0, orphansDeleted: 0, orphansSkipped: 0, orphansFailed: 0 };
    const config = resolveConfig();
    if (!config) return result;
    const released = store.releaseExpired({ nowMs: now().getTime(), pendingTtlMs: pendingExpiryMs, claimTtlMs: DRIVE_CLAIM_TTL_MS });
    result.released = released.length;
    for (const orphan of store.listRetryableOrphans(50, DRIVE_ORPHAN_MAX_ATTEMPTS)) {
      const slash = orphan.key.indexOf('/');
      const keyOwner = slash > 0 ? orphan.key.slice(0, slash) : '';
      const keyFile = slash > 0 ? orphan.key.slice(slash + 1) : '';
      // Only delete keys we can fully account for: `<owner>/<fileId>` matching the tombstone owner.
      if (!keyOwner || !keyFile || keyOwner !== orphan.ownerId || keyFile.includes('/')) {
        store.bumpOrphan(orphan.key);
        result.orphansFailed++;
        continue;
      }
      // A live row (pending or ready) owns this key: never delete its object; drop the stale tombstone.
      if (store.hasFile(keyOwner, keyFile)) {
        store.clearOrphan(orphan.key);
        result.orphansSkipped++;
        continue;
      }
      if (await deleteObjectKey(config, orphan.key)) {
        store.clearOrphan(orphan.key);
        result.orphansDeleted++;
      } else {
        store.bumpOrphan(orphan.key);
        result.orphansFailed++;
      }
    }
    return result;
  };
  /** One cleanup at a time; a concurrent caller shares the run in flight. */
  const runCleanup = (): Promise<DriveCleanupResult> => {
    if (!cleaning) {
      cleaning = cleanupOnce().finally(() => {
        cleaning = null;
      });
    }
    return cleaning;
  };

  const cleanupIntervalMs = ctx.cleanupIntervalMs ?? 10 * 60 * 1000;
  let cleanupTimer: ReturnType<typeof setInterval> | null = null;
  if (cleanupIntervalMs > 0) {
    cleanupTimer = setInterval(() => {
      runCleanup().catch(() => {
        // best effort; the next tick retries
      });
    }, cleanupIntervalMs);
    cleanupTimer.unref();
  }

  const listFiles = (reqCtx: RouteContext, ownerId: string): void => {
    const cursor = decodeCursor(reqCtx.query.get('cursor'));
    const limit = parseLimit(reqCtx.query.get('limit'));
    const { files, nextCursor } = store.listFiles(ownerId, { cursor, limit });
    reqCtx.sendJson(200, {
      files: files.map(publicFile),
      nextCursor: nextCursor ? encodeCursor(nextCursor) : null,
      quota: store.getQuota(ownerId),
    });
  };

  const download = (reqCtx: RouteContext, ownerId: string, config: DriveConfig, id: string): void => {
    const file = store.getFile(ownerId, id);
    if (!file) throw notFound('File not found', 'FILE_NOT_FOUND');
    if (file.status !== 'ready') throw conflictLike('FILE_NOT_READY', 409, 'File upload is not complete');
    const key = driveObjectKey(ownerId, file.id);
    const presigned = presignR2(config, {
      method: 'GET',
      key,
      ttlSeconds: DRIVE_DOWNLOAD_PRESIGN_TTL_SECONDS,
      now: now(),
      extraQuery: { 'response-content-disposition': attachmentDisposition(file.name) },
    });
    reqCtx.sendJson(200, {
      id: file.id,
      name: file.name,
      size: file.size,
      mime: file.mime,
      url: presigned.url,
      expiresAt: presigned.expiresAt.toISOString(),
      expiresInSeconds: DRIVE_DOWNLOAD_PRESIGN_TTL_SECONDS,
    });
  };

  /**
   * DELETE /v1/drive/uploads/:id. Releases a pending reservation so retries never stack reservations.
   * Owner-scoped and idempotent (204 for an unknown or already released id). A completed file is not
   * touched: 409 UPLOAD_COMPLETE, use DELETE /v1/drive/files/:id. The object key is tombstoned and a
   * best-effort R2 delete is attempted, since the PUT may have landed.
   */
  const releaseUpload = async (reqCtx: RouteContext, ownerId: string, config: DriveConfig, id: string): Promise<void> => {
    const result = store.releaseUpload(ownerId, id);
    if (result === 'ready') throw conflictLike('UPLOAD_COMPLETE', 409, 'Upload is already complete; delete the file instead');
    if (result === 'released') await removeObject(config, ownerId, driveObjectKey(ownerId, id), 'upload_released');
    reqCtx.sendRaw(204, '', { 'Cache-Control': 'private, no-store' });
  };

  const deleteFile = async (reqCtx: RouteContext, ownerId: string, config: DriveConfig, id: string): Promise<void> => {
    const existing = store.getFile(ownerId, id);
    if (!existing) throw notFound('File not found', 'FILE_NOT_FOUND');
    const deleted = store.deleteFile(ownerId, id);
    if (!deleted) throw notFound('File not found', 'FILE_NOT_FOUND');
    await removeObject(config, ownerId, driveObjectKey(ownerId, id), 'delete_failed');
    reqCtx.sendRaw(204, '', { 'Cache-Control': 'private, no-store' });
  };

  return {
    async handle(reqCtx: RouteContext): Promise<boolean> {
      if (!isDrivePath(reqCtx.pathname)) return false;
      const config = requireConfig();
      const ownerId = safeOwnerId(reqCtx.ownerId);
      const segments = reqCtx.pathname.split('/').filter(Boolean).slice(2); // after v1, drive
      const method = reqCtx.method.toUpperCase();

      // POST /v1/drive/uploads
      if (segments.length === 1 && segments[0] === 'uploads') {
        if (method !== 'POST') throw methodNotAllowed('POST');
        await createUpload(reqCtx, ownerId, config);
        return true;
      }
      // DELETE /v1/drive/uploads/:id
      if (segments.length === 2 && segments[0] === 'uploads') {
        if (method !== 'DELETE') throw methodNotAllowed('DELETE');
        await releaseUpload(reqCtx, ownerId, config, decodeSegment(segments[1]));
        return true;
      }
      // POST /v1/drive/uploads/:id/complete
      if (segments.length === 3 && segments[0] === 'uploads' && segments[2] === 'complete') {
        if (method !== 'POST') throw methodNotAllowed('POST');
        const id = decodeSegment(segments[1]);
        await completeUpload(reqCtx, ownerId, config, id);
        return true;
      }
      // GET /v1/drive/files
      if (segments.length === 1 && segments[0] === 'files') {
        if (method !== 'GET') throw methodNotAllowed('GET');
        listFiles(reqCtx, ownerId);
        return true;
      }
      // GET /v1/drive/files/:id/download
      if (segments.length === 3 && segments[0] === 'files' && segments[2] === 'download') {
        if (method !== 'GET') throw methodNotAllowed('GET');
        download(reqCtx, ownerId, config, decodeSegment(segments[1]));
        return true;
      }
      // DELETE /v1/drive/files/:id
      if (segments.length === 2 && segments[0] === 'files') {
        if (method !== 'DELETE') throw methodNotAllowed('DELETE');
        await deleteFile(reqCtx, ownerId, config, decodeSegment(segments[1]));
        return true;
      }
      throw notFound('Route not found', 'ROUTE_NOT_FOUND');
    },
    store,
    config: resolveConfig,
    runCleanup,
    close(): void {
      if (cleanupTimer) clearInterval(cleanupTimer);
      cleanupTimer = null;
      store.close();
    },
  };
}

export type { DriveQuotaUsage };
