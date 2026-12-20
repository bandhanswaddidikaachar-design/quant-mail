/**
 * QuantMail Sovereign Mail Engine
 *
 * A zero-dependency, fully in-house mail transport:
 *  - RFC 6376 DKIM signing and verification (relaxed/relaxed, rsa-sha256)
 *  - RFC 5321 direct-to-MX SMTP delivery with STARTTLS and retry queue
 *  - RFC 5321 inbound SMTP server (MX) with local-domain routing
 *
 * No third-party mail API (Resend/SES/Postmark) and no external MTA binary is
 * required: QuantMail owns the whole delivery path.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  createSign,
  createVerify,
  randomUUID,
} from 'node:crypto';
import { promises as dns } from 'node:dns';
import {
  connect as netConnect,
  createServer as createTcpServer,
  isIP,
  type Server as TcpServer,
  type Socket,
} from 'node:net';
import { hostname as osHostname } from 'node:os';
import { connect as tlsConnect, createSecureContext, TLSSocket } from 'node:tls';

import {
  assertAttachmentsWithinLimit,
  normalizeBase64,
  type OutgoingAttachment,
} from './attachment-limits.js';
import { buildMimeMessage, isPrivateNetworkAddress, privateHostsAllowed } from './multi-account-sync.js';
import {
  MoxAdapterError,
  parseEmailAddress,
  type MoxClientPort,
  type MoxHealthResult,
  type MoxSendRequest,
  type MoxSendResult,
  type MoxSuppressionEntry,
} from './mox-adapter.js';

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function stripCrLf(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const CP1252_BYTE_BY_CHAR: Readonly<Record<string, number>> = {
  '\u20AC': 0x80,
  '\u201A': 0x82,
  '\u0192': 0x83,
  '\u201E': 0x84,
  '\u2026': 0x85,
  '\u2020': 0x86,
  '\u2021': 0x87,
  '\u02C6': 0x88,
  '\u2030': 0x89,
  '\u0160': 0x8a,
  '\u2039': 0x8b,
  '\u0152': 0x8c,
  '\u017D': 0x8e,
  '\u2018': 0x91,
  '\u2019': 0x92,
  '\u201C': 0x93,
  '\u201D': 0x94,
  '\u2022': 0x95,
  '\u2013': 0x96,
  '\u2014': 0x97,
  '\u02DC': 0x98,
  '\u2122': 0x99,
  '\u0161': 0x9a,
  '\u203A': 0x9b,
  '\u0153': 0x9c,
  '\u017E': 0x9e,
  '\u0178': 0x9f,
};

function mojibakeCharToByte(ch: string): number {
  const code = ch.codePointAt(0);
  if (code === undefined) return -1;
  if (code <= 0xff) return code;
  return CP1252_BYTE_BY_CHAR[ch] ?? -1;
}

/**
 * Repairs UTF-8 bytes that were decoded as latin1/Windows-1252 (e.g. "â€”" -> "—",
 * "Ã©" -> "é"). Only valid, multi-byte UTF-8 sequences are rewritten; ordinary
 * Latin-1 text such as "Café" is left untouched.
 */
export function repairUtf8Mojibake(value: string): string {
  if (!/[\u00c2-\u00f4]/.test(value)) return value;
  let current = value;
  for (let pass = 0; pass < 3; pass += 1) {
    let out = '';
    let changed = false;
    for (let i = 0; i < current.length; i += 1) {
      const lead = current.charCodeAt(i);
      if (lead < 0xc2 || lead > 0xf4) {
        out += current[i];
        continue;
      }
      let length = 2;
      let minSecond = 0x80;
      let maxSecond = 0xbf;
      if (lead <= 0xdf) {
        length = 2;
      } else if (lead <= 0xef) {
        length = 3;
        if (lead === 0xe0) minSecond = 0xa0;
        if (lead === 0xed) maxSecond = 0x9f;
      } else {
        length = 4;
        if (lead === 0xf0) minSecond = 0x90;
        if (lead === 0xf4) maxSecond = 0x8f;
      }
      const bytes: number[] = [lead];
      let valid = true;
      for (let j = 1; j < length; j += 1) {
        const ch = current[i + j];
        if (!ch) {
          valid = false;
          break;
        }
        const next = mojibakeCharToByte(ch);
        if (next < 0x80 || next > 0xbf || (j === 1 && (next < minSecond || next > maxSecond))) {
          valid = false;
          break;
        }
        bytes.push(next);
      }
      if (!valid) {
        out += current[i];
        continue;
      }
      try {
        const decoded = STRICT_UTF8_DECODER.decode(Uint8Array.from(bytes));
        const codePoint = decoded.codePointAt(0) ?? 0;
        if (decoded.length === 0 || codePoint < 0x20 || codePoint === 0x7f || decoded.includes('\uFFFD')) {
          out += current[i];
          continue;
        }
        out += decoded;
        i += length - 1;
        changed = true;
      } catch {
        out += current[i];
      }
    }
    if (!changed || out === current) return current;
    current = out;
  }
  return current;
}

