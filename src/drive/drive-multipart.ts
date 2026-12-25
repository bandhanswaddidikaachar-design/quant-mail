/**
 * Resumable multipart uploads against R2 (S3 API), signed with the single presigner in
 * drive-config.ts. Bytes go from the client straight to R2 with presigned part PUTs. The server
 * creates, lists, completes and aborts the multipart upload. ListParts is the source of truth for
 * which parts arrived, so a client that was interrupted can resume without having reported anything.
 */
import { RouteError, badRequest } from '../route-context.js';
import { DRIVE_HEAD_TIMEOUT_MS, DRIVE_PRESIGN_TTL_SECONDS, presignR2, type DriveConfig } from './drive-config.js';
import type { SigV4PresignResult } from './sigv4.js';

/** R2 requires every part except the last to be at least 5 MiB, and all non-final parts to be equal. */
export const DRIVE_MULTIPART_MIN_PART_BYTES = 5 * 1024 * 1024;
export const DRIVE_MULTIPART_DEFAULT_PART_BYTES = 8 * 1024 * 1024;
export const DRIVE_MULTIPART_MAX_PART_BYTES = 5 * 1024 * 1024 * 1024;
export const DRIVE_MULTIPART_MAX_PARTS = 10_000;
/** A session accepts new part URLs for this long after it was created. */
export const DRIVE_MULTIPART_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export interface MultipartPlan {
  partSize: number;
  partCount: number;
}

export interface R2Part {
  partNumber: number;
  etag: string;
  size: number;
}

/** Fixed part size and count for an object. Throws 400 INVALID_PART_SIZE. */
export function planMultipart(size: number, requestedPartSize?: number): MultipartPlan {
  let partSize = requestedPartSize ?? DRIVE_MULTIPART_DEFAULT_PART_BYTES;
  if (!Number.isSafeInteger(partSize) || partSize < DRIVE_MULTIPART_MIN_PART_BYTES || partSize > DRIVE_MULTIPART_MAX_PART_BYTES) {
    throw badRequest(
      `partSize must be an integer between ${DRIVE_MULTIPART_MIN_PART_BYTES} and ${DRIVE_MULTIPART_MAX_PART_BYTES} bytes`,
      'INVALID_PART_SIZE',
    );
  }
  if (requestedPartSize === undefined && Math.ceil(size / partSize) > DRIVE_MULTIPART_MAX_PARTS) {
    const mib = 1024 * 1024;
    partSize = Math.ceil(Math.ceil(size / DRIVE_MULTIPART_MAX_PARTS) / mib) * mib;
  }
  const partCount = Math.max(1, Math.ceil(size / partSize));
  if (partCount > DRIVE_MULTIPART_MAX_PARTS || partSize > DRIVE_MULTIPART_MAX_PART_BYTES) {
    throw badRequest(`size needs more than ${DRIVE_MULTIPART_MAX_PARTS} parts at this partSize`, 'INVALID_PART_SIZE');
  }
  return { partSize, partCount };
}

/** Byte length of part `n` (1-based): partSize for every part except the last, which holds the rest. */
export function expectedPartBytes(size: number, plan: MultipartPlan, partNumber: number): number {
  return partNumber < plan.partCount ? plan.partSize : size - plan.partSize * (plan.partCount - 1);
}

/** Compares ListParts against the plan. Lists missing part numbers and parts with the wrong size. */
export function checkParts(size: number, plan: MultipartPlan, parts: R2Part[]): { missing: number[]; invalid: number[] } {
  const byNumber = new Map(parts.map((p) => [p.partNumber, p]));
  const missing: number[] = [];
  const invalid: number[] = [];
  for (let n = 1; n <= plan.partCount; n++) {
    const part = byNumber.get(n);
    if (!part) missing.push(n);
    else if (part.size !== expectedPartBytes(size, plan, n)) invalid.push(n);
  }
  for (const p of parts) if (p.partNumber < 1 || p.partNumber > plan.partCount) invalid.push(p.partNumber);
  return { missing, invalid };
}

function decodeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function xmlText(block: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
  return match && match[1] !== undefined ? decodeXml(match[1].trim()) : null;
}

/** Parses the <Part> entries of an S3 ListPartsResult. */
export function parseListParts(xml: string): { parts: R2Part[]; truncated: boolean; nextMarker: string | null } {
  const parts: R2Part[] = [];
  for (const match of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
    const block = match[1] ?? '';
    const partNumber = Number(xmlText(block, 'PartNumber'));
    const size = Number(xmlText(block, 'Size'));
    const etag = xmlText(block, 'ETag');
    if (!Number.isSafeInteger(partNumber) || !Number.isSafeInteger(size) || !etag) continue;
    parts.push({ partNumber, size, etag });
  }
  return { parts, truncated: xmlText(xml, 'IsTruncated') === 'true', nextMarker: xmlText(xml, 'NextPartNumberMarker') };
}

