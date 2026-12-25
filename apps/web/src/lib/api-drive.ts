/**
 * QuantDrive client (first slice). Owned by the web Files workstream.
 *
 * Contract: board #1284 / #1294. Plain fetch + XHR only, no dependency.
 *  - POST   /v1/drive/uploads {name,size,mime,parentId?} -> {uploadId,url,method,headers,expiresAt,quota}
 *  - PUT    <presigned url>  (browser -> R2 directly, no bearer token)
 *  - POST   /v1/drive/uploads/:id/complete -> {file,quota}
 *  - GET    /v1/drive/files?cursor=&limit= -> {files,nextCursor,quota}
 *  - GET    /v1/drive/files/:id/download -> {url,expiresAt}
 *  - DELETE /v1/drive/files/:id -> 204 (completed files)
 *  - DELETE /v1/drive/uploads/:id -> 204 (releases a pending reservation; 409 UPLOAD_COMPLETE if already ready)
 * Every response shape is parsed here so the UI never touches raw JSON.
 */
import { ApiError, request } from './api';
import { formatFileSize, type FileKind } from './api-files';

export type DriveFileStatus = 'pending' | 'ready' | 'infected';

export interface DriveFile {
  id: string;
  name: string;
  size: number;
  mime: string;
  status: DriveFileStatus;
  createdAt: string;
  parentId: string | null;
}

export interface DriveQuota {
  used: number;
  reserved: number;
  limit: number;
  available: number;
}

export interface DriveListPage {
  files: DriveFile[];
  nextCursor: string | null;
  quota: DriveQuota | null;
}

export interface DriveUploadTicket {
  uploadId: string;
  url: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresAt: string | null;
  quota: DriveQuota | null;
}

export const DRIVE_PAGE_SIZE = 50;
/** The backend signs a single PUT, which R2 caps at 5 GiB. */
export const DRIVE_MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;
export const DRIVE_MAX_CONCURRENT_UPLOADS = 3;
export const DRIVE_SETUP_MESSAGE = 'Drive is being set up';
export const DRIVE_FILE_CHANGED_MESSAGE = 'File changed during upload. Choose it again.';
/** Waits before each extra `complete` attempt when storage has not shown the object yet (the PUT may still be landing). */
export const COMPLETE_RETRY_DELAYS_MS: readonly number[] = [500, 1500, 3000];

const MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const MAX_NAME = 255;

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export class UploadAbortedError extends Error {
  constructor() {
    super('Upload canceled');
    this.name = 'UploadAbortedError';
  }
}

export function isUploadAborted(cause: unknown): cause is UploadAbortedError {
  return cause instanceof UploadAbortedError;
}

/** 503 DRIVE_DISABLED: the server has no R2 credentials yet. */
export function isDriveDisabled(cause: unknown): boolean {
  return cause instanceof ApiError && cause.status === 503 && cause.code === 'DRIVE_DISABLED';
}

export function driveErrorMessage(cause: unknown): string {
  if (cause instanceof ApiError) {
    if (isDriveDisabled(cause)) return DRIVE_SETUP_MESSAGE;
    switch (cause.code) {
      case 'QUOTA_EXCEEDED':
        return 'Not enough storage left. Delete some files or upload a smaller one.';
      case 'INVALID_SIZE':
        return 'This file is too large for Drive (5 GB maximum).';
      case 'INVALID_NAME':
        return 'This file name is not allowed.';
      case 'SIZE_MISMATCH':
        return DRIVE_FILE_CHANGED_MESSAGE;
      case 'UPLOAD_NOT_FOUND':
        return 'The upload did not finish. Try again.';
      case 'FILE_NOT_FOUND':
        return 'This file no longer exists.';
      case 'FILE_NOT_READY':
        return 'This file is still being processed. Try again in a moment.';
      case 'RELEASE_PENDING':
        return 'The previous upload is still being cleaned up. Try again in a moment.';
      case 'UPLOAD_NETWORK':
        return 'The upload was interrupted. Check your connection and retry.';
      case 'UPLOAD_REJECTED':
        return 'Storage rejected the upload. Try again.';
      case 'UPLOAD_FAILED':
        return 'Storage could not accept the upload. Try again.';
      default:
        break;
    }
    if (cause.status === 429) {
      return cause.retryAfterSeconds
        ? `Too many requests. Try again in ${cause.retryAfterSeconds} seconds.`
        : 'Too many requests. Try again in a moment.';
    }
    if (cause.status === 0) return 'Cannot reach QuantMail. Check your connection.';
    if (cause.status === 404 || cause.status === 501) return 'Drive is not available yet. Try again in a moment.';
    return cause.message;
  }
  return cause instanceof Error ? cause.message : 'Something went wrong.';
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

/** A name the server accepts: no slashes or control characters, 1 to 255 characters. */
export function driveFileName(raw: string): string {
  let name = (raw ?? '').replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim();
  if (!name) return 'Untitled';
  if (name.length > MAX_NAME) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 20 ? name.slice(dot) : '';
    name = name.slice(0, MAX_NAME - ext.length) + ext;
  }
  return name;
}

