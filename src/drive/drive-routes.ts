/**
 * QuantDrive REST routes: /v1/drive/*
 *
 * Single owner of Drive metadata and blobs (ROADMAP A1):
 *   - Legacy single-PUT uploads (kept byte-compatible with apps/web/src/lib/api-drive.ts)
 *   - Immutable versions (each version has its own R2 object key; legacy `<owner>/<fileId>` stays v1)
 *   - Per-file ACLs (viewer < editor < owner)
 *   - Expiring, revocable, optionally password-protected share links + public resolve route
 *   - Resumable multipart uploads directly to R2 with presigned UploadPart PUTs and ListParts resume
 */
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { RouteError, badRequest, decodeSegment, domainDbPath, forbidden, notFound, type DomainRoutes, type RouteContext } from '../route-context.js';
import {
  DRIVE_CLAIM_TTL_MS,
  DRIVE_DOWNLOAD_PRESIGN_TTL_SECONDS,
  DRIVE_HEAD_TIMEOUT_MS,
  DRIVE_ORPHAN_MAX_ATTEMPTS,
  DRIVE_PENDING_EXPIRY_MS,
  DRIVE_PRESIGN_TTL_SECONDS,
  driveObjectKey,
  driveSessionObjectKey,
  presignR2,
  readDriveConfig,
  type DriveConfig,
  type DriveEnv,
} from './drive-config.js';
import { awsUriEncode } from './sigv4.js';
import {
  DriveStore,
  type DriveFileRecord,
  type DriveQuotaUsage,
  type DriveUploadSession,
  type DriveVersionRecord,
} from './drive-store.js';
import { DriveAclStore, canRolePerform, isGrantableRole, type DriveAction, type DriveAclGrant, type DriveRole } from './drive-acl.js';
import {
  DRIVE_SHARE_DEFAULT_TTL_SECONDS,
  DRIVE_SHARE_MAX_PASSWORD_LENGTH,
  DRIVE_SHARE_MAX_TTL_SECONDS,
  DRIVE_SHARE_MIN_TTL_SECONDS,
  DriveShareStore,
  hashSharePassword,
  isShareTokenShape,
  verifySharePassword,
  type DriveShareLink,
} from './drive-shares.js';
import {
  DRIVE_MULTIPART_MAX_PARTS,
  DRIVE_MULTIPART_SESSION_TTL_MS,
  checkParts,
  expectedPartBytes,
  planMultipart,
  presignPartUpload,
  r2AbortMultipart,
  r2CompleteMultipart,
  r2InitMultipart,
  r2ListParts,
  type R2Part,
} from './drive-multipart.js';

export interface RegisterDriveRoutesOptions {
  /** Resolves a QuantMail sign-in email to the user id that ACL grants store. Null when no user has it. */
  resolveUserIdByEmail?: (email: string) => string | null;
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
  /** Fetch implementation for R2 HEAD/DELETE and multipart API calls. Defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
  /** Background cleanup period in ms (default 10 minutes). 0 disables the timer; runCleanup() still works. */
  cleanupIntervalMs?: number;
  /** Age after which a pending reservation counts as abandoned (default 30 minutes). */
  pendingExpiryMs?: number;
}

export interface DriveCleanupResult {
  /** Pending single-PUT reservations released (bytes returned to quota). */
  released: number;
  /** Orphan objects deleted from R2 (or confirmed already gone). */
  orphansDeleted: number;
  /** Tombstones dropped without deleting anything because a file, version or active session owns the key. */
  orphansSkipped: number;
  /** Orphan deletes that failed and were counted as an attempt. */
  orphansFailed: number;
  /** Active multipart sessions expired and their reservations released (optional for older callers). */
  sessionsExpired?: number;
  /** Ended multipart sessions whose R2 upload was aborted. */
  sessionsAborted?: number;
  /** Ended multipart sessions whose R2 abort failed and was counted as an attempt. */
  sessionsAbortFailed?: number;
}

export interface DriveRoutes extends DomainRoutes {
  /** Underlying metadata store (closed via close()). */
  store: DriveStore;
  /** Resolves the active R2 config, or null when Drive is disabled (503 DRIVE_DISABLED). */
  config: () => DriveConfig | null;
  /**
   * Public capability-token share resolver (`/v1/drive/shares/resolve/:token`, GET/POST). Must be
   * called BEFORE the bearer auth gate in server.ts; returns false for every other path.
   */
  handlePublic(ctx: Omit<RouteContext, 'ownerId'> & { ownerId?: string }): Promise<boolean>;
  /**
   * Releases expired reservations/sessions, aborts orphaned R2 multipart uploads and retries orphan
   * object deletes. Safe to call at any time. Does nothing when Drive is disabled.
   */
  runCleanup(): Promise<DriveCleanupResult>;
}

const MAX_NAME_LENGTH = 255;
const MAX_MIME_LENGTH = 255;
const MAX_SINGLE_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024; // R2/S3 single-PUT ceiling
const MAX_MULTIPART_UPLOAD_BYTES = 100 * 1024 * 1024 * 1024; // 100 GiB safety cap
const MAX_CURSOR_LENGTH = 1024;
const MAX_PART_NUMBERS_PER_SIGN = 100;
const KEY_SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;

function driveDisabled(): RouteError {
  return new RouteError('DRIVE_DISABLED', 503, 'Drive storage is not configured');
}

function methodNotAllowed(allow: string): RouteError {
  return new RouteError('METHOD_NOT_ALLOWED', 405, `Method not allowed; use ${allow}`);
}

function conflictLike(code: string, status: number, message: string): RouteError {
  return new RouteError(code, status, message);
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

function parseSize(raw: unknown, maxBytes = MAX_SINGLE_UPLOAD_BYTES): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) throw badRequest('size must be an integer number of bytes', 'INVALID_SIZE');
  if (raw < 0) throw badRequest('size must not be negative', 'INVALID_SIZE');
  if (raw > maxBytes) throw badRequest('size exceeds the maximum upload size', 'INVALID_SIZE');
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