function normalizeMimeCharset(raw: string): string {
  const cleaned = (raw ?? '').trim().replace(/^["']|["']$/g, '').toLowerCase();
  const star = cleaned.indexOf('*');
  return (star === -1 ? cleaned : cleaned.slice(0, star)).trim();
}

const UTF8_CHARSETS = new Set(['', 'utf-8', 'utf8', 'utf_8', 'csutf8', 'unicode-1-1-utf-8']);
const CP1252_DECODE_EXTRA: Readonly<Record<number, string>> = {
  0x80: '\u20AC', 0x82: '\u201A', 0x83: '\u0192', 0x84: '\u201E', 0x85: '\u2026',
  0x86: '\u2020', 0x87: '\u2021', 0x88: '\u02C6', 0x89: '\u2030', 0x8a: '\u0160',
  0x8b: '\u2039', 0x8c: '\u0152', 0x8e: '\u017D', 0x91: '\u2018', 0x92: '\u2019',
  0x93: '\u201C', 0x94: '\u201D', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
  0x98: '\u02DC', 0x99: '\u2122', 0x9a: '\u0161', 0x9b: '\u203A', 0x9c: '\u0153',
  0x9e: '\u017E', 0x9f: '\u0178',
};
const CP1252_CHARSETS = new Set([
  'windows-1252',
  'cp1252',
  'x-cp1252',
  'iso-8859-1',
  'iso8859-1',
  'iso_8859-1',
  'latin1',
  'latin-1',
  'us-ascii',
  'ascii',
  'ansi_x3.4-1968',
]);

function decodeCp1252Bytes(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    out += CP1252_DECODE_EXTRA[byte] ?? String.fromCharCode(byte);
  }
  return out;
}

function decodeMimeBytes(bytes: Uint8Array, charset: string): string {
  const cs = normalizeMimeCharset(charset);
  if (UTF8_CHARSETS.has(cs)) {
    try {
      return STRICT_UTF8_DECODER.decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
  if (CP1252_CHARSETS.has(cs)) return decodeCp1252Bytes(bytes);
  try {
    return new TextDecoder(cs).decode(bytes);
  } catch {
    try {
      return Buffer.from(bytes).toString('utf8');
    } catch {
      return '';
    }
  }
}

function decodeQEncodedBytes(data: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < data.length; i += 1) {
    const ch = data[i] ?? '';
    if (ch === '_') {
      bytes.push(0x20);
    } else if (ch === '=' && /^[0-9a-fA-F]{2}$/.test(data.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(data.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (ch.charCodeAt(0) <= 0x7f) {
      bytes.push(ch.charCodeAt(0));
    } else {
      for (const byte of Buffer.from(ch, 'utf8')) bytes.push(byte);
    }
  }
  return Uint8Array.from(bytes);
}

function decodeBEncodedBytes(data: string): Uint8Array {
  const cleaned = data.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(Buffer.from(cleaned, 'base64'));
}

type MimeHeaderToken =
  | { kind: 'text'; value: string }
  | { kind: 'word'; charset: string; encoding: 'B' | 'Q'; data: string; raw: string };

/**
 * Decodes RFC 2047 encoded words in MIME headers with charset-aware byte decoding,
 * adjacent/folded word joining, and conservative UTF-8 mojibake repair.
 */
export function decodeMimeHeader(input: string): string {
  if (typeof input !== 'string' || input.length === 0) return '';
  const unfolded = input.replace(/\r?\n[ \t]+/g, ' ');
  if (!unfolded.includes('=?')) return repairUtf8Mojibake(unfolded);

  const wordRe = /=\?([^?\s]+)\?([bBqQ])\?([^?]*)\?=/g;
  const tokens: MimeHeaderToken[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = wordRe.exec(unfolded)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ kind: 'text', value: unfolded.slice(lastIndex, match.index) });
    }
    tokens.push({
      kind: 'word',
      charset: match[1] ?? 'utf-8',
      encoding: (match[2] ?? 'B').toUpperCase() === 'Q' ? 'Q' : 'B',
      data: match[3] ?? '',
      raw: match[0],
    });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < unfolded.length) {
    tokens.push({ kind: 'text', value: unfolded.slice(lastIndex) });
  }

  const trimmed: MimeHeaderToken[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const previous = trimmed[trimmed.length - 1];
    const next = tokens[i + 1];
    if (token.kind === 'text' && /^\s*$/.test(token.value) && previous?.kind === 'word' && next?.kind === 'word') {
      continue;
    }
    trimmed.push(token);
  }

  let out = '';
  let index = 0;
  while (index < trimmed.length) {
    const token = trimmed[index]!;
    if (token.kind === 'text') {
      out += token.value;
      index += 1;
      continue;
    }
    const charset = normalizeMimeCharset(token.charset);
    const parts: Uint8Array[] = [];
    let rawFallback = '';
    let cursor = index;
    while (cursor < trimmed.length) {
      const word = trimmed[cursor]!;
      if (word.kind !== 'word' || normalizeMimeCharset(word.charset) !== charset) break;
      try {
        parts.push(word.encoding === 'B' ? decodeBEncodedBytes(word.data) : decodeQEncodedBytes(word.data));
      } catch {
        rawFallback += word.raw;
      }
      cursor += 1;
    }
    if (rawFallback.length > 0 || parts.length === 0) {
      out += rawFallback;
    } else {
      const total = parts.reduce((sum, part) => sum + part.length, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const part of parts) {
        merged.set(part, offset);
        offset += part.length;
      }
      out += decodeMimeBytes(merged, charset);
    }
    index = cursor;
  }
  return repairUtf8Mojibake(out);
}

export const decodeRfc2047Header = decodeMimeHeader;

/** Decodes base64 / quoted-printable MIME bodies using the declared charset. */
export function decodeTransferEncodedText(
  input: string,
  encoding: string | undefined,
  charset = 'utf-8',
): string {
  const enc = (encoding ?? '').trim().toLowerCase();
  if (enc === 'base64') {
    try {
      const bytes = decodeBEncodedBytes(input);
      return repairUtf8Mojibake(decodeMimeBytes(bytes, charset));
    } catch {
      return input;
    }
  }
  if (enc === 'quoted-printable') {
    const unwrapped = input.replace(/=\r?\n/g, '');
    const bytes: number[] = [];
    for (let i = 0; i < unwrapped.length; i += 1) {
      const ch = unwrapped[i] ?? '';
      if (ch === '=' && /^[0-9a-fA-F]{2}$/.test(unwrapped.slice(i + 1, i + 3))) {
        bytes.push(Number.parseInt(unwrapped.slice(i + 1, i + 3), 16));
        i += 2;
      } else if (ch.charCodeAt(0) <= 0x7f) {
        bytes.push(ch.charCodeAt(0));
      } else {
        for (const byte of Buffer.from(ch, 'utf8')) bytes.push(byte);
      }
    }
    return repairUtf8Mojibake(decodeMimeBytes(Uint8Array.from(bytes), charset));
  }
  return repairUtf8Mojibake(input);
}

/**
 * True when a relay refused the sender address itself (envelope or header From),
 * e.g. OCI Email Delivery: "535 Authorization failed: Envelope From address <x> not authorized".
 */
function isSenderNotAuthorized(error: unknown): boolean {
  if (!(error instanceof MoxAdapterError)) return false;
  if (error.code !== 'SMTP_MAIL_FROM_REJECTED' && error.code !== 'SMTP_MESSAGE_REJECTED') return false;
  return /from address .*not authori[sz]ed/i.test(error.message);
}

/**
 * True when a server refused the message because of its size (RFC 3463 5.3.4, or a
 * 5xx reply that says so). Another attempt with the same bytes cannot succeed.
 */
function isMessageTooLarge(error: unknown): boolean {
  if (!(error instanceof MoxAdapterError)) return false;
  if (error.code === 'MESSAGE_TOO_LARGE') return true;
  if (!['SMTP_MESSAGE_REJECTED', 'SMTP_DATA_REJECTED', 'SMTP_MAIL_FROM_REJECTED'].includes(error.code)) return false;
  if (!/\(5\d\d\)/.test(error.message)) return false;
  return /\b5\.3\.4\b|too (large|big)|exceeds? (the )?(maximum|max|size|limit)|size (limit|exceeded)|message size/i.test(
    error.message,
  );
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function messageTooLargeError(sizeBytes: number, limitBytes?: number): MoxAdapterError {
  const limit = limitBytes !== undefined ? ` External delivery accepts at most ${formatMegabytes(limitBytes)}.` : '';
  return new MoxAdapterError(
    'MESSAGE_TOO_LARGE',
    `This message is ${formatMegabytes(sizeBytes)} after encoding, too large for external recipients.${limit} Share large files from Files instead.`,
    413,
  );
}

export type SmtpRejection = { recipient: string; code: string; message: string };

/** 5xx replies are permanent (RFC 5321 s4.2.1); anything else is worth another try later. */
function splitRejections(rejected: SmtpRejection[]): { permanent: SmtpRejection[]; temporary: SmtpRejection[] } {
  const permanent = rejected.filter((entry) => /^5\d\d$/.test(entry.code));
  const temporary = rejected.filter((entry) => !/^5\d\d$/.test(entry.code));
  return { permanent, temporary };
}

/**
 * True for "this mailbox does not exist" (5.1.x) answers. Those are final: another
 * route (a relay) would get the same answer, so the recipient bounces instead.
 */
function isMailboxUnknown(entry: SmtpRejection): boolean {
  if (!/^55[0-3]$/.test(entry.code)) return false;
  if (/\b5\.1\.[0-9]\b/.test(entry.message)) return true;
  return /no such (user|mailbox|recipient)|user unknown|unknown (user|recipient)|mailbox (unavailable|not found)|does not exist/i.test(
    entry.message,
  );
}

function describeRejections(rejected: SmtpRejection[]): string {
  return rejected.map((entry) => `${entry.recipient}: ${entry.code} ${entry.message}`.trim()).join('; ');
}

/**
 * Checks whether an outbound TCP connection to host:port opens. Used to find out if the
 * network allows direct-to-MX delivery on port 25 before routing real mail that way.
 */
export function probeSmtpPort(host: string, port = 25, timeoutMs = 5_000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (open: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    const socket = netConnect({ host, port }, () => finish(true));
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.on('error', () => finish(false));
  });
}

function domainOf(address: string): string {
  const parsed = parseEmailAddress(address);
  const email = parsed?.address ?? address;
  const at = email.lastIndexOf('@');
  return at === -1 ? '' : email.slice(at + 1).trim().toLowerCase();
}

function splitMessage(raw: string): { headers: Array<{ name: string; value: string; raw: string }>; body: string } {
  const normalized = raw.replace(/\r?\n/g, '\r\n');
  const separator = normalized.indexOf('\r\n\r\n');
  const headerBlock = separator === -1 ? normalized : normalized.slice(0, separator);
  const body = separator === -1 ? '' : normalized.slice(separator + 4);

  const headers: Array<{ name: string; value: string; raw: string }> = [];
  let current: { name: string; value: string; raw: string } | null = null;

  for (const line of headerBlock.split('\r\n')) {
    if (/^[ \t]/.test(line) && current) {
      current.value += ` ${line.trim()}`;
      current.raw += `\r\n${line}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    current = {
      name: line.slice(0, colon).trim(),
      value: line.slice(colon + 1).trim(),
      raw: line,
    };
    headers.push(current);
  }

  return { headers, body };
}

function dropHeaders(raw: string, namesToDrop: string[]): string {
  const drop = new Set(namesToDrop.map((n) => n.toLowerCase()));
  const { headers, body } = splitMessage(raw);
  const kept = headers.filter((h) => !drop.has(h.name.toLowerCase())).map((h) => h.raw);
  return `${kept.join('\r\n')}\r\n\r\n${body}`;
}

// ---------------------------------------------------------------------------
// Outgoing attachments (multipart/mixed wrapping)
// ---------------------------------------------------------------------------

/** Send input accepted by the sovereign engine: the mox request plus base64 attachments. */
export interface SovereignSendRequest extends MoxSendRequest {
  attachments?: OutgoingAttachment[];
}

function wrapBase64Lines(value: string): string {
  return (value.match(/.{1,76}/g) ?? []).join('\r\n');
}

function isAscii(value: string): boolean {
  return /^[\x20-\x7e]*$/.test(value);
}

/** RFC 2231 ext-value: percent-encode everything outside attr-char. */
function rfc2231Encode(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function quoteParam(value: string): string {
  return `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/** `filename=` parameter; RFC 2231-encoded (`filename*=UTF-8''...`) for non-ASCII names. */
export function encodeFilenameParam(name: string, param = 'filename'): string {
  const clean = stripCrLf(name);
  return isAscii(clean) ? `${param}=${quoteParam(clean)}` : `${param}*=UTF-8''${rfc2231Encode(clean)}`;
}

function contentTypeName(name: string): string {
  const clean = stripCrLf(name);
  return isAscii(clean)
    ? `name=${quoteParam(clean)}`
    : `name="=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?="`;
}

function safeContentType(value: string | undefined): string {
  const clean = stripCrLf(value ?? '').toLowerCase();
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(clean) ? clean : 'application/octet-stream';
}

/**
 * Wraps a single-part or multipart/alternative RFC 5322 message into
 * multipart/mixed with one base64 part per attachment. Returns `raw`
 * unchanged when there are no attachments.
 */
export function applyOutgoingAttachments(raw: string, attachments: OutgoingAttachment[] | undefined): string {
  if (!attachments || attachments.length === 0) return raw;

  const separator = raw.indexOf('\r\n\r\n');
  const headerBlock = separator === -1 ? raw : raw.slice(0, separator);
  const body = separator === -1 ? '' : raw.slice(separator + 4);

  const outer: string[] = [];
  const inner: string[] = [];
  let target = outer;
  for (const line of headerBlock.split('\r\n')) {
    if (!/^[ \t]/.test(line)) target = /^content-(type|transfer-encoding):/i.test(line) ? inner : outer;
    target.push(line);
  }
  if (inner.length === 0) inner.push('Content-Type: text/plain; charset="utf-8"');

  const boundary = `quant-mixed-${randomUUID()}`;
  const parts: string[] = [`--${boundary}`, ...inner, '', body];

  for (const att of attachments) {
    const filename = att.filename;
    const disposition = att.inline ? 'inline' : 'attachment';
    parts.push(
      `--${boundary}`,
      `Content-Type: ${safeContentType(att.contentType)}; ${contentTypeName(filename)}`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: ${disposition}; ${encodeFilenameParam(filename)}`,
    );
    const cid = att.contentId ? stripCrLf(att.contentId).replace(/^<|>$/g, '') : '';
    if (att.inline && cid) parts.push(`Content-ID: <${cid}>`);
    parts.push('', wrapBase64Lines(normalizeBase64(att.content)));
  }
  parts.push(`--${boundary}--`, '');

  return [...outer, `Content-Type: multipart/mixed; boundary="${boundary}"`, '', ...parts].join('\r\n');
}

// ---------------------------------------------------------------------------
// RFC 6376 canonicalization
// ---------------------------------------------------------------------------

export function canonicalizeHeaderRelaxed(name: string, value: string): string {
  const lowered = name.trim().toLowerCase();
  const unfolded = value.replace(/\r?\n(?=[ \t])/g, ' ');
  const compressed = unfolded.replace(/[ \t]+/g, ' ').trim();
  return `${lowered}:${compressed}`;
}

export function canonicalizeBodyRelaxed(body: string): string {
  const lines = body.replace(/\r?\n/g, '\n').split('\n');
  const cleaned = lines.map((line) => line.replace(/[ \t]+/g, ' ').replace(/[ \t]+$/, ''));
  while (cleaned.length > 0 && cleaned[cleaned.length - 1] === '') cleaned.pop();
  if (cleaned.length === 0) return '\r\n';
  return `${cleaned.join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------------------
// DKIM signing / verification
// ---------------------------------------------------------------------------

export interface DkimSignOptions {
  domain: string;
  selector: string;
  privateKeyPem: string;
  /** Header names to sign, in signing order. Missing headers are skipped. */
  headers?: string[];
  /** Unix seconds; injectable for deterministic tests. */
  timestamp?: number;
}

const DEFAULT_DKIM_HEADERS = [
  'from',
  'to',
  'cc',
  'subject',
  'date',
  'message-id',
  'mime-version',
  'content-type',
  'list-unsubscribe',
  'list-unsubscribe-post',
  'reply-to',
  'in-reply-to',
  'references',
];

/**
 * Adds a `DKIM-Signature` header to an RFC 5322 message. The signature is
 * always emitted with `b=` as the final tag so verification can truncate it.
 */
export function signDkimMessage(rawMessage: string, options: DkimSignOptions): string {
  const { headers, body } = splitMessage(rawMessage);
  const bodyHash = createHash('sha256').update(canonicalizeBodyRelaxed(body), 'utf8').digest('base64');

  const requested = (options.headers ?? DEFAULT_DKIM_HEADERS).map((h) => h.toLowerCase());
  const present = new Set(headers.map((h) => h.name.toLowerCase()));
  const signedNames = requested.filter((name) => present.has(name));

  const signedHeaderLines = signedNames.map((name) => {
    // RFC 6376 §5.4.2: for repeated headers, sign the last instance.
    const match = [...headers].reverse().find((h) => h.name.toLowerCase() === name);
    return canonicalizeHeaderRelaxed(name, match?.value ?? '');
  });

  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const dkimValue =
    `v=1; a=rsa-sha256; c=relaxed/relaxed; d=${options.domain}; s=${options.selector}; ` +
    `t=${timestamp}; h=${signedNames.join(':')}; bh=${bodyHash}; b=`;

  const dkimHeaderForHash = canonicalizeHeaderRelaxed('DKIM-Signature', dkimValue);
  const signedData = `${signedHeaderLines.map((line) => `${line}\r\n`).join('')}${dkimHeaderForHash}`;

  const signature = createSign('RSA-SHA256').update(signedData, 'utf8').sign(options.privateKeyPem, 'base64');
  const dkimHeader = `DKIM-Signature: ${dkimValue}${signature}`;

  const original = headers.map((h) => h.raw).join('\r\n');
  return `${dkimHeader}\r\n${original}\r\n\r\n${body}`;
}

export interface DkimVerifyResult {
  status: 'pass' | 'fail' | 'none' | 'temperror';
  domain?: string;
  selector?: string;
  reason?: string;
  bodyHashMatch?: boolean;
}

/** Derives the DKIM DNS `p=` value (base64 SPKI DER) from a private key PEM. */
export function dkimPublicKeyBase64(privateKeyPem: string): string {
  const publicKey = createPublicKey(createPrivateKey(privateKeyPem));
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
}

/**
 * Returns the exact DNS TXT record to publish for a DKIM private key:
 * `<selector>._domainkey.<domain>` with value `v=DKIM1; k=rsa; p=<base64 SPKI>`.
 */
export function dkimDnsRecord(
  privateKeyPem: string,
  domain: string,
  selector: string,
): { name: string; type: 'TXT'; value: string } {
  return {
    name: `${selector}._domainkey.${domain}`,
    type: 'TXT',
    value: `v=DKIM1; k=rsa; p=${dkimPublicKeyBase64(privateKeyPem)}`,
  };
}

/**
 * Verifies a DKIM-Signature on a message. `publicKeyBase64` is the DNS `p=`
 * value; when omitted the caller-supplied `publicKeyResolver` is used.
 */
export async function verifyDkimSignature(
  rawMessage: string,
  publicKeyBase64?: string,
  publicKeyResolver?: (domain: string, selector: string) => Promise<string | undefined>,
): Promise<DkimVerifyResult> {
  const { headers, body } = splitMessage(rawMessage);
  const dkimHeader = [...headers].reverse().find((h) => h.name.toLowerCase() === 'dkim-signature');
  if (!dkimHeader) return { status: 'none', reason: 'no DKIM-Signature header' };

  const tags: Record<string, string> = {};
  for (const segment of dkimHeader.value.split(';')) {
    const eq = segment.indexOf('=');
    if (eq === -1) continue;
    tags[segment.slice(0, eq).trim().toLowerCase()] = segment.slice(eq + 1).trim();
  }

  const domain = tags['d'];
  const selector = tags['s'];
  const bodyHashTag = tags['bh'];
  const signature = tags['b'] ?? '';
  const signedNames = (tags['h'] ?? '').split(':').map((n) => n.trim().toLowerCase()).filter(Boolean);

  if (!domain || !selector || !bodyHashTag || !signature || signedNames.length === 0) {
    return { status: 'fail', reason: 'incomplete DKIM-Signature tags' };
  }

  const actualBodyHash = createHash('sha256').update(canonicalizeBodyRelaxed(body), 'utf8').digest('base64');
  const bodyHashMatch = actualBodyHash === bodyHashTag;

  const signedHeaderLines = signedNames.map((name) => {
    const match = [...headers].reverse().find((h) => h.name.toLowerCase() === name);
    if (!match) return canonicalizeHeaderRelaxed(name, '');
    return canonicalizeHeaderRelaxed(name, match.value);
  });

  // Rebuild the DKIM header with an empty b= for hashing.
  const bIndex = dkimHeader.value.lastIndexOf('b=');
  if (bIndex === -1) return { status: 'fail', reason: 'missing b= tag' };
  const dkimValueWithoutSignature = dkimHeader.value.slice(0, bIndex + 2);
  const dkimHeaderForHash = canonicalizeHeaderRelaxed('DKIM-Signature', dkimValueWithoutSignature);

  const signedData = `${signedHeaderLines.map((line) => `${line}\r\n`).join('')}${dkimHeaderForHash}`;

  let keyBase64 = publicKeyBase64;
  if (!keyBase64 && publicKeyResolver) {
    keyBase64 = await publicKeyResolver(domain, selector);
  }
  if (!keyBase64) return { status: 'temperror', reason: 'no public key available', bodyHashMatch, domain, selector };

  const publicKey = createPublicKey({
    key: Buffer.from(keyBase64, 'base64'),
    format: 'der',
    type: 'spki',
  });

  const valid = createVerify('RSA-SHA256').update(signedData, 'utf8').verify(publicKey, signature, 'base64');

  return {
    status: valid && bodyHashMatch ? 'pass' : 'fail',
    domain,
    selector,
    bodyHashMatch,
    reason: valid ? undefined : bodyHashMatch ? 'signature mismatch' : 'body hash mismatch',
  };
}

// ---------------------------------------------------------------------------
// MX resolution
// ---------------------------------------------------------------------------

/**
 * Converts MX records into an ordered host list. Returns null when there are no
 * usable records (caller falls back to the implicit MX). Throws a permanent
 * SMTP_NULL_MX error when the domain publishes a null MX (RFC 7505), which
 * means it accepts no mail at all and must not fall back to its A record.
 */
export function mxHostsFromRecords(domain: string, records: Array<{ exchange: string; priority: number }>): string[] | null {
  if (records.length === 0) return null;
  const isNullMx = records.length === 1 && records[0]!.exchange.replace(/\.$/, '').trim() === '';
  if (isNullMx) {
    throw new MoxAdapterError('SMTP_NULL_MX', `${domain} publishes a null MX (RFC 7505) and does not accept mail`, 422);
  }
  const hosts = [...records]
    .sort((a, b) => a.priority - b.priority)
    .map((r) => r.exchange.replace(/\.$/, '').trim())
    .filter(Boolean);
  return hosts.length > 0 ? hosts : null;
}

export async function resolveMxHosts(domain: string): Promise<string[]> {
  let records: Array<{ exchange: string; priority: number }> = [];
  try {
    records = await dns.resolveMx(domain);
  } catch {
    // fall through to implicit MX
  }
  const hosts = mxHostsFromRecords(domain, records);
  if (hosts) return hosts;
  // RFC 5321 §5.1: if no MX, treat the A record of the domain as the host.
  try {
    const addresses = await dns.resolve4(domain);
    if (addresses.length > 0) return [domain];
  } catch {
    // ignore
  }
  return [domain];
}

/**
 * Resolves an MX host once and returns the address to connect to. MX records come from
 * DNS the recipient domain controls, so a host that resolves to loopback, private,
 * link-local, CGNAT, unique-local or metadata space is refused. The caller connects to
 * the returned address, so a second lookup cannot swap in a different one.
 */
export async function resolvePublicMxAddress(host: string): Promise<string> {
  const bare = host.trim().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  const notAllowed = (): MoxAdapterError =>
    new MoxAdapterError('SMTP_MX_NOT_ALLOWED', `MX host ${host} does not resolve to a public address`, 422);
  if (!bare || bare.toLowerCase() === 'localhost' || bare.toLowerCase().endsWith('.localhost')) throw notAllowed();
  if (isIP(bare.split('%')[0] ?? '') !== 0) {
    if (isPrivateNetworkAddress(bare)) throw notAllowed();
    return bare;
  }
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await dns.lookup(bare, { all: true });
  } catch {
    throw new MoxAdapterError('SMTP_MX_UNRESOLVABLE', `MX host ${host} could not be resolved`, 502);
  }
  if (addresses.length === 0 || addresses.some((entry) => isPrivateNetworkAddress(entry.address))) {
    throw notAllowed();
  }
  return addresses[0]!.address;
}

// ---------------------------------------------------------------------------
// Low-level SMTP delivery
// ---------------------------------------------------------------------------

interface SmtpResponse {
  code: number;
  lines: string[];
}

class SmtpLineReader {
  private buffer = '';
  private socket: Socket | TLSSocket | null = null;
  private handler: ((chunk: Buffer) => void) | null = null;

  attach(socket: Socket | TLSSocket): void {
    if (this.socket && this.handler) this.socket.off('data', this.handler);
    this.buffer = '';
    this.socket = socket;
    this.handler = (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
    };
    socket.on('data', this.handler);
  }

  async readResponse(timeoutMs: number, context: string): Promise<SmtpResponse> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const lines = this.buffer.split('\r\n');
      const complete: string[] = [];
      let consumed = 0;
      let done = false;

      for (let i = 0; i < lines.length - 1; i += 1) {
        const line = lines[i] ?? '';
        complete.push(line);
        consumed += line.length + 2;
        if (/^\d{3}(?: |$)/.test(line)) {
          done = true;
          break;
        }
      }

      if (done && complete.length > 0) {
        this.buffer = this.buffer.slice(consumed);
        const last = complete[complete.length - 1] ?? '';
        return { code: Number.parseInt(last.slice(0, 3), 10), lines: complete };
      }

      if (Date.now() > deadline) {
        throw new MoxAdapterError('SMTP_TIMEOUT', `SMTP timeout waiting for ${context}`, 504);
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }
}

export interface RawSmtpDeliveryOptions {
  host: string;
  port: number;
  heloName: string;
  envelopeFrom: string;
  recipients: string[];
  rawMessage: string;
  timeoutMs?: number;
  starttls?: 'require' | 'opportunistic' | 'off';
  rejectUnauthorized?: boolean;
  servername?: string;
  /** Start the connection with TLS directly (SMTPS, port 465) instead of STARTTLS. */
  implicitTls?: boolean;
  /** SMTP AUTH credentials (PLAIN or LOGIN, whichever the server advertises). */
  auth?: { username: string; password: string };
  /** Permit AUTH over an unencrypted connection. Only for loopback tests. */
  allowInsecureAuth?: boolean;
  /**
   * IP address to connect to instead of resolving `host` again. Used to pin the address
   * that passed the MX guard. `host` is still used for TLS SNI and messages.
   */
  connectAddress?: string;
}

export interface RawSmtpDeliveryResult {
  accepted: string[];
  rejected: Array<{ recipient: string; code: string; message: string }>;
  usedTls: boolean;
}

function dotStuff(message: string): string {
  const normalized = message.replace(/\r?\n/g, '\r\n');
  const stuffed = normalized.replace(/^\./gm, '..');
  return stuffed.endsWith('\r\n') ? stuffed : `${stuffed}\r\n`;
}

/**
 * Builds a readable reason from a socket error. Node raises an AggregateError
 * with an empty message when every resolved address fails (happy-eyeballs),
 * so fall back to the error code and the inner errors.
 */
export function describeSocketError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const code = (error as NodeJS.ErrnoException).code;
  const parts: string[] = [];
  if (error.message) parts.push(error.message);
  else if (code) parts.push(code);
  const inner = (error as { errors?: unknown }).errors;
  if (Array.isArray(inner) && inner.length > 0) {
    const details = inner.map((item) => {
      if (!(item instanceof Error)) return String(item);
      const innerCode = (item as NodeJS.ErrnoException).code;
      return item.message || innerCode || item.name;
    });
    parts.push(`[${details.join('; ')}]`);
  }
  return parts.length > 0 ? parts.join(' ') : error.name || 'unknown socket error';
}

function assertAuthenticated(response: SmtpResponse, host: string): void {
  if (response.code === 235) return;
  const detail = response.lines.join(' ');
  if (response.code === 535) {
    throw new MoxAdapterError('SMTP_AUTH_FAILED', `SMTP authentication failed at ${host} (535): ${detail}`, 401);
  }
  throw new MoxAdapterError('SMTP_AUTH_REJECTED', `SMTP authentication rejected at ${host} (${response.code}): ${detail}`, 502);
}

/** Performs one raw SMTP transaction against a single host. */
export async function smtpDeliverRaw(options: RawSmtpDeliveryOptions): Promise<RawSmtpDeliveryResult> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const reader = new SmtpLineReader();
  let socket: Socket | TLSSocket | null = null;
  let usedTls = false;

  const send = (payload: string): void => {
    if (!socket) throw new MoxAdapterError('SMTP_NOT_CONNECTED', 'SMTP socket is not connected', 409);
    socket.write(payload);
  };

  const command = async (payload: string, context: string): Promise<SmtpResponse> => {
    send(payload.endsWith('\r\n') ? payload : `${payload}\r\n`);
    return reader.readResponse(timeoutMs, context);
  };

  try {
    const connectHost = options.connectAddress ?? options.host;
    if (options.implicitTls) {
      socket = await new Promise<TLSSocket>((resolve, reject) => {
        const attempt = tlsConnect(
          {
            host: connectHost,
            port: options.port,
            servername: options.servername ?? options.host,
            rejectUnauthorized: options.rejectUnauthorized ?? true,
          },
          () => resolve(attempt),
        );
        attempt.setTimeout(timeoutMs, () => {
          attempt.destroy();
          reject(new MoxAdapterError('SMTP_CONNECT_TIMEOUT', `Timed out connecting to ${options.host}:${options.port}`, 504));
        });
        attempt.on('error', (error) =>
          reject(new MoxAdapterError('SMTP_CONNECT_FAILED', `TLS connection to ${options.host}:${options.port} failed: ${describeSocketError(error)}`, 502)),
        );
      });
      usedTls = true;
    } else {
      socket = await new Promise<Socket>((resolve, reject) => {
        const attempt = netConnect({ host: connectHost, port: options.port }, () => resolve(attempt));
        attempt.setTimeout(timeoutMs, () => {
          attempt.destroy();
          reject(new MoxAdapterError('SMTP_CONNECT_TIMEOUT', `Timed out connecting to ${options.host}:${options.port}`, 504));
        });
        attempt.on('error', (error) =>
          reject(new MoxAdapterError('SMTP_CONNECT_FAILED', `Connection to ${options.host}:${options.port} failed: ${describeSocketError(error)}`, 502)),
        );
      });
    }
    reader.attach(socket);

    const greeting = await reader.readResponse(timeoutMs, 'greeting');
    if (greeting.code !== 220) {
      throw new MoxAdapterError('SMTP_GREETING_FAILED', `Unexpected greeting: ${greeting.lines.join(' ')}`, 502);
    }

    let ehlo = await command(`EHLO ${options.heloName}`, 'EHLO');
    if (ehlo.code !== 250) {
      ehlo = await command(`HELO ${options.heloName}`, 'HELO');
    }

    const capabilities = ehlo.lines.join('\n').toUpperCase();
    const advertisedStartTls = capabilities.includes('STARTTLS');
    const mode = options.implicitTls ? 'off' : (options.starttls ?? 'opportunistic');

    if (socket && mode !== 'off' && advertisedStartTls) {
      const starttls = await command('STARTTLS', 'STARTTLS');
      if (starttls.code === 220) {
        socket = await new Promise<TLSSocket>((resolve, reject) => {
          const secure = tlsConnect(
            {
              socket: socket as Socket,
              servername: options.servername ?? options.host,
              rejectUnauthorized: options.rejectUnauthorized ?? true,
            },
            () => resolve(secure),
          );
          secure.on('error', (error) => reject(new MoxAdapterError('SMTP_STARTTLS_FAILED', `STARTTLS failed: ${describeSocketError(error)}`, 502)));
        });
        usedTls = true;
        reader.attach(socket);
        ehlo = await command(`EHLO ${options.heloName}`, 'EHLO after STARTTLS');
      } else if (mode === 'require') {
        throw new MoxAdapterError('SMTP_STARTTLS_REJECTED', `STARTTLS rejected: ${starttls.lines.join(' ')}`, 502);
      }
    } else if (mode === 'require') {
      throw new MoxAdapterError('SMTP_STARTTLS_UNAVAILABLE', `${options.host} does not advertise STARTTLS`, 502);
    }

    if (options.auth) {
      if (!usedTls && !options.allowInsecureAuth) {
        throw new MoxAdapterError(
          'SMTP_AUTH_INSECURE',
          `Refusing to send SMTP credentials to ${options.host}:${options.port} over an unencrypted connection`,
          502,
        );
      }

      const advertised = ehlo.lines
        .map((line) => /^250[- ]AUTH[ =](.*)$/i.exec(line)?.[1])
        .filter((value): value is string => typeof value === 'string')
        .flatMap((value) => value.toUpperCase().split(/\s+/))
        .filter(Boolean);

      const { username, password } = options.auth;
      if (advertised.includes('PLAIN')) {
        const token = Buffer.from(`\0${username}\0${password}`, 'utf8').toString('base64');
        const result = await command(`AUTH PLAIN ${token}`, 'AUTH PLAIN');
        assertAuthenticated(result, options.host);
      } else if (advertised.includes('LOGIN')) {
        const start = await command('AUTH LOGIN', 'AUTH LOGIN');
        if (start.code !== 334) assertAuthenticated(start, options.host);
        const user = await command(Buffer.from(username, 'utf8').toString('base64'), 'AUTH LOGIN username');
        if (user.code !== 334) assertAuthenticated(user, options.host);
        const pass = await command(Buffer.from(password, 'utf8').toString('base64'), 'AUTH LOGIN password');
        assertAuthenticated(pass, options.host);
      } else {
        throw new MoxAdapterError(
          'SMTP_AUTH_UNSUPPORTED',
          `${options.host} does not advertise AUTH PLAIN or AUTH LOGIN`,
          502,
        );
      }
    }

    const mailFrom = await command(`MAIL FROM:<${stripCrLf(options.envelopeFrom)}>`, 'MAIL FROM');
    if (mailFrom.code !== 250) {
      throw new MoxAdapterError(
        'SMTP_MAIL_FROM_REJECTED',
        `MAIL FROM rejected (${mailFrom.code}): ${mailFrom.lines.join(' ')}`,
        422,
      );
    }

    const accepted: string[] = [];
    const rejected: Array<{ recipient: string; code: string; message: string }> = [];
    for (const recipient of options.recipients) {
      const response = await command(`RCPT TO:<${stripCrLf(recipient)}>`, `RCPT TO ${recipient}`);
      if (response.code === 250 || response.code === 251) {
        accepted.push(recipient);
      } else {
        rejected.push({ recipient, code: String(response.code), message: response.lines.join(' ') });
      }
    }

    if (accepted.length > 0) {
      const data = await command('DATA', 'DATA');
      if (data.code !== 354) {
        throw new MoxAdapterError('SMTP_DATA_REJECTED', `DATA rejected (${data.code}): ${data.lines.join(' ')}`, 502);
      }
      send(`${dotStuff(options.rawMessage)}.\r\n`);
      const stored = await reader.readResponse(timeoutMs, 'message acceptance');
      if (stored.code !== 250) {
        throw new MoxAdapterError(
          'SMTP_MESSAGE_REJECTED',
          `Message rejected (${stored.code}): ${stored.lines.join(' ')}`,
          422,
        );
      }
    }

    try {
      send('QUIT\r\n');
    } catch {
      // best effort
    }

    return { accepted, rejected, usedTls };
  } finally {
    socket?.destroy();
  }
}

// ---------------------------------------------------------------------------
// Sovereign outbound engine (implements the MoxClientPort mail interface)
// ---------------------------------------------------------------------------

export interface DkimKeyMaterial {
  selector: string;
  privateKeyPem: string;
}

export interface SmtpRelayConfig {
  host: string;
  port?: number;
  username?: string;
  password?: string;
  /** Implicit TLS (SMTPS, usually port 465). When false/absent, STARTTLS is used. */
  tls?: boolean;
  /** Permit AUTH over an unencrypted connection. Loopback tests only. */
  allowInsecureAuth?: boolean;
  /** Largest message (bytes) this relay accepts. Larger messages go to the secondary relay first. */
  maxMessageBytes?: number;
}

export interface SovereignMailEngineOptions {
  heloName?: string;
  /** Smart host / relay. When absent, mail is delivered direct-to-MX. */
  relay?: SmtpRelayConfig;
  /**
   * Second smart host, tried when the primary relay fails, refuses the sender, or the
   * message is larger than `relay.maxMessageBytes`. Only used together with `relay`.
   */
  secondaryRelay?: SmtpRelayConfig;
  /** Ports used for direct-to-MX delivery attempts, in order. */
  mxPorts?: number[];
  timeoutMs?: number;
  starttls?: 'require' | 'opportunistic' | 'off';
  rejectUnauthorized?: boolean;
  dkimLookup?: (domain: string) => DkimKeyMaterial | undefined;
  mxResolver?: (domain: string) => Promise<string[]>;
  /**
   * Checks an MX host before a direct-to-MX connection and returns the IP address to
   * connect to (or undefined to connect by name). Throwing refuses the host. Defaults to
   * `resolvePublicMxAddress` (skipped when QUANTMAIL_ALLOW_PRIVATE_HOSTS=1) when
   * `mxResolver` is not injected; never applied to configured relays.
   */
  mxAddressGuard?: (host: string) => Promise<string | undefined>;
  maxAttempts?: number;
  retryBaseMs?: number;
  /**
   * Domains this engine hosts. Recipients on these domains are handed to
   * `localDeliver` instead of being sent over SMTP to our own MX.
   */
  localDomains?: string[];
  /** Stores a message in local mailboxes. Returns the recipients that were accepted. */
  localDeliver?: (envelope: { from: string; recipients: string[]; raw: string }) => Promise<string[]> | string[];
  /**
   * Relay-approved sender used when the relay refuses the user's own address
   * (e.g. OCI Email Delivery requires every From address to be approved).
   * The message is resent as `"Name via QuantMail" <fallback>` with a Reply-To
   * pointing back at the user, so replies still reach them.
   */
  relayFallbackFrom?: string;
  /** How long a relay refusal of a sender is remembered before retrying as the sender (default 5 min). */
  relayRefusalTtlMs?: number;
  /** Called when the relay refuses a sender, so the host can get it approved (e.g. OCI approved senders). */
  onRelaySenderRefused?: (sender: string) => void;
  onDelivery?: (event: {
    messageId: string;
    domain: string;
    status: 'delivered' | 'deferred' | 'failed';
    attempt: number;
    detail?: string;
    accepted?: string[];
    rejected?: Array<{ recipient: string; code: string; message: string }>;
    usedTls?: boolean;
    route?: 'direct' | 'relay' | 'local';
  }) => void;
  /**
   * Decides per message whether to try direct-to-MX delivery (port 25, opportunistic
   * STARTTLS) before the relays. Only consulted when `relay` is set; recipients the
   * remote MX does not take are offered to the relays, except hard "no such user" bounces.
   */
  directGate?: (info: { messageId: string; domain: string; envelopeFrom: string }) => boolean | Promise<boolean>;
  /** Port for direct-to-MX attempts made through `directGate` (default 25). */
  directPort?: number;
  /** Timeout for one direct-to-MX attempt (default 15 s). */
  directTimeoutMs?: number;
  /** Longest wait between two retries (default 1 h). */
  retryMaxDelayMs?: number;
  /**
   * Called when recipients are permanently lost after `sendMessage` already returned:
   * a 5xx rejection inside an otherwise accepted send, or a retry budget running out.
   * The host uses it to put a non-delivery report in the sender's mailbox.
   */
  onBounce?: (bounce: SovereignBounce) => void;
  /**
   * Keeps deferred deliveries outside the process so a restart does not drop them.
   * Entries are written when a retry is scheduled, removed when it settles, and
   * re-armed when the engine is constructed (overdue ones fire right away).
   */
  retryStore?: SovereignRetryStore;
}

/** A deferred delivery as kept by a retry store. */
export interface SovereignRetryEntry {
  key: string;
  item: QueuedDelivery;
  /** Whether a later permanent failure should be reported to the sender. */
  notify: boolean;
  /** Epoch milliseconds when the next attempt is due. */
  dueAt: number;
}

export interface SovereignRetryStore {
  save(entry: SovereignRetryEntry): void;
  remove(key: string): void;
  loadAll(): SovereignRetryEntry[];
}

export interface SovereignBounce {
  messageId: string;
  /** The user's own address, even if the message went out from the relay fallback sender. */
  originalSender: string;
  recipients: SmtpRejection[];
  reason: 'rejected' | 'expired';
  /** Header section of the undelivered message, for the text/rfc822-headers part. */
  originalHeaders: string;
}

export interface SovereignDeliveryStats {
  directAttempts: number;
  directDelivered: number;
  directFallbacks: number;
  bounces: number;
}

export interface QueuedDelivery {
  messageId: string;
  domain: string;
  envelopeFrom: string;
  /** Sender before any relay fallback rewrite; bounces go here. */
  originalSender: string;
  recipients: string[];
  rawMessage: string;
  attempts: number;
  /** Deliver only through the primary relay (no secondary relay, no direct MX), retries included. */
  primaryRelayOnly?: boolean;
}

export class SovereignMailEngine implements MoxClientPort {
  private readonly heloName: string;
  private readonly relay?: SovereignMailEngineOptions['relay'];
  private readonly secondaryRelay?: SmtpRelayConfig;
  private readonly mxPorts: number[];
  private readonly timeoutMs: number;
  private readonly starttls: 'require' | 'opportunistic' | 'off';
  private readonly rejectUnauthorized: boolean;
  private readonly dkimLookup?: (domain: string) => DkimKeyMaterial | undefined;
  private readonly mxResolver: (domain: string) => Promise<string[]>;
  private readonly mxAddressGuard: ((host: string) => Promise<string | undefined>) | undefined;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly onDelivery?: SovereignMailEngineOptions['onDelivery'];
  private readonly localDomains: Set<string>;
  private readonly localDeliver?: SovereignMailEngineOptions['localDeliver'];
  private readonly relayFallbackFrom?: string;
  /**
   * Sender addresses the relay refused, with the time the refusal expires. Until then
   * sends go straight to the fallback. Entries expire so a sender approved later
   * (e.g. by the sender sync job) is tried as itself again without a restart.
   */
  private readonly relayRefusedSenders = new Map<string, number>();
  private readonly relayRefusalTtlMs: number;
  private readonly onRelaySenderRefused?: (sender: string) => void;
  private readonly directGate?: SovereignMailEngineOptions['directGate'];
  private readonly directPort: number;
  private readonly directTimeoutMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly onBounce?: (bounce: SovereignBounce) => void;
  private readonly retryStore?: SovereignRetryStore;
  private readonly stats: SovereignDeliveryStats = { directAttempts: 0, directDelivered: 0, directFallbacks: 0, bounces: 0 };
  private readonly suppressions: MoxSuppressionEntry[] = [];
  private readonly retryTimers = new Set<NodeJS.Timeout>();
  private readonly pending = new Map<string, QueuedDelivery>();
  private closed = false;

  constructor(options: SovereignMailEngineOptions = {}) {
    this.heloName = options.heloName ?? osHostname() ?? 'quantmail.local';
    this.relay = options.relay;
    this.secondaryRelay = options.relay ? options.secondaryRelay : undefined;
    this.mxPorts = options.mxPorts ?? [25, 587, 2525];
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.starttls = options.starttls ?? 'opportunistic';
    this.rejectUnauthorized = options.rejectUnauthorized ?? true;
    this.dkimLookup = options.dkimLookup;
    this.mxResolver = options.mxResolver ?? resolveMxHosts;
    // The guard is on by default for real MX lookups. A caller that injects its own
    // resolver chooses the hosts itself (tests, fixed routes), so it opts in explicitly.
    this.mxAddressGuard =
      options.mxAddressGuard ??
      (options.mxResolver
        ? undefined
        : async (host: string) => (privateHostsAllowed() ? undefined : resolvePublicMxAddress(host)));
    this.maxAttempts = options.maxAttempts ?? 5;
    this.retryBaseMs = options.retryBaseMs ?? 2_000;
    this.onDelivery = options.onDelivery;
    this.localDomains = new Set((options.localDomains ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean));
    this.localDeliver = options.localDeliver;
    const fallback = options.relayFallbackFrom ? parseEmailAddress(options.relayFallbackFrom)?.address : undefined;
    this.relayFallbackFrom = fallback?.toLowerCase();
    this.relayRefusalTtlMs = options.relayRefusalTtlMs ?? 5 * 60_000;
    this.onRelaySenderRefused = options.onRelaySenderRefused;
    this.directGate = options.directGate;
    this.directPort = options.directPort ?? 25;
    this.directTimeoutMs = options.directTimeoutMs ?? 15_000;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? 60 * 60_000;
    this.onBounce = options.onBounce;
    this.retryStore = options.retryStore;
    this.restoreRetries();
  }

  /** Re-arms deliveries a previous process deferred. Overdue ones are spread over a few seconds. */
  private restoreRetries(): void {
    if (!this.retryStore) return;
    let entries: SovereignRetryEntry[];
    try {
      entries = this.retryStore.loadAll();
    } catch (error) {
      this.reportStoreError('load', error);
      return;
    }
    const now = Date.now();
    let overdue = 0;
    for (const entry of entries) {
      this.pending.set(entry.key, entry.item);
      const wait = entry.dueAt - now;
      this.armRetry(entry.key, entry.notify, wait > 0 ? wait : Math.min(overdue++ * 250, 30_000));
    }
  }

  private persistRetry(entry: SovereignRetryEntry): void {
    if (!this.retryStore) return;
    try {
      this.retryStore.save(entry);
    } catch (error) {
      this.reportStoreError('save', error);
    }
  }

  private forgetRetry(key: string): void {
    if (!this.retryStore) return;
    try {
      this.retryStore.remove(key);
    } catch (error) {
      this.reportStoreError('remove', error);
    }
  }

  private reportStoreError(action: string, error: unknown): void {
    this.onDelivery?.({
      messageId: '',
      domain: '',
      status: 'deferred',
      attempt: 0,
      detail: `retry store ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  /** Counters for direct-to-MX delivery and bounces since start. */
  get deliveryStats(): SovereignDeliveryStats {
    return { ...this.stats };
  }

  private isRelayRefused(sender: string): boolean {
    const key = sender.toLowerCase();
    const until = this.relayRefusedSenders.get(key);
    if (until === undefined) return false;
    if (Date.now() >= until) {
      this.relayRefusedSenders.delete(key);
      return false;
    }
    return true;
  }

  getSuppressionList(): Promise<MoxSuppressionEntry[]> {
    return Promise.resolve([...this.suppressions]);
  }

  addSuppression(email: string, reason: string): Promise<MoxSuppressionEntry> {
    const normalized = email.trim().toLowerCase();
    const existing = this.suppressions.find((entry) => entry.email === normalized);
    if (existing) return Promise.resolve(existing);
    const entry: MoxSuppressionEntry = { email: normalized, reason, createdAt: new Date().toISOString() };
    this.suppressions.push(entry);
    return Promise.resolve(entry);
  }

  healthCheck(): Promise<MoxHealthResult> {
    return Promise.resolve({ reachable: true, baseUrl: this.relay ? `smtp://${this.relay.host}` : 'smtp://direct-to-mx' });
  }

  /** Number of deliveries currently awaiting a retry. */
  get pendingCount(): number {
    return this.pending.size;
  }

  async sendMessage(request: SovereignSendRequest): Promise<MoxSendResult> {
    assertAttachmentsWithinLimit(request.attachments);
    const messageId = request.messageId ?? `<${randomUUID()}@${domainOf(request.from) || 'quantmail.in'}>`;

    const raw = this.buildRawMessage(request, messageId);
    const envelopeFrom = parseEmailAddress(request.from)?.address ?? request.from;

    const allRecipients = [...request.to, ...(request.cc ?? []), ...(request.bcc ?? [])]
      .map((value) => parseEmailAddress(value)?.address ?? value)
      .filter(Boolean);

    return this.dispatch({
      messageId,
      raw,
      envelopeFrom,
      allRecipients,
      fallback: (item) => this.toRelayFallback(item, request),
    });
  }

  /**
   * Sends an already-built RFC 5322 message (authenticated SMTP submission). Bcc headers
   * are dropped, a Message-ID is added when missing, and the message is DKIM-signed for the
   * From domain. There is no relay fallback rewrite: a sender the relay refuses fails.
   */
  async sendRawMessage(input: { raw: string; envelopeFrom: string; recipients: string[] }): Promise<MoxSendResult> {
    let raw = dropHeaders(input.raw, ['bcc']);
    const { headers } = splitMessage(raw);
    const header = (name: string): string | undefined =>
      headers.find((entry) => entry.name.toLowerCase() === name)?.value;
    const fromHeader = header('from') ?? input.envelopeFrom;
    const fromDomain = domainOf(parseEmailAddress(fromHeader)?.address ?? input.envelopeFrom);
    let messageId = header('message-id')?.trim();
    if (!messageId) {
      messageId = `<${randomUUID()}@${fromDomain || 'quantmail.in'}>`;
      raw = `Message-ID: ${messageId}\r\n${raw}`;
    }
    if (!header('date')) raw = `Date: ${new Date().toUTCString().replace('GMT', '+0000')}\r\n${raw}`;
    const key = fromDomain ? this.dkimLookup?.(fromDomain) : undefined;
    if (key) {
      try {
        raw = signDkimMessage(raw, { domain: fromDomain, selector: key.selector, privateKeyPem: key.privateKeyPem });
      } catch (error) {
        this.onDelivery?.({
          messageId,
          domain: fromDomain,
          status: 'deferred',
          attempt: 0,
          detail: `DKIM signing failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
    const allRecipients = input.recipients.map((value) => parseEmailAddress(value)?.address ?? value).filter(Boolean);
    const external = allRecipients.some(
      (recipient) => !(this.localDeliver && this.localDomains.has(domainOf(recipient))),
    );
    if (external && !this.relay) {
      throw new MoxAdapterError('SMTP_NO_RELAY', 'Submission requires a configured outbound relay', 503);
    }
    return this.dispatch({
      messageId,
      raw,
      envelopeFrom: input.envelopeFrom,
      allRecipients,
      relayOnly: true,
      acceptQueued: true,
    });
  }

  /** Splits recipients by domain and delivers (local, direct MX, relays), queueing retries. */
  private async dispatch(input: {
    messageId: string;
    raw: string;
    envelopeFrom: string;
    allRecipients: string[];
    /** Rebuilds a delivery from the relay-approved fallback sender; absent means no fallback. */
    fallback?: (item: QueuedDelivery) => QueuedDelivery;
    /** Never try direct MX or the secondary relay; external mail goes only through the primary relay. */
    relayOnly?: boolean;
    /** Report success when every external delivery was queued for retry (MSA semantics). */
    acceptQueued?: boolean;
  }): Promise<MoxSendResult> {
    const { messageId, raw, envelopeFrom, allRecipients, fallback, relayOnly, acceptQueued } = input;
    const submitId = `sub_${randomUUID()}`;

    if (allRecipients.length === 0) {
      throw new MoxAdapterError('INVALID_RECIPIENTS', 'At least one recipient is required', 400);
    }

    const blocked = allRecipients.filter((recipient) =>
      this.suppressions.some((entry) => entry.email === recipient.toLowerCase()),
    );
    if (blocked.length === allRecipients.length) {
      throw new MoxAdapterError('RECIPIENT_SUPPRESSED', `All recipients are suppressed: ${blocked.join(', ')}`, 422);
    }

    const deliverable = allRecipients.filter((recipient) => !blocked.includes(recipient));
    const byDomain = new Map<string, string[]>();
    for (const recipient of deliverable) {
      const domain = domainOf(recipient);
      if (!domain) continue;
      const list = byDomain.get(domain) ?? [];
      list.push(recipient);
      byDomain.set(domain, list);
    }

    let acceptedTotal = 0;
    let lastError: Error | undefined;
    const permanentRejections: SmtpRejection[] = [];
    const retries: QueuedDelivery[] = [];

    // Refuse up front when no relay can carry the message to external recipients, so
    // nobody gets a partial delivery and nothing sits in the retry queue for a day.
    const rawBytes = Buffer.byteLength(raw, 'utf8');
    const relayCap = this.relayCapacity(relayOnly === true);
    const hasExternal = [...byDomain.keys()].some(
      (domain) => !(this.localDeliver && this.localDomains.has(domain.toLowerCase())),
    );
    if (hasExternal && relayCap !== undefined && rawBytes > relayCap) {
      throw messageTooLargeError(rawBytes, relayCap);
    }

    for (const [domain, recipients] of byDomain) {
      if (this.localDeliver && this.localDomains.has(domain.toLowerCase())) {
        try {
          const accepted = await this.localDeliver({ from: envelopeFrom, recipients, raw });
          acceptedTotal += accepted.length;
          const rejected = recipients.filter((recipient) => !accepted.includes(recipient));
          this.onDelivery?.({
            messageId,
            domain,
            status: accepted.length > 0 ? 'delivered' : 'failed',
            attempt: 1,
            accepted,
            rejected: rejected.map((recipient) => ({ recipient, code: 'NO_MAILBOX', message: 'No local mailbox' })),
            route: 'local',
          });
          if (accepted.length === 0) {
            lastError = new MoxAdapterError('NO_LOCAL_MAILBOX', `No mailbox for ${recipients.join(', ')}`, 422);
          }
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error));
        }
        continue;
      }
      let item: QueuedDelivery = {
        messageId,
        domain,
        envelopeFrom,
        originalSender: envelopeFrom,
        recipients,
        rawMessage: raw,
        attempts: 1,
        ...(relayOnly ? { primaryRelayOnly: true } : {}),
      };
      if (!relayOnly && (await this.shouldTryDirect(item))) {
        const direct = await this.deliverDirect(item);
        acceptedTotal += direct.accepted.length;
        permanentRejections.push(...direct.bounced);
        if (direct.remaining.length === 0) {
          if (direct.accepted.length === 0) lastError = new MoxAdapterError('SMTP_RECIPIENTS_REJECTED', describeRejections(direct.bounced), 422);
          continue;
        }
        item = { ...item, recipients: direct.remaining };
      }
      // The relay already refused this sender once; skip the doomed first attempt. With a
      // secondary relay the user's own address may still go out there, so keep trying it.
      if (fallback && !this.secondaryRelay && this.canUseRelayFallback(envelopeFrom) && this.isRelayRefused(envelopeFrom)) {
        item = fallback(item);
      }
      try {
        let result: RawSmtpDeliveryResult;
        try {
          result = await this.deliverDomain(item);
        } catch (error) {
          if (!fallback || !this.canUseRelayFallback(item.envelopeFrom) || !isSenderNotAuthorized(error)) throw error;
          this.relayRefusedSenders.set(item.envelopeFrom.toLowerCase(), Date.now() + this.relayRefusalTtlMs);
          this.onRelaySenderRefused?.(item.envelopeFrom.toLowerCase());
          item = fallback(item);
          result = await this.deliverDomain(item);
        }
        acceptedTotal += result.accepted.length;
        const { permanent, temporary } = splitRejections(result.rejected);
        permanentRejections.push(...permanent);
        if (permanent.length > 0 && result.accepted.length === 0 && temporary.length === 0) {
          lastError = new MoxAdapterError('SMTP_RECIPIENTS_REJECTED', describeRejections(permanent), 422);
        }
        if (temporary.length > 0) {
          // Retry only the recipients that were refused for now; the accepted ones already have the message.
          retries.push({ ...item, recipients: temporary.map((entry) => entry.recipient) });
        }
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        // A null MX is a permanent "this domain accepts no mail"; retrying cannot succeed.
        // A sender the relay refuses even after the fallback will not succeed on retry either,
        // and neither will a message every relay refused for its size.
        const tooLarge = isMessageTooLarge(error);
        if (tooLarge) {
          const message = lastError.message;
          permanentRejections.push(...item.recipients.map((recipient) => ({ recipient, code: '552', message })));
        }
        const permanent =
          tooLarge ||
          (error instanceof MoxAdapterError &&
            (error.code === 'SMTP_NULL_MX' || error.code === 'SMTP_MX_NOT_ALLOWED' || isSenderNotAuthorized(error)));
        if (!permanent) {
          retries.push(item);
        }
      }
    }

    // Only tell the sender about later failures when this call reported success; a failed
    // call already surfaced the error to them. A submission that was queued counts as accepted.
    const queuedOnly =
      acceptQueued === true && acceptedTotal === 0 && retries.length > 0 && !this.closed && this.maxAttempts > 1;
    const notify = acceptedTotal > 0 || queuedOnly;
    for (const retry of retries) this.scheduleRetry(retry, notify);
    if (notify && permanentRejections.length > 0) {
      this.emitBounce({ messageId, originalSender: envelopeFrom, rawMessage: raw }, permanentRejections, 'rejected');
    }

    if (acceptedTotal === 0 && !queuedOnly) {
      if (lastError instanceof MoxAdapterError && lastError.code === 'NO_LOCAL_MAILBOX' && byDomain.size === 1) {
        throw lastError;
      }
      if (isMessageTooLarge(lastError)) throw messageTooLargeError(rawBytes);
      const detail = lastError?.message ?? 'every recipient was rejected by the remote MX';
      throw new MoxAdapterError('SMTP_DELIVERY_FAILED', detail, 502);
    }

    return {
      messageId,
      submitId,
      acceptedAt: new Date().toISOString(),
      status: 'ACCEPTED',
      provider: 'sovereign-smtp',
    };
  }

  close(): void {
    this.closed = true;
    for (const timer of this.retryTimers) clearTimeout(timer);
    this.retryTimers.clear();
    this.pending.clear();
  }

  // -- internals ----------------------------------------------------------

  private async shouldTryDirect(item: QueuedDelivery): Promise<boolean> {
    if (!this.relay || !this.directGate) return false;
    try {
      return Boolean(
        await this.directGate({ messageId: item.messageId, domain: item.domain, envelopeFrom: item.envelopeFrom }),
      );
    } catch {
      return false;
    }
  }

  /**
   * One direct-to-MX attempt on port 25. Never throws: recipients the MX did not take
   * are returned in `remaining` for the relays, except "no such mailbox" answers, which
   * would fail the same way everywhere and are returned in `bounced`.
   */
  private async deliverDirect(
    item: QueuedDelivery,
  ): Promise<{ accepted: string[]; remaining: string[]; bounced: SmtpRejection[] }> {
    this.stats.directAttempts += 1;
    let hosts: string[];
    try {
      hosts = await this.mxResolver(item.domain);
    } catch (error) {
      if (error instanceof MoxAdapterError && error.code === 'SMTP_NULL_MX') {
        const bounced = item.recipients.map((recipient) => ({ recipient, code: '556', message: error.message }));
        return { accepted: [], remaining: [], bounced };
      }
      hosts = [];
    }
    let detail = hosts.length === 0 ? `no MX hosts for ${item.domain}` : '';
    for (const host of hosts.slice(0, 3)) {
      try {
        const connectAddress = this.mxAddressGuard ? await this.mxAddressGuard(host) : undefined;
        const result = await smtpDeliverRaw({
          host,
          connectAddress,
          port: this.directPort,
          heloName: this.heloName,
          envelopeFrom: item.envelopeFrom,
          recipients: item.recipients,
          rawMessage: item.rawMessage,
          timeoutMs: this.directTimeoutMs,
          // RFC 7435 opportunistic TLS: MX certificates are rarely valid for the MX name.
          starttls: 'opportunistic',
          rejectUnauthorized: false,
          servername: host,
        });
        const bounced = result.rejected.filter(isMailboxUnknown);
        const remaining = result.rejected.filter((entry) => !isMailboxUnknown(entry)).map((entry) => entry.recipient);
        if (result.accepted.length > 0) this.stats.directDelivered += 1;
        if (remaining.length > 0) this.stats.directFallbacks += 1;
        this.onDelivery?.({
          messageId: item.messageId,
          domain: item.domain,
          status: result.accepted.length > 0 ? 'delivered' : remaining.length > 0 ? 'deferred' : 'failed',
          attempt: item.attempts,
          accepted: result.accepted,
          rejected: result.rejected,
          usedTls: result.usedTls,
          route: 'direct',
        });
        return { accepted: result.accepted, remaining, bounced };
      } catch (error) {
        detail = error instanceof Error ? error.message : String(error);
        // A connect timeout means outbound port 25 is filtered; other MX hosts will time out too.
        if (error instanceof MoxAdapterError && error.code === 'SMTP_CONNECT_TIMEOUT') break;
      }
    }
    this.stats.directFallbacks += 1;
    this.onDelivery?.({
      messageId: item.messageId,
      domain: item.domain,
      status: 'deferred',
      attempt: item.attempts,
      detail: `direct delivery failed, using relay: ${detail}`,
      route: 'direct',
    });
    return { accepted: [], remaining: item.recipients, bounced: [] };
  }

  private emitBounce(
    context: { messageId: string; originalSender: string; rawMessage: string },
    recipients: SmtpRejection[],
    reason: SovereignBounce['reason'],
  ): void {
    if (!this.onBounce || recipients.length === 0) return;
    const sender = context.originalSender.toLowerCase();
    // Never bounce to automated senders: that is how mail loops start.
    if (sender === this.relayFallbackFrom || /^(mailer-daemon|postmaster|no-?reply|bounces?)@/i.test(sender)) return;
    const headerEnd = context.rawMessage.indexOf('\r\n\r\n');
    const originalHeaders = headerEnd === -1 ? context.rawMessage : context.rawMessage.slice(0, headerEnd);
    this.stats.bounces += 1;
    try {
      this.onBounce({ messageId: context.messageId, originalSender: context.originalSender, recipients, reason, originalHeaders });
    } catch {
      // A failing bounce hook must not break delivery.
    }
  }

  private canUseRelayFallback(envelopeFrom: string): boolean {
    return Boolean(this.relay && this.relayFallbackFrom && envelopeFrom.toLowerCase() !== this.relayFallbackFrom);
  }

  /** Rebuilds a delivery so it is sent from the relay-approved fallback address, with Reply-To kept on the user. */
  private toRelayFallback(item: QueuedDelivery, request: SovereignSendRequest): QueuedDelivery {
    const fallback = this.relayFallbackFrom as string;
    const original = parseEmailAddress(request.from);
    const originalAddress = original?.address ?? request.from;
    const baseName = (original?.name || originalAddress.split('@')[0] || 'QuantMail').replace(/["<>\r\n]/g, '').trim();
    const headers = { ...(request.headers ?? {}) };
    const hasReplyTo = Object.keys(headers).some((key) => key.toLowerCase() === 'reply-to');
    if (!hasReplyTo) headers['Reply-To'] = request.replyTo ?? originalAddress;
    const rawMessage = this.buildRawMessage(
      { ...request, from: `"${baseName} via QuantMail" <${fallback}>`, headers },
      item.messageId,
    );
    return { ...item, envelopeFrom: fallback, rawMessage };
  }

  private buildRawMessage(request: SovereignSendRequest, messageId: string): string {
    const attachments = (request.attachedFiles ?? request.AttachedFiles ?? []).map((file) => ({
      filename: file.Name ?? 'attachment.bin',
      contentType: file.ContentType,
      contentBase64: file.Data,
    }));

    let raw = buildMimeMessage({
      from: request.from,
      to: request.to,
      cc: request.cc,
      bcc: request.bcc,
      subject: request.subject,
      text: request.text,
      html: request.html,
      messageId,
      inReplyTo: request.inReplyTo,
      references: request.references,
      headers: request.headers,
      attachments,
    });

    // Bcc must never be transmitted as a header.
    raw = dropHeaders(raw, ['bcc']);

    // Wrap into multipart/mixed before DKIM so the signature covers the final body.
    raw = applyOutgoingAttachments(raw, request.attachments);

    const fromDomain = domainOf(request.from);
    const key = fromDomain ? this.dkimLookup?.(fromDomain) : undefined;
    if (key) {
      try {
        raw = signDkimMessage(raw, { domain: fromDomain, selector: key.selector, privateKeyPem: key.privateKeyPem });
      } catch (error) {
        this.onDelivery?.({
          messageId,
          domain: fromDomain,
          status: 'deferred',
          attempt: 0,
          detail: `DKIM signing failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }

    return raw;
  }

  /**
   * Largest message any configured relay accepts, or undefined when there is no relay or
   * one of them has no known limit (then the remote server decides).
   */
  private relayCapacity(primaryOnly = false): number | undefined {
    const relays = [this.relay, primaryOnly ? undefined : this.secondaryRelay].filter(
      (relay): relay is SmtpRelayConfig => Boolean(relay),
    );
    if (relays.length === 0) return undefined;
    let max = 0;
    for (const relay of relays) {
      if (relay.maxMessageBytes === undefined) return undefined;
      max = Math.max(max, relay.maxMessageBytes);
    }
    return max;
  }

  /** Relays to try for a message, in order. Relays too small for the message are skipped. */
  private relayOrder(rawMessage: string, primaryOnly = false): SmtpRelayConfig[] {
    if (!this.relay) return [];
    const ordered = this.secondaryRelay && !primaryOnly ? [this.relay, this.secondaryRelay] : [this.relay];
    const size = Buffer.byteLength(rawMessage, 'utf8');
    const fits = ordered.filter((relay) => relay.maxMessageBytes === undefined || size <= relay.maxMessageBytes);
    // When nothing fits, still try them all: the configured limits may be conservative.
    return fits.length > 0 ? fits : ordered;
  }

  private async deliverDomain(queueItem: QueuedDelivery): Promise<RawSmtpDeliveryResult> {
    const relays = this.relayOrder(queueItem.rawMessage, queueItem.primaryRelayOnly);
    if (relays.length === 0) {
      if (queueItem.primaryRelayOnly) {
        throw new MoxAdapterError('SMTP_NO_RELAY', 'Submission requires a configured outbound relay', 503);
      }
      return this.deliverVia(queueItem, undefined);
    }
    let senderRefusal: Error | undefined;
    let lastError: Error | undefined;
    let remaining = queueItem.recipients;
    const accepted: string[] = [];
    let rejected: RawSmtpDeliveryResult['rejected'] = [];
    let usedTls = false;
    let attempted = false;
    for (const relay of relays) {
      try {
        // Only recipients the previous relay refused are offered to the next one, so nobody gets a duplicate.
        const result = await this.deliverVia({ ...queueItem, recipients: remaining }, relay);
        attempted = true;
        accepted.push(...result.accepted);
        rejected = result.rejected;
        usedTls ||= result.usedTls;
        if (rejected.length === 0) break;
        remaining = rejected.map((entry) => entry.recipient);
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        if (isSenderNotAuthorized(err)) senderRefusal ??= err;
        lastError = err;
      }
    }
    if (accepted.length > 0) return { accepted, rejected, usedTls };
    // No relay took the message. A sender refusal wins so the caller can resend from the
    // approved fallback address instead of retrying a sender that will never be accepted.
    if (senderRefusal) throw senderRefusal;
    if (attempted) return { accepted, rejected, usedTls };
    throw lastError ?? new MoxAdapterError('SMTP_NO_HOSTS', `No relay reachable for ${queueItem.domain}`, 502);
  }

  private async deliverVia(queueItem: QueuedDelivery, relay: SmtpRelayConfig | undefined): Promise<RawSmtpDeliveryResult> {
    const hosts = relay ? [relay.host] : await this.mxResolver(queueItem.domain);
    const ports = relay ? [relay.port ?? (relay.tls ? 465 : 587)] : this.mxPorts;
    const auth =
      relay?.username !== undefined && relay.password !== undefined
        ? { username: relay.username, password: relay.password }
        : undefined;
    let lastError: Error | undefined;

    for (const host of hosts) {
      // Configured relays are trusted operator config; only MX hosts from DNS are guarded.
      let connectAddress: string | undefined;
      if (!relay && this.mxAddressGuard) {
        try {
          connectAddress = await this.mxAddressGuard(host);
        } catch (error) {
          // Keep a real delivery error from another host: the refusal is only final
          // (no retry) when every MX host was refused.
          lastError ??= error instanceof Error ? error : new Error(String(error));
          continue;
        }
      }
      for (const port of ports) {
        try {
          const result = await smtpDeliverRaw({
            host,
            connectAddress,
            port,
            heloName: this.heloName,
            envelopeFrom: queueItem.envelopeFrom,
            recipients: queueItem.recipients,
            rawMessage: queueItem.rawMessage,
            timeoutMs: this.timeoutMs,
            starttls: this.starttls,
            rejectUnauthorized: this.rejectUnauthorized,
            servername: host,
            implicitTls: relay?.tls === true,
            auth,
            allowInsecureAuth: relay?.allowInsecureAuth === true,
          });

          this.onDelivery?.({
            messageId: queueItem.messageId,
            domain: queueItem.domain,
            status: result.accepted.length > 0 ? 'delivered' : 'failed',
            attempt: queueItem.attempts,
            accepted: result.accepted,
            rejected: result.rejected,
            usedTls: result.usedTls,
            route: relay ? 'relay' : 'direct',
          });
          return result;
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error));
        }
      }
    }

    throw lastError ?? new MoxAdapterError('SMTP_NO_HOSTS', `No MX hosts reachable for ${queueItem.domain}`, 502);
  }

  private scheduleRetry(queueItem: QueuedDelivery, notify = true): void {
    if (this.closed) return;
    const key = `${queueItem.messageId}:${queueItem.domain}`;
    const attempts = queueItem.attempts + 1;
    if (attempts > this.maxAttempts) {
      this.forgetRetry(key);
      this.onDelivery?.({
        messageId: queueItem.messageId,
        domain: queueItem.domain,
        status: 'failed',
        attempt: attempts,
        detail: 'retry budget exhausted',
      });
      if (notify) {
        this.emitBounce(
          queueItem,
          queueItem.recipients.map((recipient) => ({ recipient, code: '4.4.7', message: 'Delivery time expired after repeated temporary failures' })),
          'expired',
        );
      }
      return;
    }

    const exponential = this.retryBaseMs * 2 ** (attempts - 1);
    // Up to 10% jitter so a burst of deferred mail does not retry in lockstep.
    const delay = Math.min(this.retryMaxDelayMs, exponential + Math.floor(Math.random() * exponential * 0.1));
    const item: QueuedDelivery = { ...queueItem, attempts };
    this.pending.set(key, item);
    this.persistRetry({ key, item, notify, dueAt: Date.now() + delay });
    this.armRetry(key, notify, delay);
  }

  private armRetry(key: string, notify: boolean, delay: number): void {
    const timer = setTimeout(async () => {
      this.retryTimers.delete(timer);
      const current = this.pending.get(key);
      if (!current || this.closed) return;
      try {
        const result = await this.deliverDomain(current);
        this.pending.delete(key);
        const { permanent, temporary } = splitRejections(result.rejected);
        if (notify) this.emitBounce(current, permanent, 'rejected');
        if (temporary.length > 0) {
          this.scheduleRetry({ ...current, recipients: temporary.map((entry) => entry.recipient) }, notify);
        } else {
          this.forgetRetry(key);
        }
      } catch (error) {
        this.pending.delete(key);
        if (isMessageTooLarge(error)) {
          // Same bytes, same answer: bounce now instead of retrying for a day.
          this.forgetRetry(key);
          const message = error instanceof Error ? error.message : String(error);
          if (notify) {
            this.emitBounce(
              current,
              current.recipients.map((recipient) => ({ recipient, code: '552', message })),
              'rejected',
            );
          }
          this.onDelivery?.({
            messageId: current.messageId,
            domain: current.domain,
            status: 'failed',
            attempt: current.attempts,
            detail: message,
          });
          return;
        }
        this.scheduleRetry(current, notify);
        this.onDelivery?.({
          messageId: current.messageId,
          domain: current.domain,
          status: 'deferred',
          attempt: current.attempts,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }, delay);

    this.retryTimers.add(timer);
    if (typeof timer.unref === 'function') timer.unref();
  }
}

// ---------------------------------------------------------------------------
// Inbound SMTP server (MX)
// ---------------------------------------------------------------------------

export interface InboundEnvelope {
  from: string;
  recipients: string[];
  raw: string;
  remoteAddress?: string;
  tls: boolean;
  /** Set when the session authenticated through submission mode. */
  authenticatedUser?: string;
}

export interface SmtpTlsMaterial {
  key: string | Buffer;
  cert: string | Buffer;
}

export interface SmtpInboundServerOptions {
  port?: number;
  host?: string;
  heloName?: string;
  /** Domains this server accepts mail for. */
  localDomains: string[];
  maxMessageBytes?: number;
  /** Most concurrent connections; further ones are dropped by the listener. Unlimited when unset. */
  maxConnections?: number;
  timeoutMs?: number;
  onMessage: (envelope: InboundEnvelope) => Promise<void> | void;
  onError?: (error: Error, context: string) => void;
  /**
   * Server certificate for STARTTLS. A function is called on every STARTTLS so renewed
   * certificates on disk are picked up without a restart; returning undefined disables TLS.
   */
  tls?: SmtpTlsMaterial | (() => SmtpTlsMaterial | undefined);
  /**
   * Checks that a local-domain recipient has a mailbox. When it returns false the server
   * answers RCPT with 550 5.1.1 so the sending MTA bounces immediately.
   */
  isKnownRecipient?: (address: string) => boolean | Promise<boolean>;
  /** Require STARTTLS before accepting mail. */
  requireStartTls?: boolean;
  /**
   * Optional authenticated submission mode (AUTH PLAIN / AUTH LOGIN). Authenticated
   * sessions may relay to non-local domains; unauthenticated sessions still get 550.
   */
  submission?: {
    /**
     * Checks a credential. Throw an SmtpReplyError (e.g. 454 for a locked-out client) to
     * answer with that reply instead of 535.
     */
    verify: (user: string, pass: string, remoteAddress?: string) => Promise<boolean>;
    /** Advertise/accept AUTH on unencrypted connections. Loopback tests only. */
    allowInsecureAuth?: boolean;
    /** Mechanisms to advertise and accept. Defaults to both PLAIN and LOGIN. */
    mechanisms?: Array<'PLAIN' | 'LOGIN'>;
    /** Submission-only port: MAIL FROM before a successful AUTH gets 530. */
    requireAuth?: boolean;
    /** Envelope sender check for authenticated sessions; false answers MAIL FROM with 553. */
    checkSender?: (address: string, user: string | undefined) => boolean | Promise<boolean>;
    /** Most RCPT TO accepted per message; later ones get 452 4.5.3. */
    maxRecipients?: number;
  };
}

/**
 * Thrown from SMTP server hooks (submission.verify, onMessage) to answer with a specific
 * reply such as "553 5.7.1 ..." or "451 4.7.1 ...". Anything else becomes a generic reply.
 */
export class SmtpReplyError extends Error {
  readonly reply: string;

  constructor(reply: string) {
    const clean = reply.replace(/[\r\n]+/g, ' ').trim();
    super(clean);
    this.name = 'SmtpReplyError';
    this.reply = /^[45]\d\d [^\r\n]*$/.test(clean) ? clean : '451 4.3.0 Temporary failure processing message';
  }
}

/**
 * Longest SMTP command line accepted outside DATA (RFC 5321 s4.5.3.1.4 allows 512; AUTH
 * responses and long EHLO/MAIL parameters need more). Longer lines close the session.
 */
export const SMTP_MAX_COMMAND_LINE_BYTES = 8 * 1024;

export class SmtpInboundServer {
  private readonly options: SmtpInboundServerOptions;
  private server: TcpServer | null = null;
  private readonly sockets = new Set<Socket>();

  constructor(options: SmtpInboundServerOptions) {
    this.options = options;
  }

  get address(): { port: number; host: string } | null {
    const addr = this.server?.address();
    if (!addr || typeof addr === 'string') return null;
    return { port: addr.port, host: addr.address };
  }

  async listen(): Promise<{ port: number; host: string }> {
    const server = createTcpServer((socket) => this.handleConnection(socket));
    if (this.options.maxConnections !== undefined) server.maxConnections = this.options.maxConnections;
    this.server = server;
    this.sockets.add(server as unknown as Socket);

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port ?? 25, this.options.host ?? '0.0.0.0', () => resolve());
    });

    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : (this.options.port ?? 25);
    return { port, host: this.options.host ?? '0.0.0.0' };
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
    if (this.server) {
      await new Promise<void>((resolve) => this.server?.close(() => resolve()));
      this.server = null;
    }
  }

  private handleConnection(rawSocket: Socket): void {
    let socket: Socket | TLSSocket = rawSocket;
    this.sockets.add(rawSocket);
    let buffer = '';
    let state: 'greeting' | 'mail' | 'rcpt' | 'data' | 'done' = 'greeting';
    let envelopeFrom = '';
    const recipients: string[] = [];
    let tls = false;
    let dataLines: string[] = [];
    /** Running size of the DATA section, so the limit check is O(1) per line. */
    let dataBytes = 0;
    /** True while a drain loop runs; later chunks are picked up by that same loop, in order. */
    let draining = false;
    /** Set once the session is being torn down; further input is ignored. */
    let closing = false;
    let authenticatedUser: string | undefined;
    let authStep: { mech: 'plain' } | { mech: 'login-user' } | { mech: 'login-pass'; user: string } | null = null;

    const maxBytes = this.options.maxMessageBytes ?? 32 * 1024 * 1024;
    const timeoutMs = this.options.timeoutMs ?? 300_000;
    const localDomains = new Set(this.options.localDomains.map((d) => d.toLowerCase()));

    const write = (line: string): void => {
      try {
        socket.write(`${line}\r\n`);
      } catch {
        // ignore
      }
    };

    const isLocal = (address: string): boolean => {
      const domain = domainOf(address);
      return Boolean(domain) && localDomains.has(domain);
    };

    const tlsMaterial = (): SmtpTlsMaterial | undefined => {
      const source = this.options.tls;
      return typeof source === 'function' ? source() : source;
    };
    const tlsOffered = (): boolean => {
      try {
        return Boolean(tlsMaterial());
      } catch {
        return false;
      }
    };

    const timer = setTimeout(() => {
      write('421 4.4.2 Idle timeout, closing connection');
      socket.destroy();
    }, timeoutMs);
    timer.unref?.();

    write(`220 ${this.options.heloName} ESMTP QuantMail Sovereign Engine`);

    const authMechanisms = (): Array<'PLAIN' | 'LOGIN'> => this.options.submission?.mechanisms ?? ['PLAIN', 'LOGIN'];

    const authAllowed = (): boolean =>
      Boolean(this.options.submission) && (tls || this.options.submission?.allowInsecureAuth === true);

    const finishAuth = async (user: string, pass: string): Promise<void> => {
      let ok = false;
      try {
        ok = (await this.options.submission?.verify(user, pass, rawSocket.remoteAddress)) === true;
      } catch (error) {
        if (error instanceof SmtpReplyError) {
          authenticatedUser = undefined;
          write(error.reply);
          return;
        }
        this.options.onError?.(error instanceof Error ? error : new Error(String(error)), 'submission.verify');
      }
      if (ok) {
        authenticatedUser = user;
        write('235 2.7.0 Authentication successful');
      } else {
        authenticatedUser = undefined;
        write('535 5.7.8 Authentication credentials invalid');
      }
    };

    const decodeB64 = (value: string): string | null => {
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
      return Buffer.from(value, 'base64').toString('utf8');
    };

    const processAuthStep = async (line: string, step: NonNullable<typeof authStep>): Promise<void> => {
      authStep = null;
      if (line === '*') {
        write('501 5.0.0 Authentication cancelled');
        return;
      }
      const decoded = decodeB64(line.trim());
      if (decoded === null) {
        write('501 5.5.2 Invalid base64 data');
        return;
      }
      if (step.mech === 'plain') {
        // RFC 4616: authzid NUL authcid NUL passwd. Acting as another identity is not supported.
        const parts = decoded.split('\0');
        const [authzid, user, pass] = parts;
        if (parts.length !== 3 || user === undefined || pass === undefined || (authzid !== '' && authzid !== user)) {
          write('501 5.5.2 Malformed PLAIN response');
          return;
        }
        await finishAuth(user, pass);
      } else if (step.mech === 'login-user') {
        authStep = { mech: 'login-pass', user: decoded };
        write(`334 ${Buffer.from('Password:', 'utf8').toString('base64')}`);
      } else {
        await finishAuth(step.user, decoded);
      }
    };

    const processLine = async (line: string): Promise<void> => {
      if (authStep && state !== 'data') {
        await processAuthStep(line, authStep);
        return;
      }

      if (state === 'data') {
        if (line === '.') {
          const raw = dataLines.join('\r\n');
          dataLines = [];
          dataBytes = 0;
          state = 'done';
          try {
            await this.options.onMessage({
              from: envelopeFrom,
              recipients: [...recipients],
              raw,
              remoteAddress: rawSocket.remoteAddress,
              tls,
              ...(authenticatedUser ? { authenticatedUser } : {}),
            });
            write('250 2.0.0 Message accepted for delivery');
          } catch (error) {
            if (error instanceof SmtpReplyError) {
              write(error.reply);
            } else {
              this.options.onError?.(error instanceof Error ? error : new Error(String(error)), 'onMessage');
              write('451 4.3.0 Temporary failure processing message');
            }
          }
          recipients.length = 0;
          envelopeFrom = '';
          return;
        }
        // undo dot-stuffing
        const dataLine = line.startsWith('..') ? line.slice(1) : line;
        dataBytes += dataLine.length + 2;
        if (dataBytes > maxBytes) {
          // closeWith flushes the 552 before closing; destroy() alone could drop it.
          closeWith('552 5.3.4 Message exceeds maximum size');
          return;
        }
        dataLines.push(dataLine);
        return;
      }

      const upper = line.toUpperCase();

      if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
        const capabilities = [
          `250-${this.options.heloName} greets you`,
          '250-PIPELINING',
          '250-8BITMIME',
          '250-SMTPUTF8',
          `250 SIZE ${maxBytes}`,
        ];
        if (!tls && tlsOffered()) capabilities.splice(2, 0, '250-STARTTLS');
        if (authAllowed()) capabilities.splice(2, 0, `250-AUTH ${authMechanisms().join(' ')}`);
        write(capabilities.join('\r\n'));
        return;
      }

      if (upper === 'AUTH' || upper.startsWith('AUTH ')) {
        if (!this.options.submission) {
          write('502 5.5.1 AUTH not available');
          return;
        }
        if (!authAllowed()) {
          write('538 5.7.11 Encryption required for requested authentication mechanism');
          return;
        }
        if (authenticatedUser) {
          write('503 5.5.1 Already authenticated');
          return;
        }
        if (state === 'mail' || state === 'rcpt') {
          write('503 5.5.1 AUTH not permitted during a mail transaction');
          return;
        }
        const [, mech = '', initial] = line.trim().split(/\s+/);
        const mechanism = mech.toUpperCase();
        if ((mechanism === 'PLAIN' || mechanism === 'LOGIN') && !authMechanisms().includes(mechanism)) {
          write('504 5.5.4 Unrecognized authentication type');
          return;
        }
        if (mechanism === 'PLAIN') {
          if (initial === undefined) {
            authStep = { mech: 'plain' };
            write('334 ');
            return;
          }
          await processAuthStep(initial === '=' ? '' : initial, { mech: 'plain' });
          return;
        }
        if (mechanism === 'LOGIN') {
          if (initial !== undefined) {
            await processAuthStep(initial, { mech: 'login-user' });
            return;
          }
          authStep = { mech: 'login-user' };
          write(`334 ${Buffer.from('Username:', 'utf8').toString('base64')}`);
          return;
        }
        write('504 5.5.4 Unrecognized authentication type');
        return;
      }

      if (upper === 'STARTTLS') {
        if (tls) {
          write('503 5.5.1 TLS already active');
          return;
        }
        let material: SmtpTlsMaterial | undefined;
        try {
          material = tlsMaterial();
        } catch (error) {
          this.options.onError?.(error instanceof Error ? error : new Error(String(error)), 'tls.load');
        }
        if (!material) {
          write('454 4.7.0 TLS not available');
          return;
        }
        let secureContext;
        try {
          secureContext = createSecureContext({ key: material.key, cert: material.cert });
        } catch (error) {
          this.options.onError?.(error instanceof Error ? error : new Error(String(error)), 'tls.context');
          write('454 4.7.0 TLS not available');
          return;
        }
        // Stop reading plaintext; everything after this reply belongs to the TLS handshake.
        rawSocket.removeAllListeners('data');
        buffer = '';
        write('220 2.0.0 Ready to start TLS');
        const secure = new TLSSocket(rawSocket, { isServer: true, secureContext });
        secure.once('secure', () => {
          socket = secure;
          tls = true;
          buffer = '';
          state = 'greeting';
          envelopeFrom = '';
          recipients.length = 0;
          authenticatedUser = undefined;
          authStep = null;
        });
        secure.on('data', onChunk);
        secure.on('error', () => secure.destroy());
        return;
      }

      if (upper.startsWith('MAIL FROM:')) {
        if (this.options.requireStartTls && !tls) {
          write('530 5.7.0 Must issue STARTTLS first');
          return;
        }
        const submission = this.options.submission;
        if (submission?.requireAuth && !authenticatedUser) {
          write('530 5.7.0 Authentication required');
          return;
        }
        const match = /<([^>]*)>/.exec(line);
        const sender = (match?.[1] ?? '').trim();
        if (submission?.checkSender) {
          let allowed = false;
          try {
            allowed = (await submission.checkSender(sender, authenticatedUser)) === true;
          } catch (error) {
            this.options.onError?.(error instanceof Error ? error : new Error(String(error)), 'submission.checkSender');
          }
          if (!allowed) {
            write('553 5.7.1 Sender address not allowed for this account');
            return;
          }
        }
        envelopeFrom = sender;
        state = 'mail';
        write('250 2.1.0 Sender accepted');
        return;
      }

      if (upper.startsWith('RCPT TO:')) {
        if (state !== 'mail' && state !== 'rcpt') {
          write('503 5.5.1 Need MAIL FROM first');
          return;
        }
        const match = /<([^>]*)>/.exec(line);
        const recipient = (match?.[1] ?? '').trim();
        if (!recipient) {
          write('501 5.1.3 Bad recipient address');
          return;
        }
        const maxRecipients = this.options.submission?.maxRecipients;
        if (maxRecipients !== undefined && recipients.length >= maxRecipients) {
          write('452 4.5.3 Too many recipients');
          return;
        }
        const local = isLocal(recipient);
        if (!local && !authenticatedUser) {
          write('550 5.7.1 Relay access denied for non-local domain');
          return;
        }
        if (local && this.options.isKnownRecipient) {
          let known = false;
          try {
            known = (await this.options.isKnownRecipient(recipient)) === true;
          } catch (error) {
            this.options.onError?.(error instanceof Error ? error : new Error(String(error)), 'isKnownRecipient');
            write('451 4.3.0 Temporary failure checking recipient');
            return;
          }
          if (!known) {
            write('550 5.1.1 The email account that you tried to reach does not exist');
            return;
          }
        }
        recipients.push(recipient);
        state = 'rcpt';
        write('250 2.1.5 Recipient accepted');
        return;
      }

      if (upper === 'DATA') {
        if (recipients.length === 0) {
          write('503 5.5.1 Need RCPT TO first');
          return;
        }
        state = 'data';
        dataLines = [];
        dataBytes = 0;
        write('354 End data with <CR><LF>.<CR><LF>');
        return;
      }

      if (upper === 'RSET') {
        state = 'greeting';
        envelopeFrom = '';
        recipients.length = 0;
        dataLines = [];
        dataBytes = 0;
        write('250 2.0.0 Reset');
        return;
      }

      if (upper === 'NOOP') {
        write('250 2.0.0 OK');
        return;
      }

      if (upper === 'QUIT') {
        write('221 2.0.0 Bye');
        socket.end();
        return;
      }

      write('502 5.5.2 Command not implemented');
    };

    /** Replies once and closes; used when a client sends more than the session allows. */
    const closeWith = (reply: string): void => {
      if (closing) return;
      closing = true;
      buffer = '';
      dataLines = [];
      write(reply);
      try {
        socket.end();
      } catch {
        // ignore
      }
      const kill = setTimeout(() => rawSocket.destroy(), 1_000);
      kill.unref?.();
    };

    /** True when the unterminated tail of the buffer is already past what the current state allows. */
    const partialLineTooLong = (): boolean =>
      state === 'data' ? dataBytes + buffer.length > maxBytes : buffer.length > SMTP_MAX_COMMAND_LINE_BYTES;

    // Lines are handled strictly one at a time. A chunk that arrives while a line is still
    // being processed (pipelining, slow onMessage) is appended to `buffer` and picked up by
    // the running loop, so commands can never run concurrently or out of order.
    const drain = async (): Promise<void> => {
      if (draining) return;
      draining = true;
      try {
        while (!closing) {
          const index = buffer.indexOf('\r\n');
          if (index === -1) break;
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (state !== 'data' && line.length > SMTP_MAX_COMMAND_LINE_BYTES) {
            closeWith('500 5.5.2 Line too long');
            return;
          }
          try {
            await processLine(line);
          } catch (error) {
            this.options.onError?.(error instanceof Error ? error : new Error(String(error)), 'processLine');
          }
          if (rawSocket.destroyed) {
            buffer = '';
            return;
          }
        }
        if (!closing && partialLineTooLong()) {
          closeWith(state === 'data' ? '552 5.3.4 Message exceeds maximum size' : '500 5.5.2 Line too long');
        }
      } finally {
        draining = false;
      }
    };

    function onChunk(chunk: Buffer): void {
      if (closing) return;
      buffer += chunk.toString('utf8');
      // While a line is being processed the loop is parked; cap the backlog it will meet.
      if (draining && buffer.length > maxBytes + SMTP_MAX_COMMAND_LINE_BYTES) {
        closeWith('421 4.7.0 Too much pipelined input, closing connection');
        return;
      }
      void drain();
    }

    socket.on('data', onChunk);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      clearTimeout(timer);
      this.sockets.delete(rawSocket);
    });
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Builds an RFC 3464 non-delivery report (multipart/report; report-type=delivery-status)
 * for a bounce, addressed to the original sender.
 */
export function buildDeliveryStatusNotification(
  bounce: SovereignBounce,
  options: { reportingMta: string; from?: string; now?: Date },
): string {
  const from = options.from ?? `Mail Delivery Subsystem <mailer-daemon@${domainOf(bounce.originalSender) || options.reportingMta}>`;
  const now = options.now ?? new Date();
  const boundary = `qm-dsn-${randomUUID()}`;
  const subjectMatch = /^Subject:[ \t]*(.*(?:\r\n[ \t].*)*)/im.exec(bounce.originalHeaders);
  const rawOriginalSubject = subjectMatch?.[1]?.replace(/\r\n[ \t]+/g, ' ').trim();
  const originalSubject = rawOriginalSubject ? decodeMimeHeader(rawOriginalSubject) : '';
  const subject = originalSubject ? `Undeliverable: ${originalSubject}` : 'Undeliverable message';
  const expired = bounce.reason === 'expired';
  const lines = bounce.recipients.map(
    (entry) => `  ${entry.recipient}: ${expired ? 'delivery kept failing and was given up' : `${entry.code} ${stripCrLf(entry.message)}`}`,
  );
  const human = [
    "Your message couldn't be delivered to these recipients:",
    '',
    ...lines,
    '',
    expired
      ? 'The receiving server was unreachable or kept deferring the message, so QuantMail stopped retrying.'
      : 'The receiving server refused the message. Check the address and try again.',
  ].join('\r\n');
  const perRecipient = bounce.recipients
    .map((entry) => {
      const status = expired ? '4.4.7' : (/\b([245]\.\d{1,3}\.\d{1,3})\b/.exec(entry.message)?.[1] ?? (/^4/.test(entry.code) ? '4.0.0' : '5.0.0'));
      return [
        `Final-Recipient: rfc822; ${stripCrLf(entry.recipient)}`,
        `Action: failed`,
        `Status: ${status}`,
        ...(expired ? [] : [`Diagnostic-Code: smtp; ${stripCrLf(`${entry.code} ${entry.message}`)}`]),
      ].join('\r\n');
    })
    .join('\r\n\r\n');
  const encodedSubject = /^[\x20-\x7e]*$/.test(subject)
    ? stripCrLf(subject)
    : `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
  return [
    `From: ${from}`,
    `To: <${stripCrLf(bounce.originalSender)}>`,
    `Subject: ${encodedSubject}`,
    `Date: ${now.toUTCString()}`,
    `Message-ID: <dsn-${randomUUID()}@${options.reportingMta}>`,
    `In-Reply-To: ${stripCrLf(bounce.messageId)}`,
    `References: ${stripCrLf(bounce.messageId)}`,
    'Auto-Submitted: auto-replied',
    'MIME-Version: 1.0',
    `Content-Type: multipart/report; report-type=delivery-status; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    human,
    '',
    `--${boundary}`,
    'Content-Type: message/delivery-status',
    '',
    `Reporting-MTA: dns; ${options.reportingMta}`,
    `Arrival-Date: ${now.toUTCString()}`,
    '',
    perRecipient,
    '',
    `--${boundary}`,
    'Content-Type: text/rfc822-headers',
    '',
    bounce.originalHeaders.replace(/\r?\n/g, '\r\n'),
    '',
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

export interface SovereignEnginePaths {
  engine: SovereignMailEngine;
  inbound?: SmtpInboundServer;
}

export interface CreateSovereignMailEngineOptions extends SovereignMailEngineOptions {
  inbound?: Omit<SmtpInboundServerOptions, 'onMessage'> & {
    enabled?: boolean;
    onMessage: (envelope: InboundEnvelope) => Promise<void> | void;
  };
}

export function createSovereignMailEngine(options: CreateSovereignMailEngineOptions = {}): SovereignMailEngine {
  return new SovereignMailEngine(options);
}