/** Lowercased media type without parameters, or octet-stream when the browser gave none. */
export function driveMime(type: string | undefined | null): string {
  const base = (type ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return base && base.length <= 255 && MIME_RE.test(base) ? base : 'application/octet-stream';
}

export function driveKind(mime: string, name: string): FileKind {
  const type = mime.toLowerCase();
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  if (type.startsWith('image/')) return 'image';
  if (type === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (/spreadsheet|ms-excel|text\/csv/.test(type) || ['xls', 'xlsx', 'csv', 'ods', 'numbers'].includes(ext)) return 'spreadsheet';
  if (/presentation|powerpoint/.test(type) || ['ppt', 'pptx', 'odp', 'key'].includes(ext)) return 'presentation';
  if (/zip|x-tar|gzip|x-7z|rar|compressed/.test(type) || ['zip', 'tar', 'gz', '7z', 'rar'].includes(ext)) return 'archive';
  if (/msword|wordprocessingml|opendocument\.text|rtf|^text\//.test(type) || ['doc', 'docx', 'odt', 'rtf', 'txt', 'md'].includes(ext)) return 'document';
  return 'other';
}

export function quotaFraction(quota: Pick<DriveQuota, 'used' | 'reserved' | 'limit'>): number {
  if (!(quota.limit > 0)) return 0;
  return Math.max(0, Math.min(1, (quota.used + quota.reserved) / quota.limit));
}

export function quotaText(quota: Pick<DriveQuota, 'used' | 'reserved' | 'limit'>): string {
  return `${formatFileSize(quota.used + quota.reserved)} of ${formatFileSize(quota.limit)} used`;
}

export type QuotaLevel = 'ok' | 'warn' | 'full';

export function quotaLevel(quota: Pick<DriveQuota, 'used' | 'reserved' | 'limit'>): QuotaLevel {
  const fraction = quotaFraction(quota);
  if (fraction >= 0.95) return 'full';
  if (fraction >= 0.8) return 'warn';
  return 'ok';
}

export function filterDriveFiles(files: readonly DriveFile[], query: string): DriveFile[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...files];
  return files.filter((file) => file.name.toLowerCase().includes(needle));
}

export type DriveViewState = 'loading' | 'disabled' | 'error' | 'empty' | 'no-match' | 'uploads-only' | 'list';

/** Which body the My Drive view shows. Order matters: loading, then 503, then errors, then content. */
export function driveViewState(input: {
  loading: boolean;
  disabled: boolean;
  error: string | null;
  fileCount: number;
  visibleCount: number;
  uploadCount: number;
}): DriveViewState {
  if (input.loading) return 'loading';
  if (input.disabled) return 'disabled';
  if (input.error) return 'error';
  if (input.visibleCount > 0) return 'list';
  if (input.fileCount > 0) return 'no-match';
  return input.uploadCount > 0 ? 'uploads-only' : 'empty';
}

export type UploadStatus = 'queued' | 'signing' | 'uploading' | 'finishing' | 'done' | 'error' | 'canceled';

const ACTIVE_UPLOAD_STATUSES: readonly UploadStatus[] = ['signing', 'uploading', 'finishing'];

export function isUploadActive(status: UploadStatus): boolean {
  return ACTIVE_UPLOAD_STATUSES.includes(status);
}

/** Ids of queued uploads to start now, so that at most `max` uploads run at once. */
export function pickQueuedUploads(rows: readonly { id: string; status: UploadStatus }[], max = DRIVE_MAX_CONCURRENT_UPLOADS): string[] {
  const active = rows.filter((row) => isUploadActive(row.status)).length;
  const slots = Math.max(0, max - active);
  return rows
    .filter((row) => row.status === 'queued')
    .slice(0, slots)
    .map((row) => row.id);
}

export function uploadPercent(row: { status: UploadStatus; size: number; loaded: number }): number {
  if (row.status === 'done') return 100;
  if (!(row.size > 0)) return 0;
  return Math.max(0, Math.min(100, Math.floor((row.loaded / row.size) * 100)));
}

export function uploadStatusText(row: { status: UploadStatus; size: number; loaded: number; error?: string }): string {
  switch (row.status) {
    case 'queued':
      return 'Waiting to start';
    case 'signing':
      return 'Starting…';
    case 'uploading':
      return `${uploadPercent(row)}% · ${formatFileSize(Math.min(row.loaded, row.size))} of ${formatFileSize(row.size)}`;
    case 'finishing':
      return 'Finishing…';
    case 'done':
      return 'Uploaded';
    case 'canceled':
      return 'Canceled';
    case 'error':
      return row.error || 'Upload failed';
  }
}

/** Minimal shapes of the DOM drag data, so the helper runs in tests without a DOM. */
interface DropItemLike {
  kind: string;
  getAsFile(): File | null;
  webkitGetAsEntry?: () => { isDirectory: boolean } | null;
}
interface DropDataLike {
  files?: ArrayLike<File> | null;
  items?: ArrayLike<DropItemLike> | null;
}

/** Files from a drop. Folders are skipped because the browser cannot read them as a single file. */
export function filesFromDataTransfer(data: DropDataLike): { files: File[]; skippedFolders: number } {
  const files: File[] = [];
  let skippedFolders = 0;
  const items = data.items ? Array.from(data.items) : [];
  if (items.length > 0) {
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const entry = item.webkitGetAsEntry?.() ?? null;
      if (entry?.isDirectory) {
        skippedFolders += 1;
        continue;
      }
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    return { files, skippedFolders };
  }
  return { files: data.files ? Array.from(data.files) : [], skippedFolders: 0 };
}

/* ------------------------------------------------------------------ */
/* Response parsing                                                    */
/* ------------------------------------------------------------------ */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function normalizeDriveFile(raw: unknown): DriveFile | null {
  const row = asRecord(raw);
  if (!row || typeof row['id'] !== 'string' || !row['id'] || typeof row['name'] !== 'string') return null;
  const size = Number(row['size']);
  const status = row['status'] === 'pending' || row['status'] === 'infected' ? row['status'] : 'ready';
  return {
    id: row['id'],
    name: row['name'],
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    mime: typeof row['mime'] === 'string' && row['mime'] ? row['mime'] : 'application/octet-stream',
    status,
    createdAt: typeof row['createdAt'] === 'string' ? row['createdAt'] : '',
    parentId: typeof row['parentId'] === 'string' ? row['parentId'] : null,
  };
}

export function normalizeQuota(raw: unknown): DriveQuota | null {
  const row = asRecord(raw);
  if (!row) return null;
  const used = Number(row['used']);
  const limit = Number(row['limit']);
  if (!Number.isFinite(used) || !Number.isFinite(limit)) return null;
  const reserved = Number(row['reserved']);
  const safeReserved = Number.isFinite(reserved) && reserved > 0 ? reserved : 0;
  const available = Number(row['available']);
  return {
    used: Math.max(0, used),
    reserved: safeReserved,
    limit: Math.max(0, limit),
    available: Number.isFinite(available) ? Math.max(0, available) : Math.max(0, limit - used - safeReserved),
  };
}

function httpUrl(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new ApiError(`Drive returned no ${what}.`, 502, 'BAD_RESPONSE');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ApiError(`Drive returned an invalid ${what}.`, 502, 'BAD_RESPONSE');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ApiError(`Drive returned an invalid ${what}.`, 502, 'BAD_RESPONSE');
  }
  return value;
}

/* ------------------------------------------------------------------ */
/* API calls                                                           */
/* ------------------------------------------------------------------ */

export async function listDriveFiles(params: { cursor?: string | null; limit?: number } = {}): Promise<DriveListPage> {
  const query = new URLSearchParams();
  query.set('limit', String(params.limit ?? DRIVE_PAGE_SIZE));
  if (params.cursor) query.set('cursor', params.cursor);
  const data = asRecord(await request<unknown>(`/v1/drive/files?${query.toString()}`));
  const files = Array.isArray(data?.['files'])
    ? (data['files'] as unknown[]).map(normalizeDriveFile).filter((file): file is DriveFile => file !== null)
    : [];
  const next = data?.['nextCursor'];
  return {
    files,
    nextCursor: typeof next === 'string' && next ? next : null,
    quota: normalizeQuota(data?.['quota']),
  };
}

export async function createDriveUpload(input: {
  name: string;
  size: number;
  mime: string;
  parentId?: string | null;
}): Promise<DriveUploadTicket> {
  const body: Record<string, unknown> = { name: input.name, size: input.size, mime: input.mime };
  if (input.parentId) body['parentId'] = input.parentId;
  const data = asRecord(await request<unknown>('/v1/drive/uploads', { method: 'POST', body }));
  const nested = asRecord(data?.['upload']);
  const uploadId = typeof data?.['uploadId'] === 'string' ? data['uploadId'] : typeof nested?.['id'] === 'string' ? nested['id'] : '';
  if (!uploadId) throw new ApiError('Drive returned no upload id.', 502, 'BAD_RESPONSE');
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(asRecord(data?.['headers']) ?? {})) {
    if (typeof value === 'string') headers[key] = value;
  }
  return {
    uploadId,
    url: httpUrl(data?.['url'], 'upload address'),
    method: 'PUT',
    headers,
    expiresAt: typeof data?.['expiresAt'] === 'string' ? data['expiresAt'] : null,
    quota: normalizeQuota(data?.['quota']),
  };
}

