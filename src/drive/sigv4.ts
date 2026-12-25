/**
 * Pure TypeScript AWS SigV4 query-string presigning (S3/R2 compatible), using only node:crypto.
 * No SDK dependency.
 */
import { createHash, createHmac } from 'node:crypto';

export interface SigV4PresignInput {
  method: string;
  /** Host header value, e.g. "examplebucket.s3.amazonaws.com". */
  host: string;
  /** URL scheme. Defaults to https. Plain http is used only for a loopback dev store. */
  scheme?: 'http' | 'https';
  /** Already-encoded canonical URI path, e.g. "/test.txt" or "/bucket/owner/file". */
  canonicalUri: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service: string;
  expiresInSeconds: number;
  /** Presign time. Defaults to now. */
  now?: Date;
  /** Extra headers to sign (lowercase names). `host` is always signed. */
  headers?: Record<string, string>;
  /** Query parameters without the X-Amz-* auth params (e.g. response-content-disposition). */
  extraQuery?: Record<string, string>;
}

export interface SigV4PresignResult {
  url: string;
  amzDate: string;
  credentialScope: string;
  signedHeaders: string;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  expiresAt: Date;
}

/** RFC 3986 percent-encoding used by SigV4 (encodes !'()* which encodeURIComponent leaves alone). */
export function awsUriEncode(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Encodes an object key path, preserving "/" separators. */
export function encodeS3Path(key: string): string {
  return key.split('/').map(awsUriEncode).join('/');
}

export function formatAmzDate(date: Date): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

/** SigV4 signing key: HMAC chain over date, region, service and "aws4_request". */
export function deriveSigningKey(secretAccessKey: string, dateStamp: string, region: string, service: string): Buffer {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

function canonicalQueryString(params: Array<[string, string]>): string {
  return params
    .map(([k, v]) => [awsUriEncode(k), awsUriEncode(v)] as [string, string])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

function canonicalHeadersString(headers: Record<string, string>): { canonical: string; signedHeaders: string } {
  const normalized: Array<[string, string]> = Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, ' ')] as [string, string])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const canonical = normalized.map(([k, v]) => `${k}:${v}\n`).join('');
  const signedHeaders = normalized.map(([k]) => k).join(';');
  return { canonical, signedHeaders };
}

/**
 * Creates an AWS SigV4 presigned URL for the S3 service (UNSIGNED-PAYLOAD).
 */
export function presignSigV4(input: SigV4PresignInput): SigV4PresignResult {
  const now = input.now ?? new Date();
  const amzDate = formatAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;

  const headers: Record<string, string> = { host: input.host };
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    const lower = k.toLowerCase();
    if (lower === 'host' || lower === 'authorization') continue;
    headers[lower] = v;
  }
  const { canonical: canonicalHeaders, signedHeaders } = canonicalHeadersString(headers);

  const query: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${input.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(Math.floor(input.expiresInSeconds))],
    ['X-Amz-SignedHeaders', signedHeaders],
  ];
  for (const [k, v] of Object.entries(input.extraQuery ?? {})) {
    query.push([k, v]);
  }
  const canonicalQuery = canonicalQueryString(query);

  const canonicalRequest = [
    input.method.toUpperCase(),
    input.canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');

  const kSigning = deriveSigningKey(input.secretAccessKey, dateStamp, input.region, input.service);
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const url = `${input.scheme ?? 'https'}://${input.host}${input.canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
  return {
    url,
    amzDate,
    credentialScope,
    signedHeaders,
    canonicalRequest,
    stringToSign,
    signature,
    expiresAt: new Date(now.getTime() + input.expiresInSeconds * 1000),
  };
}