function parseOptionalParentId(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !KEY_SEGMENT_RE.test(raw)) throw badRequest('parentId must be a valid file id', 'INVALID_PARENT');
  return raw;
}

function parsePositiveInt(raw: string | null, code: string, label: string): number | null {
  if (raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw badRequest(`${label} must be a positive integer`, code);
  return n;
}

function parseFutureIso(raw: unknown, nowMs: number): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw badRequest('expiresAt must be an ISO timestamp', 'INVALID_EXPIRY');
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms) || ms <= nowMs) throw badRequest('expiresAt must be a valid future ISO timestamp', 'INVALID_EXPIRY');
  return new Date(ms).toISOString();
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
    currentVersion: file.currentVersion,
  };
}

function publicVersion(v: DriveVersionRecord) {
  return {
    id: v.id,
    fileId: v.fileId,
    versionNum: v.versionNum,
    size: v.size,
    mime: v.mime,
    blobSha256: v.blobSha256,
    restoredFromVersionId: v.restoredFromVersionId,
    createdBy: v.createdBy,
    createdAt: v.createdAt,
  };
}

function publicGrant(g: DriveAclGrant) {
  return {
    id: g.id,
    fileId: g.fileId,
    principalType: g.principalType,
    principalId: g.principalId,
    role: g.role,
    grantedBy: g.grantedBy,
    expiresAt: g.expiresAt,
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
  };
}

function publicShare(s: DriveShareLink) {
  return {
    id: s.id,
    fileId: s.fileId,
    role: s.role,
    allowDownload: s.allowDownload,
    hasPassword: s.hasPassword,
    expiresAt: s.expiresAt,
    revokedAt: s.revokedAt,
    createdBy: s.createdBy,
    createdAt: s.createdAt,
  };
}