export function completeMultipartXml(parts: R2Part[]): string {
  const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  const body = sorted.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`).join('');
  return `<CompleteMultipartUpload>${body}</CompleteMultipartUpload>`;
}

async function send(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(DRIVE_HEAD_TIMEOUT_MS) });
  } catch {
    throw new RouteError('STORAGE_UNREACHABLE', 502, 'Could not reach storage');
  }
}

/** CreateMultipartUpload. Returns R2's UploadId. */
export async function r2InitMultipart(fetchImpl: typeof fetch, config: DriveConfig, key: string, mime: string, now: Date): Promise<string> {
  const headers = { 'content-type': mime };
  const url = presignR2(config, { method: 'POST', key, now, headers, extraQuery: { uploads: '' } }).url;
  const res = await send(fetchImpl, url, { method: 'POST', headers });
  const xml = await res.text();
  if (!res.ok) throw new RouteError('STORAGE_ERROR', 502, `Storage refused the multipart upload (status ${res.status})`);
  const uploadId = xmlText(xml, 'UploadId');
  if (!uploadId) throw new RouteError('STORAGE_ERROR', 502, 'Storage returned no multipart UploadId');
  return uploadId;
}

/** ListParts, following pagination. Returns null when storage no longer knows the upload (404). */
export async function r2ListParts(fetchImpl: typeof fetch, config: DriveConfig, key: string, uploadId: string, now: Date): Promise<R2Part[] | null> {
  const parts: R2Part[] = [];
  let marker: string | null = null;
  for (let page = 0; page < 20; page++) {
    const extraQuery: Record<string, string> = { uploadId, 'max-parts': '1000' };
    if (marker) extraQuery['part-number-marker'] = marker;
    const url = presignR2(config, { method: 'GET', key, now, extraQuery }).url;
    const res = await send(fetchImpl, url, { method: 'GET' });
    const xml = await res.text();
    if (res.status === 404) return null;
    if (!res.ok) throw new RouteError('STORAGE_ERROR', 502, `Storage could not list parts (status ${res.status})`);
    const parsed = parseListParts(xml);
    parts.push(...parsed.parts);
    if (!parsed.truncated || !parsed.nextMarker) return parts;
    marker = parsed.nextMarker;
  }
  throw new RouteError('STORAGE_ERROR', 502, 'Storage part listing did not terminate');
}

/** CompleteMultipartUpload. 'missing' when storage no longer knows the upload (404). */
export async function r2CompleteMultipart(
  fetchImpl: typeof fetch,
  config: DriveConfig,
  key: string,
  uploadId: string,
  parts: R2Part[],
  now: Date,
): Promise<'ok' | 'missing'> {
  const url = presignR2(config, { method: 'POST', key, now, extraQuery: { uploadId } }).url;
  const res = await send(fetchImpl, url, { method: 'POST', headers: { 'content-type': 'application/xml' }, body: completeMultipartXml(parts) });
  const xml = await res.text();
  if (res.status === 404) return 'missing';
  // S3 can answer 200 with an <Error> body when completion fails part way.
  if (!res.ok || /<Error>/.test(xml)) {
    throw new RouteError('STORAGE_ERROR', 502, `Storage could not complete the multipart upload (status ${res.status})`);
  }
  return 'ok';
}

/** AbortMultipartUpload. True when storage confirms the upload is gone (2xx or 404). Never throws. */
export async function r2AbortMultipart(fetchImpl: typeof fetch, config: DriveConfig, key: string, uploadId: string, now: Date): Promise<boolean> {
  try {
    const url = presignR2(config, { method: 'DELETE', key, now, extraQuery: { uploadId } }).url;
    const res = await fetchImpl(url, { method: 'DELETE', signal: AbortSignal.timeout(DRIVE_HEAD_TIMEOUT_MS) });
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}

/** Presigned UploadPart PUT. Content-Length is signed, so storage rejects a part of the wrong size. */
export function presignPartUpload(
  config: DriveConfig,
  key: string,
  uploadId: string,
  partNumber: number,
  contentLength: number,
  now: Date,
): SigV4PresignResult {
  return presignR2(config, {
    method: 'PUT',
    key,
    now,
    ttlSeconds: DRIVE_PRESIGN_TTL_SECONDS,
    headers: { 'content-length': String(contentLength) },
    extraQuery: { partNumber: String(partNumber), uploadId },
  });
}