export async function completeDriveUpload(uploadId: string): Promise<{ file: DriveFile; quota: DriveQuota | null }> {
  const data = asRecord(
    await request<unknown>(`/v1/drive/uploads/${encodeURIComponent(uploadId)}/complete`, { method: 'POST', body: {} }),
  );
  const file = normalizeDriveFile(data?.['file']);
  if (!file) throw new ApiError('Drive returned no file.', 502, 'BAD_RESPONSE');
  return { file, quota: normalizeQuota(data?.['quota']) };
}

export async function getDriveDownload(id: string): Promise<{ url: string; expiresAt: string | null }> {
  const data = asRecord(await request<unknown>(`/v1/drive/files/${encodeURIComponent(id)}/download`));
  return { url: httpUrl(data?.['url'], 'download address'), expiresAt: typeof data?.['expiresAt'] === 'string' ? data['expiresAt'] : null };
}

export async function deleteDriveFile(id: string): Promise<void> {
  await request<unknown>(`/v1/drive/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/* ------------------------------------------------------------------ */
/* Versions (B2a). Real /v1/drive routes; the server enforces ACLs.    */
/* ------------------------------------------------------------------ */

export interface DriveVersion {
  id: string;
  fileId: string;
  versionNum: number;
  size: number;
  mime: string;
  createdAt: string;
  restoredFromVersionId: string | null;
}

export interface DriveVersionList {
  fileId: string;
  currentVersion: number;
  versions: DriveVersion[];
}

function normalizeVersion(raw: unknown): DriveVersion | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  if (typeof v['id'] !== 'string' || typeof v['fileId'] !== 'string') return null;
  if (!Number.isSafeInteger(v['versionNum']) || (v['versionNum'] as number) < 1) return null;
  if (!Number.isSafeInteger(v['size']) || (v['size'] as number) < 0) return null;
  return {
    id: v['id'],
    fileId: v['fileId'],
    versionNum: v['versionNum'] as number,
    size: v['size'] as number,
    mime: typeof v['mime'] === 'string' ? v['mime'] : 'application/octet-stream',
    createdAt: typeof v['createdAt'] === 'string' ? v['createdAt'] : '',
    restoredFromVersionId: typeof v['restoredFromVersionId'] === 'string' ? v['restoredFromVersionId'] : null,
  };
}

/** Lists a file's versions, newest first. A file the caller cannot read returns a 404 ApiError. */
export async function listDriveVersions(fileId: string): Promise<DriveVersionList> {
  const data = await request<{ fileId?: unknown; currentVersion?: unknown; versions?: unknown }>(
    `/v1/drive/files/${encodeURIComponent(fileId)}/versions`,
  );
  if (!data || !Array.isArray(data.versions)) {
    throw new ApiError('Versions response was malformed', 502, 'INVALID_VERSION_LIST');
  }
  const versions = data.versions.map(normalizeVersion).filter((v): v is DriveVersion => v !== null);
  versions.sort((a, b) => b.versionNum - a.versionNum);
  return {
    fileId,
    currentVersion: typeof data.currentVersion === 'number' ? data.currentVersion : versions[0]?.versionNum ?? 0,
    versions,
  };
}

/** Restores an older version as a new current version. Editors and owners may restore; viewers get 403. */
export async function restoreDriveVersion(fileId: string, versionNum: number): Promise<{ file: DriveFile }> {
  const data = await request<{ file?: unknown }>(
    `/v1/drive/files/${encodeURIComponent(fileId)}/versions/${versionNum}/restore`,
    { method: 'POST', body: {} },
  );
  const file = normalizeDriveFile(data?.file);
  if (!file) throw new ApiError('Restore response was malformed', 502, 'INVALID_RESTORE_RESPONSE');
  return { file };
}

/* ------------------------------------------------------------------ */
/* ACL sharing (B2b). Only the owner may list, grant or revoke.        */
/* ------------------------------------------------------------------ */

export interface DriveGrant {
  id: string;
  fileId: string;
  principalId: string;
  role: 'viewer' | 'editor';
  expiresAt: string | null;
  createdAt: string;
}

function normalizeGrant(raw: unknown): DriveGrant | null {
  if (!raw || typeof raw !== 'object') return null;
  const g = raw as Record<string, unknown>;
  if (typeof g['id'] !== 'string' || typeof g['fileId'] !== 'string' || typeof g['principalId'] !== 'string') return null;
  if (g['role'] !== 'viewer' && g['role'] !== 'editor') return null;
  return {
    id: g['id'],
    fileId: g['fileId'],
    principalId: g['principalId'],
    role: g['role'],
    expiresAt: typeof g['expiresAt'] === 'string' ? g['expiresAt'] : null,
    createdAt: typeof g['createdAt'] === 'string' ? g['createdAt'] : '',
  };
}

function normalizeGrants(raw: unknown): DriveGrant[] {
  if (!Array.isArray(raw)) throw new ApiError('Sharing response was malformed', 502, 'INVALID_GRANT_LIST');
  return raw.map(normalizeGrant).filter((g): g is DriveGrant => g !== null);
}

const aclPath = (fileId: string) => `/v1/drive/files/${encodeURIComponent(fileId)}/acl`;

/** Lists who the file is shared with. Non-owners get 403 (acl_manage is owner-only). */
export async function listDriveGrants(fileId: string): Promise<DriveGrant[]> {
  const data = await request<{ grants?: unknown }>(aclPath(fileId));
  return normalizeGrants(data?.grants);
}

/** Shares the file with one user as viewer or editor. Granting again updates the role. */
export async function grantDriveAccess(
  fileId: string,
  input: { principalEmail: string; role: 'viewer' | 'editor'; expiresAt?: string | null },
): Promise<DriveGrant[]> {
  const body: Record<string, unknown> = { principalType: 'user', principalEmail: input.principalEmail, role: input.role };
  if (input.expiresAt) body['expiresAt'] = input.expiresAt;
  const data = await request<{ grants?: unknown }>(aclPath(fileId), { method: 'POST', body });
  return normalizeGrants(data?.grants);
}

/** Removes one user's access. */
export async function revokeDriveAccess(fileId: string, principalId: string): Promise<DriveGrant[]> {
  const data = await request<{ grants?: unknown }>(`${aclPath(fileId)}/${encodeURIComponent(principalId)}`, {
    method: 'DELETE',
  });
  return normalizeGrants(data?.grants);
}

/** Starts the browser download through the presigned GET (the server signs Content-Disposition: attachment). */
export async function downloadDriveFile(file: Pick<DriveFile, 'id' | 'name'>): Promise<void> {
  const { url } = await getDriveDownload(file.id);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = file.name || 'download';
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

/* ------------------------------------------------------------------ */
/* Upload                                                              */
/* ------------------------------------------------------------------ */

/** Headers the browser sets itself or that must never go to storage. */
const UNSETTABLE_PUT_HEADERS = new Set([
  'content-length',
  'host',
  'connection',
  'origin',
  'referer',
  'cookie',
  'user-agent',
  'accept-encoding',
  'authorization',
]);

export interface PutOptions {
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number) => void;
  contentType?: string;
  /** Test seam. Defaults to `new XMLHttpRequest()`. */
  createXhr?: () => XMLHttpRequest;
}

/**
 * PUTs the bytes straight to the presigned URL with XHR (fetch has no upload progress). The session
 * bearer token is never sent: the URL is already signed, and storage is a different origin.
 */
export function putToPresignedUrl(
  ticket: Pick<DriveUploadTicket, 'url' | 'headers'>,
  body: Blob,
  options: PutOptions = {},
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new UploadAbortedError());
      return;
    }
    const xhr = (options.createXhr ?? (() => new XMLHttpRequest()))();
    let settled = false;
    const onAbort = (): void => {
      xhr.abort();
      settle(() => reject(new UploadAbortedError()));
    };
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', onAbort);
      fn();
    };

    xhr.open('PUT', ticket.url, true);
    let hasContentType = false;
    for (const [name, value] of Object.entries(ticket.headers)) {
      const lower = name.toLowerCase();
      if (UNSETTABLE_PUT_HEADERS.has(lower)) continue;
      if (lower === 'content-type') hasContentType = true;
      xhr.setRequestHeader(name, value);
    }
    if (!hasContentType) xhr.setRequestHeader('Content-Type', options.contentType ?? (body.type || 'application/octet-stream'));

    xhr.upload.onprogress = (event: ProgressEvent) => {
      if (event.lengthComputable) options.onProgress?.(event.loaded, event.total);
    };
    xhr.onload = () =>
      settle(() => {
        if (xhr.status >= 200 && xhr.status < 300) {
          options.onProgress?.(body.size, body.size);
          resolve();
          return;
        }
        const rejected = xhr.status === 401 || xhr.status === 403;
        reject(
          new ApiError(
            `Storage answered ${xhr.status}.`,
            xhr.status,
            rejected ? 'UPLOAD_REJECTED' : 'UPLOAD_FAILED',
          ),
        );
      });
    const failed = (): void => settle(() => reject(new ApiError('Upload interrupted.', 0, 'UPLOAD_NETWORK')));
    xhr.onerror = failed;
    xhr.ontimeout = failed;
    xhr.onabort = () => settle(() => reject(new UploadAbortedError()));
    options.signal?.addEventListener('abort', onAbort, { once: true });
    xhr.send(body);
  });
}

/** SIZE_MISMATCH is final: the server dropped the upload, and the same file would mismatch again. */
export function isFinalUploadError(cause: unknown): boolean {
  return cause instanceof ApiError && cause.code === 'SIZE_MISMATCH';
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UploadAbortedError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new UploadAbortedError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * `complete`, retried alone (same upload id, no new reservation) while storage answers 409
 * UPLOAD_NOT_FOUND, because a PUT that just finished may not be visible yet.
 */
async function completeWithBackoff(
  uploadId: string,
  signal: AbortSignal | undefined,
  delays: readonly number[],
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
): Promise<{ file: DriveFile; quota: DriveQuota | null }> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await completeDriveUpload(uploadId);
    } catch (cause) {
      const missing = cause instanceof ApiError && cause.status === 409 && cause.code === 'UPLOAD_NOT_FOUND';
      const wait = delays[attempt];
      if (!missing || wait === undefined) throw cause;
      await sleep(wait, signal);
    }
  }
}

/**
 * Frees the quota reservation of an upload that will not finish: DELETE /v1/drive/uploads/:id.
 * Resolves true when the reservation is gone: 204, 404 (already released) or 409 UPLOAD_COMPLETE (it
 * became a real file, so there is nothing to release). Resolves false for any other failure (network,
 * 429, 5xx), meaning the reservation may still be held. Never throws.
 */
export async function tryReleaseDriveUpload(uploadId: string): Promise<boolean> {
  try {
    await request<unknown>(`/v1/drive/uploads/${encodeURIComponent(uploadId)}`, { method: 'DELETE' });
    return true;
  } catch (cause) {
    if (cause instanceof ApiError && (cause.status === 404 || cause.code === 'UPLOAD_COMPLETE')) return true;
    return false;
  }
}

/** Best effort wrapper around {@link tryReleaseDriveUpload}. Callers that must know the outcome use that one. */
export async function releaseDriveUpload(uploadId: string): Promise<void> {
  await tryReleaseDriveUpload(uploadId);
}

/** State that survives a failed attempt, so Retry knows where to resume. */
export interface DriveUploadJob {
  uploadId?: string;
  /** The bytes reached storage. A retry then only repeats `complete`. */
  putDone: boolean;
  /**
   * An abandoned upload whose release failed, so its reservation may still be held. The next attempt
   * must release it successfully before it signs a new upload, so reservations never stack.
   */
  pendingRelease?: string;
}

export interface DriveUploadHooks {
  onStage?: (stage: 'signing' | 'uploading' | 'finishing') => void;
  onProgress?: (loaded: number, total: number) => void;
}

export interface RunUploadOptions {
  signal?: AbortSignal;
  parentId?: string | null;
  hooks?: DriveUploadHooks;
  createXhr?: () => XMLHttpRequest;
  /** Test seams for the `complete` backoff. */
  completeDelaysMs?: readonly number[];
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * sign -> PUT -> complete. On failure before the bytes land, or on cancel, the reservation is released
 * so a retry starts clean. After a successful PUT, a retry repeats only `complete`. A 409
 * UPLOAD_NOT_FOUND on `complete` is retried with backoff first. If the object still is not there, the
 * old reservation is released (DELETE) before any new upload is signed, so reservations never stack.
 * SIZE_MISMATCH is final: the server already dropped the upload. If a release fails, the id is kept on
 * `job.pendingRelease` and the next attempt retries it first. While it still fails, the attempt stops
 * with the retriable RELEASE_PENDING error and signs nothing.
 */
export async function runDriveUpload(
  file: File,
  job: DriveUploadJob,
  options: RunUploadOptions = {},
): Promise<{ file: DriveFile; quota: DriveQuota | null }> {
  const { signal, hooks } = options;
  const throwIfAborted = (): void => {
    if (signal?.aborted) throw new UploadAbortedError();
  };
  try {
    throwIfAborted();
    if (job.pendingRelease) {
      hooks?.onStage?.('signing');
      if (!(await tryReleaseDriveUpload(job.pendingRelease))) {
        throw new ApiError('The previous upload could not be cleaned up yet.', 0, 'RELEASE_PENDING');
      }
      job.pendingRelease = undefined;
      throwIfAborted();
    }
    if (!job.putDone || !job.uploadId) {
      hooks?.onStage?.('signing');
      const mime = driveMime(file.type);
      const ticket = await createDriveUpload({ name: driveFileName(file.name), size: file.size, mime, parentId: options.parentId });
      job.uploadId = ticket.uploadId;
      throwIfAborted();
      hooks?.onStage?.('uploading');
      await putToPresignedUrl(ticket, file, {
        signal,
        contentType: mime,
        onProgress: hooks?.onProgress,
        createXhr: options.createXhr,
      });
      job.putDone = true;
    }
    throwIfAborted();
    hooks?.onStage?.('finishing');
    return await completeWithBackoff(job.uploadId, signal, options.completeDelaysMs ?? COMPLETE_RETRY_DELAYS_MS, options.sleep ?? sleepAbortable);
  } catch (cause) {
    const code = cause instanceof ApiError ? cause.code : '';
    // The release that was already pending is still pending: nothing new was signed, nothing to reset.
    if (code === 'RELEASE_PENDING') throw cause;
    // SIZE_MISMATCH: the server already dropped the row. Missing object: the PUT did not stick.
    const restart = isUploadAborted(cause) || !job.putDone || code === 'SIZE_MISMATCH' || code === 'UPLOAD_NOT_FOUND';
    if (restart) {
      const id = job.uploadId;
      job.uploadId = undefined;
      job.putDone = false;
      // Awaited, so a retry can never sign a new upload while the old reservation is still held.
      // If the release fails, remember the id: the next attempt retries it before signing.
      if (id && code !== 'SIZE_MISMATCH' && !(await tryReleaseDriveUpload(id))) job.pendingRelease = id;
    }
    throw cause;
  }
}

/* ------------------------------------------------------------------ */
/* Share links (B2c). The token is returned once, at create time.     */
/* ------------------------------------------------------------------ */

export interface DriveShare {
  id: string;
  fileId: string;
  role: string;
  allowDownload: boolean;
  hasPassword: boolean;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
}

export interface DriveShareCreated {
  share: DriveShare;
  /** Shown once. The server keeps only a hash of it. */
  token: string;
  /** Public resolve path, for example /v1/drive/shares/resolve/<token>. */
  resolvePath: string;
}

function normalizeShare(raw: unknown): DriveShare | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (typeof s['id'] !== 'string' || typeof s['fileId'] !== 'string') return null;
  if (typeof s['expiresAt'] !== 'string') return null;
  return {
    id: s['id'],
    fileId: s['fileId'],
    role: typeof s['role'] === 'string' ? s['role'] : 'viewer',
    allowDownload: s['allowDownload'] !== false,
    hasPassword: s['hasPassword'] === true,
    expiresAt: s['expiresAt'],
    revokedAt: typeof s['revokedAt'] === 'string' ? s['revokedAt'] : null,
    createdAt: typeof s['createdAt'] === 'string' ? s['createdAt'] : '',
  };
}

/** Active and revoked links for one file. Only the owner may list them (share_manage). */
export async function listDriveShares(fileId: string): Promise<DriveShare[]> {
  const data = await request<{ shares?: unknown }>(`/v1/drive/files/${encodeURIComponent(fileId)}/shares`);
  if (!Array.isArray(data?.shares)) throw new ApiError('Share list was malformed', 502, 'INVALID_SHARE_LIST');
  return data.shares.map(normalizeShare).filter((s): s is DriveShare => s !== null);
}

export async function createDriveShare(
  fileId: string,
  input: { expiresInSeconds: number; allowDownload: boolean; password?: string },
): Promise<DriveShareCreated> {
  const body: Record<string, unknown> = { expiresInSeconds: input.expiresInSeconds, allowDownload: input.allowDownload };
  if (input.password) body['password'] = input.password;
  const data = await request<{ share?: unknown; token?: unknown; resolvePath?: unknown }>(
    `/v1/drive/files/${encodeURIComponent(fileId)}/shares`,
    { method: 'POST', body },
  );
  const share = normalizeShare(data?.share);
  if (!share || typeof data?.token !== 'string' || typeof data?.resolvePath !== 'string') {
    throw new ApiError('Share response was malformed', 502, 'INVALID_SHARE_RESPONSE');
  }
  return { share, token: data.token, resolvePath: data.resolvePath };
}

/** Revokes one link. Returns the file's remaining list so the panel can refresh. */
export async function revokeDriveShare(shareId: string): Promise<void> {
  await request(`/v1/drive/shares/${encodeURIComponent(shareId)}`, { method: 'DELETE' });
}