function publicSession(s: DriveUploadSession, parts?: R2Part[]) {
  const uploaded = parts ? parts.map((p) => p.partNumber).sort((a, b) => a - b) : undefined;
  const missing =
    parts === undefined
      ? undefined
      : Array.from({ length: s.partCount }, (_, i) => i + 1).filter((n) => !uploaded?.includes(n));
  return {
    id: s.id,
    fileId: s.fileId,
    isNewFile: s.isNewFile,
    name: s.name,
    size: s.size,
    mime: s.mime,
    parentId: s.parentId,
    partSize: s.partSize,
    partCount: s.partCount,
    status: s.status,
    versionNum: s.versionNum,
    expiresAt: s.expiresAt,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    ...(parts !== undefined ? { uploadedParts: parts.map((p) => ({ partNumber: p.partNumber, size: p.size, etag: p.etag })), missingParts: missing } : {}),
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

function newSessionId(): string {
  return `mp_${randomBytes(16).toString('hex')}`;
}

/**
 * Validates that an orphan key has one of the two shapes we ever write:
 *   `<owner>/<fileId>` (legacy / single-PUT) or `<owner>/<fileId>/<sessionId>` (version / multipart).
 * Rejects traversal, extra segments, empty segments or an owner prefix that disagrees with the tombstone.
 */
function parseOwnedObjectKey(key: string, expectedOwnerId: string): { ownerId: string; fileId: string; sessionId: string | null } | null {
  const parts = key.split('/');
  if (parts.length !== 2 && parts.length !== 3) return null;
  const [ownerId, fileId, sessionId] = parts;
  if (!ownerId || ownerId !== expectedOwnerId) return null;
  if (!fileId || !KEY_SEGMENT_RE.test(fileId) || fileId === '.' || fileId === '..') return null;
  if (sessionId !== undefined && (!KEY_SEGMENT_RE.test(sessionId) || sessionId === '.' || sessionId === '..')) return null;
  return { ownerId, fileId, sessionId: sessionId ?? null };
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
 * and append `driveRoutes` to `domainRoutes`. For public share link resolution without bearer auth,
 * call `await driveRoutes.handlePublic(publicCtx)` before the auth gate.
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
  const aclStore = new DriveAclStore(store.db);
  const shareStore = new DriveShareStore(store.db);
  const fetchImpl: typeof fetch = ctx.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const now = ctx.now ?? (() => new Date());
  const pendingExpiryMs = Math.max(DRIVE_PRESIGN_TTL_SECONDS * 1000, ctx.pendingExpiryMs ?? DRIVE_PENDING_EXPIRY_MS);

  const isDrivePath = (pathname: string): boolean => pathname === '/v1/drive' || pathname.startsWith('/v1/drive/');
  const SHARE_RESOLVE_RE = /^\/v1\/drive\/shares\/resolve\/([^/]+)$/;

  const requireConfig = (): DriveConfig => {
    const config = resolveConfig();
    if (!config) throw driveDisabled();
    return config;
  };

  /**
   * Resolves a user's access to a file: owner always gets 'owner'; anyone else needs an unexpired
   * grant in drive_acl. Returns 404 when the file does not exist or the user has no access at all
   * (no existence leak), and 403 FORBIDDEN when the user holds a lower role than `action` needs.
   */
  const requireFileAccess = (actorId: string, fileId: string, action: DriveAction): { file: DriveFileRecord; role: DriveRole } => {
    const file = store.getFileById(fileId);
    if (!file) throw notFound('File not found', 'FILE_NOT_FOUND');
    const role: DriveRole | null = file.ownerId === actorId ? 'owner' : aclStore.roleFor(file.id, actorId, now().toISOString());
    if (!role) throw notFound('File not found', 'FILE_NOT_FOUND');
    if (!canRolePerform(role, action)) throw forbidden(`Insufficient permissions for ${action}`, 'FORBIDDEN');
    return { file, role };
  };

  /** Picks the object key, size and mime for a ready file, either the latest or a named version. */
  const resolveVersionForRead = (
    file: DriveFileRecord,
    requestedVersion: number | null,
  ): { key: string; size: number; mime: string; versionNum: number } => {
    if (requestedVersion !== null) {
      let version = store.getVersion(file.ownerId, file.id, requestedVersion);
      if (!version && requestedVersion === 1 && file.currentVersion === 0) {
        // Legacy ready row inserted directly into SQLite without backfill.
        return { key: driveObjectKey(file.ownerId, file.id), size: file.size, mime: file.mime, versionNum: 1 };
      }
      if (!version) throw notFound('Version not found', 'VERSION_NOT_FOUND');
      return { key: version.objectKey, size: version.size, mime: version.mime, versionNum: version.versionNum };
    }
    const current = file.currentVersion > 0 ? store.getVersion(file.ownerId, file.id, file.currentVersion) : null;
    if (current) return { key: current.objectKey, size: current.size, mime: current.mime, versionNum: current.versionNum };
    // Fallback for legacy rows that have no version rows yet.
    return { key: driveObjectKey(file.ownerId, file.id), size: file.size, mime: file.mime, versionNum: 1 };
  };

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

  const presignDownloadFor = (config: DriveConfig, key: string, fileName: string) =>
    presignR2(config, {
      method: 'GET',
      key,
      ttlSeconds: DRIVE_DOWNLOAD_PRESIGN_TTL_SECONDS,
      now: now(),
      extraQuery: { 'response-content-disposition': attachmentDisposition(fileName) },
    });

  // -----------------------------------------------------------------------------------------------
  // Legacy single-PUT upload (kept byte-compatible with apps/web/src/lib/api-drive.ts)
  // -----------------------------------------------------------------------------------------------

  const createUpload = async (reqCtx: RouteContext, ownerId: string, config: DriveConfig): Promise<void> => {
    const body = await reqCtx.readJson();
    const name = parseName(body['name']);
    const size = parseSize(body['size']);
    const mime = parseMime(body['mime']);
    const parentId = parseOptionalParentId(body['parentId']);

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
    const key = driveObjectKey(file.ownerId, file.id);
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
      store.deleteFile(file.ownerId, file.id);
      await removeObject(config, file.ownerId, key, 'size_mismatch');
      throw conflictLike('SIZE_MISMATCH', 409, 'Uploaded object size does not match the reserved size');
    }

    const { file: ready, quota } = store.completeUpload(ownerId, file.id);
    reqCtx.sendJson(200, { file: publicFile(ready), quota });
  };

  const releaseUpload = async (reqCtx: RouteContext, ownerId: string, config: DriveConfig, id: string): Promise<void> => {
    const result = store.releaseUpload(ownerId, id);
    if (result === 'ready') throw conflictLike('UPLOAD_COMPLETE', 409, 'Upload is already complete; delete the file instead');
    if (result === 'released') await removeObject(config, ownerId, driveObjectKey(ownerId, id), 'upload_released');
    reqCtx.sendRaw(204, '', { 'Cache-Control': 'private, no-store' });
  };

  // -----------------------------------------------------------------------------------------------
  // Files: list, download (latest or ?version=n), hard delete
  // -----------------------------------------------------------------------------------------------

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

  const listSharedFiles = (reqCtx: RouteContext, actorId: string): void => {
    const limit = parseLimit(reqCtx.query.get('limit'));
    const shared = store.listSharedWith(actorId, now().toISOString(), limit);
    reqCtx.sendJson(200, {
      files: shared.map((entry) => ({
        ...publicFile(entry.file),
        ownerId: entry.file.ownerId,
        role: entry.role,
        expiresAt: entry.expiresAt,
      })),
    });
  };

  const download = (reqCtx: RouteContext, actorId: string, config: DriveConfig, id: string): void => {
    const { file } = requireFileAccess(actorId, id, 'read');
    if (file.status !== 'ready') throw conflictLike('FILE_NOT_READY', 409, 'File upload is not complete');
    const requestedVersion = parsePositiveInt(reqCtx.query.get('version'), 'INVALID_VERSION', 'version');
    const target = resolveVersionForRead(file, requestedVersion);
    const presigned = presignDownloadFor(config, target.key, file.name);
    reqCtx.sendJson(200, {
      id: file.id,
      name: file.name,
      size: target.size,
      mime: target.mime,
      version: target.versionNum,
      url: presigned.url,
      expiresAt: presigned.expiresAt.toISOString(),
      expiresInSeconds: DRIVE_DOWNLOAD_PRESIGN_TTL_SECONDS,
    });
  };

  const deleteFile = async (reqCtx: RouteContext, actorId: string, config: DriveConfig, id: string): Promise<void> => {
    const { file } = requireFileAccess(actorId, id, 'delete');
    // Always key and purge by the file's real owner, never the caller's id.
    const purged = store.purgeFile(file.ownerId, file.id);
    if (!purged) throw notFound('File not found', 'FILE_NOT_FOUND');
    for (const s of purged.abortedSessions) {
      if (!s.storageUploadId) continue;
      if (await r2AbortMultipart(fetchImpl, config, s.objectKey, s.storageUploadId, now())) {
        store.markSessionCleaned(s.id);
      }
    }
    for (const key of purged.objectKeys) {
      if (store.isKeyReferenced(key)) continue;
      await removeObject(config, file.ownerId, key, 'delete_failed');
    }
    reqCtx.sendRaw(204, '', { 'Cache-Control': 'private, no-store' });
  };

  // -----------------------------------------------------------------------------------------------
  // Versions: list & non-destructive restore
  // -----------------------------------------------------------------------------------------------

  const listVersions = (reqCtx: RouteContext, actorId: string, fileId: string): void => {
    const { file } = requireFileAccess(actorId, fileId, 'read');
    if (file.status !== 'ready') throw conflictLike('FILE_NOT_READY', 409, 'File upload is not complete');
    const versions = store.listVersions(file.ownerId, file.id);
    reqCtx.sendJson(200, { fileId: file.id, currentVersion: file.currentVersion || versions[0]?.versionNum || 0, versions: versions.map(publicVersion) });
  };

  const restoreVersion = (reqCtx: RouteContext, actorId: string, fileId: string, rawVersion: string): void => {
    const { file } = requireFileAccess(actorId, fileId, 'restore');
    if (file.status !== 'ready') throw conflictLike('FILE_NOT_READY', 409, 'File upload is not complete');
    const versionNum = parsePositiveInt(rawVersion, 'INVALID_VERSION', 'version');
    if (versionNum === null) throw badRequest('version is required', 'INVALID_VERSION');
    const { file: updated, version } = store.restoreVersion(file.ownerId, file.id, versionNum, actorId, now().toISOString());
    reqCtx.sendJson(200, {
      file: publicFile(updated),
      version: publicVersion(version),
      ...(actorId === file.ownerId ? { quota: store.getQuota(file.ownerId) } : {}),
    });
  };

  // -----------------------------------------------------------------------------------------------
  // ACLs: owner manages viewer / editor grants on a file
  // -----------------------------------------------------------------------------------------------

  const listAcl = (reqCtx: RouteContext, actorId: string, fileId: string): void => {
    const { file } = requireFileAccess(actorId, fileId, 'acl_manage');
    reqCtx.sendJson(200, { fileId: file.id, ownerId: file.ownerId, grants: aclStore.list(file.id).map(publicGrant) });
  };

  const grantAcl = async (reqCtx: RouteContext, actorId: string, fileId: string): Promise<void> => {
    const { file } = requireFileAccess(actorId, fileId, 'acl_manage');
    const body = await reqCtx.readJson();
    const principalType = body['principalType'] === undefined ? 'user' : body['principalType'];
    if (principalType !== 'user') throw badRequest('Only user principals are supported', 'INVALID_PRINCIPAL');
    let rawPrincipal: unknown = body['principalId'];
    // A grant by email is resolved to the grantee's user id, which is what ACL checks compare against.
    if (rawPrincipal === undefined && typeof body['principalEmail'] === 'string') {
      const email = body['principalEmail'].trim().toLowerCase();
      if (!email || !ctx.resolveUserIdByEmail) throw new RouteError('GRANTEE_NOT_FOUND', 404, 'No QuantMail user with that address');
      const resolved = ctx.resolveUserIdByEmail(email);
      if (!resolved) throw new RouteError('GRANTEE_NOT_FOUND', 404, 'No QuantMail user with that address');
      rawPrincipal = resolved;
    }
    if (typeof rawPrincipal !== 'string') throw badRequest('principalId or principalEmail is required', 'INVALID_PRINCIPAL');
    const principalId = safeOwnerId(rawPrincipal);
    if (principalId === file.ownerId || principalId === actorId) {
      throw badRequest('Owner already has full access', 'INVALID_PRINCIPAL');
    }
    const role = body['role'];
    if (!isGrantableRole(role)) throw badRequest('role must be viewer or editor', 'INVALID_ROLE');
    const nowDate = now();
    const expiresAt = parseFutureIso(body['expiresAt'], nowDate.getTime());
    const grant = aclStore.grant({
      fileId: file.id,
      ownerId: file.ownerId,
      principalId,
      role,
      grantedBy: actorId,
      expiresAt,
      nowIso: nowDate.toISOString(),
    });
    reqCtx.sendJson(200, { grant: publicGrant(grant), grants: aclStore.list(file.id).map(publicGrant) });
  };

  const revokeAcl = (reqCtx: RouteContext, actorId: string, fileId: string, principalId: string): void => {
    const { file } = requireFileAccess(actorId, fileId, 'acl_manage');
    aclStore.revoke(file.id, safeOwnerId(principalId));
    reqCtx.sendJson(200, { grants: aclStore.list(file.id).map(publicGrant) });
  };

  // -----------------------------------------------------------------------------------------------
  // Share links: owner creates/lists/revokes; public route resolves by capability token
  // -----------------------------------------------------------------------------------------------

  const createShare = async (reqCtx: RouteContext, actorId: string, fileId: string): Promise<void> => {
    const { file } = requireFileAccess(actorId, fileId, 'share_manage');
    if (file.status !== 'ready') throw conflictLike('FILE_NOT_READY', 409, 'File upload is not complete');
    const body = await reqCtx.readJson();
    const allowDownload = body['allowDownload'] === undefined ? true : Boolean(body['allowDownload']);
    const nowDate = now();
    let expiresAt: string;
    if (body['expiresAt'] !== undefined && body['expiresAt'] !== null && body['expiresAt'] !== '') {
      expiresAt = parseFutureIso(body['expiresAt'], nowDate.getTime()) as string;
      const deltaSec = Math.floor((Date.parse(expiresAt) - nowDate.getTime()) / 1000);
      if (deltaSec > DRIVE_SHARE_MAX_TTL_SECONDS) {
        throw badRequest(`expiresAt cannot exceed ${DRIVE_SHARE_MAX_TTL_SECONDS} seconds from now`, 'INVALID_EXPIRY');
      }
    } else {
      const ttl = body['expiresInSeconds'] === undefined ? DRIVE_SHARE_DEFAULT_TTL_SECONDS : Number(body['expiresInSeconds']);
      if (!Number.isFinite(ttl) || !Number.isInteger(ttl) || ttl < DRIVE_SHARE_MIN_TTL_SECONDS || ttl > DRIVE_SHARE_MAX_TTL_SECONDS) {
        throw badRequest(
          `expiresInSeconds must be an integer between ${DRIVE_SHARE_MIN_TTL_SECONDS} and ${DRIVE_SHARE_MAX_TTL_SECONDS}`,
          'INVALID_EXPIRY',
        );
      }
      expiresAt = new Date(nowDate.getTime() + ttl * 1000).toISOString();
    }
    let passwordHash: string | null = null;
    if (body['password'] !== undefined && body['password'] !== null && body['password'] !== '') {
      if (typeof body['password'] !== 'string' || body['password'].length > DRIVE_SHARE_MAX_PASSWORD_LENGTH) {
        throw badRequest('Invalid share password', 'INVALID_PASSWORD');
      }
      passwordHash = hashSharePassword(body['password']);
    }
    const { share, token } = shareStore.create({
      ownerId: file.ownerId,
      fileId: file.id,
      createdBy: actorId,
      allowDownload,
      passwordHash,
      expiresAt,
      nowIso: nowDate.toISOString(),
    });
    reqCtx.sendJson(201, { share: publicShare(share), token, resolvePath: `/v1/drive/shares/resolve/${token}` });
  };

  const listShares = (reqCtx: RouteContext, actorId: string, fileId: string): void => {
    const { file } = requireFileAccess(actorId, fileId, 'share_manage');
    reqCtx.sendJson(200, { fileId: file.id, shares: shareStore.listForFile(file.id).map(publicShare) });
  };

  const revokeShare = (reqCtx: RouteContext, actorId: string, shareId: string): void => {
    const share = shareStore.get(shareId);
    if (!share) throw notFound('Share link not found', 'SHARE_NOT_FOUND');
    // Verify the caller owns the shared file; non-owners get 404 so share ids cannot be probed.
    const file = store.getFileById(share.fileId);
    if (!file || file.ownerId !== actorId) throw notFound('Share link not found', 'SHARE_NOT_FOUND');
    shareStore.revoke(share.id, actorId, now().toISOString());
    reqCtx.sendJson(200, { share: publicShare(shareStore.get(share.id) as DriveShareLink) });
  };

  const resolvePublicShare = async (
    reqCtx: Omit<RouteContext, 'ownerId'> & { ownerId?: string },
    token: string,
  ): Promise<void> => {
    const config = requireConfig();
    const method = reqCtx.method.toUpperCase();
    if (method !== 'GET' && method !== 'POST') throw methodNotAllowed('GET, POST');
    // Same 404 for malformed, unknown, expired, or revoked tokens so callers cannot distinguish them.
    if (!isShareTokenShape(token)) throw notFound('Share link not found', 'SHARE_NOT_FOUND');
    const found = shareStore.findActiveByToken(token, now().toISOString());
    if (!found) throw notFound('Share link not found', 'SHARE_NOT_FOUND');

    const { share, passwordHash } = found;
    if (passwordHash) {
      let password: string | undefined;
      const header = reqCtx.req?.headers?.['x-share-password'];
      if (typeof header === 'string') password = header;
      else if (method === 'POST') {
        const body = await reqCtx.readJson();
        if (typeof body['password'] === 'string') password = body['password'];
      }
      if (!password) throw new RouteError('SHARE_PASSWORD_REQUIRED', 401, 'Share password required');
      if (password.length > DRIVE_SHARE_MAX_PASSWORD_LENGTH || !verifySharePassword(password, passwordHash)) {
        throw forbidden('Invalid share password', 'INVALID_SHARE_PASSWORD');
      }
    }

    // Bind strictly to the share's own owner_id + file_id: a token from owner A can never resolve B's file.
    const file = store.getFile(share.ownerId, share.fileId);
    if (!file || file.status !== 'ready') throw notFound('Share link not found', 'SHARE_NOT_FOUND');

    const wantDownload = reqCtx.query.get('download') === '1' || reqCtx.query.get('download') === 'true';
    if (wantDownload && !share.allowDownload) {
      throw forbidden('Downloads are disabled for this share link', 'DOWNLOAD_DISABLED');
    }
    const target = resolveVersionForRead(file, null);
    const presigned = share.allowDownload ? presignDownloadFor(config, target.key, file.name) : null;
    const { createdBy: _omitCreatedBy, ...resolvedShare } = publicShare(share);
    reqCtx.sendJson(
      200,
      {
        share: resolvedShare,
        file: { id: file.id, name: file.name, size: target.size, mime: target.mime, version: target.versionNum },
        ...(presigned
          ? {
              download: {
                url: presigned.url,
                expiresAt: presigned.expiresAt.toISOString(),
                expiresInSeconds: DRIVE_DOWNLOAD_PRESIGN_TTL_SECONDS,
              },
            }
          : {}),
      },
      { 'Cache-Control': 'private, no-store' },
    );
  };

  // -----------------------------------------------------------------------------------------------
  // Resumable multipart uploads (new files and new versions)
  // -----------------------------------------------------------------------------------------------

  const requireOwnedSession = (actorId: string, sessionId: string): DriveUploadSession => {
    const session = store.getSession(sessionId);
    if (!session || session.createdBy !== actorId) throw notFound('Upload session not found', 'UPLOAD_NOT_FOUND');
    return session;
  };

  const createMultipartSession = async (reqCtx: RouteContext, actorId: string, config: DriveConfig): Promise<void> => {
    const body = await reqCtx.readJson();
    const rawFileId = body['fileId'];
    let isNewFile = true;
    let fileOwnerId = actorId;
    let fileId = newFileId();
    let name: string;
    let parentId: string | null = null;
    let mime: string;

    if (rawFileId !== undefined && rawFileId !== null && rawFileId !== '') {
      if (typeof rawFileId !== 'string' || !KEY_SEGMENT_RE.test(rawFileId)) {
        throw badRequest('fileId must be a valid file id', 'INVALID_FILE_ID');
      }
      const { file } = requireFileAccess(actorId, rawFileId, 'write');
      if (file.status !== 'ready') throw conflictLike('FILE_NOT_READY', 409, 'File upload is not complete');
      isNewFile = false;
      fileOwnerId = file.ownerId;
      fileId = file.id;
      name = file.name;
      parentId = file.parentId;
      mime = body['mime'] === undefined || body['mime'] === null || body['mime'] === '' ? file.mime : parseMime(body['mime']);
    } else {
      name = parseName(body['name']);
      mime = parseMime(body['mime']);
      parentId = parseOptionalParentId(body['parentId']);
    }

    const size = parseSize(body['size'], MAX_MULTIPART_UPLOAD_BYTES);
    const requestedPartSize = body['partSize'] === undefined || body['partSize'] === null ? undefined : Number(body['partSize']);
    const plan = planMultipart(size, requestedPartSize);

    const nowDate = now();
    const nowIso = nowDate.toISOString();
    const expiresAt = new Date(nowDate.getTime() + DRIVE_MULTIPART_SESSION_TTL_MS).toISOString();
    const sessionId = newSessionId();
    const objectKey = driveSessionObjectKey(fileOwnerId, fileId, sessionId);

    // Free expired single-PUT and multipart reservations first so stale uploads never cause a false 413.
    store.releaseExpired({ ownerId: fileOwnerId, nowMs: nowDate.getTime(), pendingTtlMs: pendingExpiryMs, claimTtlMs: DRIVE_CLAIM_TTL_MS });
    store.expireSessions(nowIso, new Date(nowDate.getTime() - DRIVE_CLAIM_TTL_MS).toISOString());

    const { session, quota } = store.createSession({
      id: sessionId,
      ownerId: fileOwnerId,
      createdBy: actorId,
      fileId,
      isNewFile,
      name,
      mime,
      parentId,
      size,
      partSize: plan.partSize,
      partCount: plan.partCount,
      objectKey,
      expiresAt,
      nowIso,
    });

    let storageUploadId: string;
    try {
      storageUploadId = await r2InitMultipart(fetchImpl, config, objectKey, mime, now());
    } catch (err) {
      store.abortSession(session.id, now().toISOString());
      throw err;
    }
    store.setSessionStorageId(session.id, storageUploadId, now().toISOString());
    const readySession = store.getSession(session.id) as DriveUploadSession;
    reqCtx.sendJson(201, {
      session: publicSession(readySession, []),
      ...(actorId === fileOwnerId ? { quota } : {}),
    });
  };

  const getMultipartSession = async (reqCtx: RouteContext, actorId: string, config: DriveConfig, sessionId: string): Promise<void> => {
    const session = requireOwnedSession(actorId, sessionId);
    if (!session.isNewFile) requireFileAccess(actorId, session.fileId, 'read');
    if (session.status !== 'active') {
      reqCtx.sendJson(200, { session: publicSession(session) });
      return;
    }
    const parts = await r2ListParts(fetchImpl, config, session.objectKey, session.storageUploadId, now());
    if (parts === null) {
      store.failSession(session.id, now().toISOString());
      reqCtx.sendJson(200, { session: publicSession(store.getSession(session.id) as DriveUploadSession) });
      return;
    }
    reqCtx.sendJson(200, { session: publicSession(session, parts) });
  };

  const signMultipartParts = async (reqCtx: RouteContext, actorId: string, config: DriveConfig, sessionId: string): Promise<void> => {
    const session = requireOwnedSession(actorId, sessionId);
    if (session.status !== 'active') throw conflictLike('UPLOAD_NOT_ACTIVE', 409, `Upload is ${session.status}`);
    if (session.expiresAt <= now().toISOString()) throw conflictLike('UPLOAD_EXPIRED', 410, 'Upload session has expired');
    if (!session.isNewFile) requireFileAccess(actorId, session.fileId, 'write');

    const body = await reqCtx.readJson();
    const rawParts = body['partNumbers'];
    if (!Array.isArray(rawParts) || rawParts.length === 0 || rawParts.length > MAX_PART_NUMBERS_PER_SIGN) {
      throw badRequest(`partNumbers must be an array of 1 to ${MAX_PART_NUMBERS_PER_SIGN} part numbers`, 'INVALID_PART_NUMBER');
    }
    const seen = new Set<number>();
    const plan = { partSize: session.partSize, partCount: session.partCount };
    const signedAt = now();
    const parts = rawParts.map((raw) => {
      const partNumber = Number(raw);
      if (
        typeof raw !== 'number' ||
        !Number.isSafeInteger(partNumber) ||
        partNumber < 1 ||
        partNumber > Math.min(session.partCount, DRIVE_MULTIPART_MAX_PARTS) ||
        seen.has(partNumber)
      ) {
        throw badRequest(`Invalid or duplicate part number: ${String(raw)}`, 'INVALID_PART_NUMBER');
      }
      seen.add(partNumber);
      const length = expectedPartBytes(session.size, plan, partNumber);
      const presigned = presignPartUpload(config, session.objectKey, session.storageUploadId, partNumber, length, signedAt);
      return {
        partNumber,
        method: 'PUT' as const,
        url: presigned.url,
        headers: { 'Content-Length': String(length) },
        expiresAt: presigned.expiresAt.toISOString(),
      };
    });
    reqCtx.sendJson(200, { sessionId: session.id, parts });
  };

  const completeMultipartSession = async (reqCtx: RouteContext, actorId: string, config: DriveConfig, sessionId: string): Promise<void> => {
    const session = requireOwnedSession(actorId, sessionId);
    if (!session.isNewFile) {
      requireFileAccess(actorId, session.fileId, session.status === 'completed' ? 'read' : 'write');
    }
    if (session.status === 'completed' && session.versionNum !== null) {
      const file = store.getFile(session.ownerId, session.fileId);
      const version = store.getVersion(session.ownerId, session.fileId, session.versionNum);
      if (!file || !version) throw notFound('File not found', 'FILE_NOT_FOUND');
      reqCtx.sendJson(200, {
        file: publicFile(file),
        version: publicVersion(version),
        ...(actorId === session.ownerId ? { quota: store.getQuota(session.ownerId) } : {}),
      });
      return;
    }
    if (session.status !== 'active') throw conflictLike('UPLOAD_NOT_ACTIVE', 409, `Upload is ${session.status}`);
    if (session.expiresAt <= now().toISOString()) throw conflictLike('UPLOAD_EXPIRED', 410, 'Upload session has expired');

    store.claimSession(session.id, now().toISOString());
    try {
      const parts = await r2ListParts(fetchImpl, config, session.objectKey, session.storageUploadId, now());
      if (parts === null) {
        store.failSession(session.id, now().toISOString());
        throw conflictLike('UPLOAD_NOT_FOUND', 409, 'Multipart upload was not found in storage');
      }
      const plan = { partSize: session.partSize, partCount: session.partCount };
      const { missing, invalid } = checkParts(session.size, plan, parts);
      if (missing.length > 0) {
        throw conflictLike('INCOMPLETE_PARTS', 409, `Missing parts: ${missing.slice(0, 10).join(', ')}`);
      }
      if (invalid.length > 0) {
        throw conflictLike('SIZE_MISMATCH', 409, `Parts with wrong size: ${invalid.slice(0, 10).join(', ')}`);
      }
      const completed = await r2CompleteMultipart(fetchImpl, config, session.objectKey, session.storageUploadId, parts, now());
      if (completed === 'missing') {
        store.failSession(session.id, now().toISOString());
        throw conflictLike('UPLOAD_NOT_FOUND', 409, 'Multipart upload was not found in storage');
      }
      let committed: ReturnType<typeof store.commitSession>;
      try {
        committed = store.commitSession(session.id, now().toISOString());
      } catch (err) {
        if (err instanceof RouteError && err.code === 'UPLOAD_NOT_ACTIVE' && !store.isKeyReferenced(session.objectKey)) {
          await removeObject(config, session.ownerId, session.objectKey, 'complete_after_abort');
        }
        throw err;
      }
      if (committed === 'file_gone') {
        if (!store.isKeyReferenced(session.objectKey)) {
          await removeObject(config, session.ownerId, session.objectKey, 'version_target_deleted');
        }
        throw notFound('Target file was deleted before upload completed', 'FILE_NOT_FOUND');
      }
      reqCtx.sendJson(200, {
        file: publicFile(committed.file),
        version: publicVersion(committed.version),
        ...(actorId === session.ownerId ? { quota: store.getQuota(session.ownerId) } : {}),
      });
    } finally {
      store.releaseSessionClaim(session.id);
    }
  };

  const abortMultipartSession = async (reqCtx: RouteContext, actorId: string, config: DriveConfig, sessionId: string): Promise<void> => {
    const session = store.getSession(sessionId);
    if (!session || session.createdBy !== actorId) {
      reqCtx.sendRaw(204, '', { 'Cache-Control': 'private, no-store' });
      return;
    }
    if (session.status === 'completed') throw conflictLike('UPLOAD_COMPLETE', 409, 'Upload is already complete');
    if (store.abortSession(session.id, now().toISOString()) && session.storageUploadId) {
      if (await r2AbortMultipart(fetchImpl, config, session.objectKey, session.storageUploadId, now())) {
        store.markSessionCleaned(session.id);
      }
    }
    reqCtx.sendRaw(204, '', { 'Cache-Control': 'private, no-store' });
  };

  // -----------------------------------------------------------------------------------------------
  // Reaper: expired single-PUTs, expired/aborted multipart sessions, orphan objects
  // -----------------------------------------------------------------------------------------------

  let cleaning: Promise<DriveCleanupResult> | null = null;
  const cleanupOnce = async (): Promise<DriveCleanupResult> => {
    const result: DriveCleanupResult = { released: 0, orphansDeleted: 0, orphansSkipped: 0, orphansFailed: 0 };
    const config = resolveConfig();
    if (!config) return result;

    const nowMs = now().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const released = store.releaseExpired({ nowMs, pendingTtlMs: pendingExpiryMs, claimTtlMs: DRIVE_CLAIM_TTL_MS });
    result.released = released.length;

    const expiredSessions = store.expireSessions(nowIso, new Date(nowMs - DRIVE_CLAIM_TTL_MS).toISOString());
    if (expiredSessions.length > 0) result.sessionsExpired = expiredSessions.length;

    let sessionsAborted = 0;
    let sessionsAbortFailed = 0;
    for (const s of store.listSessionsToClean(50, DRIVE_ORPHAN_MAX_ATTEMPTS)) {
      if (!s.storageUploadId || (await r2AbortMultipart(fetchImpl, config, s.objectKey, s.storageUploadId, now()))) {
        store.markSessionCleaned(s.id);
        sessionsAborted++;
      } else {
        store.bumpSessionCleanup(s.id);
        sessionsAbortFailed++;
      }
    }
    if (sessionsAborted > 0) result.sessionsAborted = sessionsAborted;
    if (sessionsAbortFailed > 0) result.sessionsAbortFailed = sessionsAbortFailed;

    for (const orphan of store.listRetryableOrphans(50, DRIVE_ORPHAN_MAX_ATTEMPTS)) {
      const parsed = parseOwnedObjectKey(orphan.key, orphan.ownerId);
      if (!parsed) {
        store.bumpOrphan(orphan.key);
        result.orphansFailed++;
        continue;
      }
      // Never delete an object still referenced by a file row (legacy key), any version row, or an active session.
      const ownedLegacy = parsed.sessionId === null && store.hasFile(parsed.ownerId, parsed.fileId);
      if (ownedLegacy || store.isKeyReferenced(orphan.key)) {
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

  // -----------------------------------------------------------------------------------------------
  // Dispatch
  // -----------------------------------------------------------------------------------------------

  const handlePublic = async (reqCtx: Omit<RouteContext, 'ownerId'> & { ownerId?: string }): Promise<boolean> => {
    const match = SHARE_RESOLVE_RE.exec(reqCtx.pathname);
    if (!match) return false;
    await resolvePublicShare(reqCtx, decodeSegment(match[1]));
    return true;
  };

  return {
    handlePublic,
    async handle(reqCtx: RouteContext): Promise<boolean> {
      if (!isDrivePath(reqCtx.pathname)) return false;
      // Allow tests (and callers that mount handle() directly) to reach the public share resolver.
      if (SHARE_RESOLVE_RE.test(reqCtx.pathname)) return handlePublic(reqCtx);

      const config = requireConfig();
      const ownerId = safeOwnerId(reqCtx.ownerId);
      const segments = reqCtx.pathname.split('/').filter(Boolean).slice(2); // after v1, drive
      const method = reqCtx.method.toUpperCase();

      // Legacy single-PUT upload routes (byte-compatible with apps/web/src/lib/api-drive.ts)
      if (segments.length === 1 && segments[0] === 'uploads') {
        if (method !== 'POST') throw methodNotAllowed('POST');
        await createUpload(reqCtx, ownerId, config);
        return true;
      }
      if (segments.length === 2 && segments[0] === 'uploads') {
        if (method !== 'DELETE') throw methodNotAllowed('DELETE');
        await releaseUpload(reqCtx, ownerId, config, decodeSegment(segments[1]));
        return true;
      }
      if (segments.length === 3 && segments[0] === 'uploads' && segments[2] === 'complete') {
        if (method !== 'POST') throw methodNotAllowed('POST');
        await completeUpload(reqCtx, ownerId, config, decodeSegment(segments[1]));
        return true;
      }

      // Resumable multipart upload sessions: /v1/drive/multipart/*
      if (segments.length === 1 && segments[0] === 'multipart') {
        if (method !== 'POST') throw methodNotAllowed('POST');
        await createMultipartSession(reqCtx, ownerId, config);
        return true;
      }
      if (segments.length === 2 && segments[0] === 'multipart') {
        const id = decodeSegment(segments[1]);
        if (method === 'GET') {
          await getMultipartSession(reqCtx, ownerId, config, id);
          return true;
        }
        if (method === 'DELETE') {
          await abortMultipartSession(reqCtx, ownerId, config, id);
          return true;
        }
        throw methodNotAllowed('GET, DELETE');
      }
      if (segments.length === 3 && segments[0] === 'multipart' && segments[2] === 'parts') {
        if (method !== 'POST') throw methodNotAllowed('POST');
        await signMultipartParts(reqCtx, ownerId, config, decodeSegment(segments[1]));
        return true;
      }
      if (segments.length === 3 && segments[0] === 'multipart' && segments[2] === 'complete') {
        if (method !== 'POST') throw methodNotAllowed('POST');
        await completeMultipartSession(reqCtx, ownerId, config, decodeSegment(segments[1]));
        return true;
      }

      // Files & shared-with-me
      if (segments.length === 1 && segments[0] === 'files') {
        if (method !== 'GET') throw methodNotAllowed('GET');
        listFiles(reqCtx, ownerId);
        return true;
      }
      if (segments.length === 1 && segments[0] === 'shared') {
        if (method !== 'GET') throw methodNotAllowed('GET');
        listSharedFiles(reqCtx, ownerId);
        return true;
      }
      if (segments.length === 2 && segments[0] === 'files') {
        if (method !== 'DELETE') throw methodNotAllowed('DELETE');
        await deleteFile(reqCtx, ownerId, config, decodeSegment(segments[1]));
        return true;
      }
      if (segments.length === 3 && segments[0] === 'files' && segments[2] === 'download') {
        if (method !== 'GET') throw methodNotAllowed('GET');
        download(reqCtx, ownerId, config, decodeSegment(segments[1]));
        return true;
      }

      // Versions: GET /v1/drive/files/:id/versions, POST /v1/drive/files/:id/versions/:n/restore
      if (segments.length === 3 && segments[0] === 'files' && segments[2] === 'versions') {
        if (method !== 'GET') throw methodNotAllowed('GET');
        listVersions(reqCtx, ownerId, decodeSegment(segments[1]));
        return true;
      }
      if (segments.length === 5 && segments[0] === 'files' && segments[2] === 'versions' && segments[4] === 'restore') {
        if (method !== 'POST') throw methodNotAllowed('POST');
        restoreVersion(reqCtx, ownerId, decodeSegment(segments[1]), decodeSegment(segments[3]));
        return true;
      }

      // ACL: GET/POST /v1/drive/files/:id/acl, DELETE /v1/drive/files/:id/acl/:principalId
      if (segments.length === 3 && segments[0] === 'files' && segments[2] === 'acl') {
        const fileId = decodeSegment(segments[1]);
        if (method === 'GET') {
          listAcl(reqCtx, ownerId, fileId);
          return true;
        }
        if (method === 'POST') {
          await grantAcl(reqCtx, ownerId, fileId);
          return true;
        }
        throw methodNotAllowed('GET, POST');
      }
      if (segments.length === 4 && segments[0] === 'files' && segments[2] === 'acl') {
        if (method !== 'DELETE') throw methodNotAllowed('DELETE');
        revokeAcl(reqCtx, ownerId, decodeSegment(segments[1]), decodeSegment(segments[3]));
        return true;
      }

      // Share links: GET/POST /v1/drive/files/:id/shares, DELETE /v1/drive/shares/:shareId
      if (segments.length === 3 && segments[0] === 'files' && segments[2] === 'shares') {
        const fileId = decodeSegment(segments[1]);
        if (method === 'GET') {
          listShares(reqCtx, ownerId, fileId);
          return true;
        }
        if (method === 'POST') {
          await createShare(reqCtx, ownerId, fileId);
          return true;
        }
        throw methodNotAllowed('GET, POST');
      }
      if (segments.length === 2 && segments[0] === 'shares') {
        if (method !== 'DELETE') throw methodNotAllowed('DELETE');
        revokeShare(reqCtx, ownerId, decodeSegment(segments[1]));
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
