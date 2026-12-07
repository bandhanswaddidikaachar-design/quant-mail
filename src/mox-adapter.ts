import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { resolveMx, resolveTxt } from 'node:dns/promises';
import { MAX_TOTAL_ATTACHMENT_BYTES } from './attachment-limits.js';

export class MoxAdapterError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'MoxAdapterError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface MoxSendRequest {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string;
  subject: string;
  text?: string;
  html?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  headers?: Record<string, string>;
  /** Queue metadata propagated to delivery webhooks (`X-Mox-Extra-*` / `Extra`). */
  Extra?: Record<string, string>;
  /** Require the SMTP `REQUIRETLS` extension (verified TLS along the delivery path). */
  RequireTLS?: boolean;
  /** RFC 3339 timestamp at which the first delivery attempt may start. */
  FutureRelease?: string;
  /** Store a copy of the outgoing message in the configured Sent mailbox. */
  SaveSent?: boolean;
  /** Alternative representations added as a `multipart/alternative` part. */
  AlternativeFiles?: MoxFile[];
  /** Inline files added as a `multipart/related` part (referenced with `cid:`). */
  InlineFiles?: MoxFile[];
  /** Files added as a `multipart/mixed` part (downloadable attachments). */
  AttachedFiles?: MoxFile[];
  /** camelCase convenience aliases for the mox wire fields above. */
  extra?: Record<string, string>;
  requireTls?: boolean;
  futureRelease?: string;
  saveSent?: boolean;
  inlineFiles?: MoxFile[];
  attachedFiles?: MoxFile[];
}

export interface MoxSendResult {
  messageId: string;
  submitId: string;
  acceptedAt: string;
  status: 'ACCEPTED';
  provider: 'mox-webapi' | 'sovereign-smtp';
}

/**
 * File attached to a `Send` request. `Data` is the Base64-encoded content, per
 * the mox `webapi.File` wire type.
 */
export interface MoxFile {
  Name?: string;
  ContentType?: string;
  ContentID?: string;
  Data: string;
}

export interface MoxNameAddress {
  Name?: string;
  Address: string;
}

export interface MoxMimeStructure {
  ContentType?: string;
  ContentTypeParams?: Record<string, string>;
  ContentID?: string;
  ContentDisposition?: string;
  Filename?: string;
  DecodedSize?: number;
  Parts?: MoxMimeStructure[];
}

export interface MoxMessageGetResponse {
  Message?: {
    From?: MoxNameAddress[];
    To?: MoxNameAddress[];
    CC?: MoxNameAddress[];
    BCC?: MoxNameAddress[];
    ReplyTo?: MoxNameAddress[];
    MessageID?: string;
    InReplyTo?: string;
    References?: string[];
    Date?: string;
    Subject?: string;
    Text?: string;
    HTML?: string;
  };
  Structure?: MoxMimeStructure;
  Meta?: Record<string, unknown>;
}

export interface MoxSuppressionEntry {
  email: string;
  reason: string;
  createdAt: string;
}

export interface MoxHealthResult {
  reachable: boolean;
  baseUrl: string;
  statusCode?: number;
}

export interface MoxClientPort {
  sendMessage(request: MoxSendRequest): Promise<MoxSendResult>;
  getSuppressionList(): Promise<MoxSuppressionEntry[]>;
  addSuppression(email: string, reason: string): Promise<MoxSuppressionEntry>;
  healthCheck(): Promise<MoxHealthResult>;
}

export interface MoxWebApiClientConfig {
  baseUrl: string;
  username: string;
  password: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /**
   * Wire encoding for API calls.
   *
   * - `form` (default): real mox `application/x-www-form-urlencoded` with a
   *   `request=<JSON>` field, as used by `mjl-/mox/webapi.Client`.
   * - `json`: legacy `application/json` body used by some gateways/proxies.
   */
  wireFormat?: 'form' | 'json';
}

function normalizeMessageId(rawId: string | undefined, domain = 'quantmail.in'): string {
  const trimmed = rawId?.trim();
  if (trimmed) {
    if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
      return trimmed;
    }
    return `<${trimmed.replace(/^<+|>+$/g, '')}>`;
  }
  return `<${randomUUID()}@${domain}>`;
}

function extractDomainFromEmail(address: string): string {
  const parsed = parseEmailAddress(address);
  const email = parsed?.address ?? address;
  const atIndex = email.lastIndexOf('@');
  if (atIndex === -1) return 'quantmail.in';
  const domain = email.slice(atIndex + 1).trim().toLowerCase();
  return domain || 'quantmail.in';
}

/**
 * Production HTTP client for `mjl-/mox` (MIT) WebAPI v0 (`/webapi/v0/*`).
 * Uses HTTP Basic authentication per Mox WebAPI specification with zero third-party deps.
 */
export class MoxWebApiClient implements MoxClientPort {
  private readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly wireFormat: 'form' | 'json';

  constructor(config: MoxWebApiClientConfig) {
    const trimmedUrl = config.baseUrl.trim().replace(/\/+$/, '');
    if (!trimmedUrl || !/^https?:\/\//i.test(trimmedUrl)) {
      throw new MoxAdapterError('INVALID_MOX_CONFIG', 'Mox WebAPI baseUrl must be a valid http(s) URL', 400);
    }
    if (!config.username.trim() || !config.password) {
      throw new MoxAdapterError('INVALID_MOX_CONFIG', 'Mox WebAPI username and password are required', 400);
    }
    this.baseUrl = trimmedUrl;
    this.authHeader = `Basic ${Buffer.from(`${config.username}:${config.password}`, 'utf8').toString('base64')}`;
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.wireFormat = config.wireFormat ?? 'form';
  }

  async sendMessage(request: MoxSendRequest): Promise<MoxSendResult> {
    if (!request.from.trim()) {
      throw new MoxAdapterError('INVALID_SEND_REQUEST', 'Sender "from" address is required', 400);
    }
    if (!Array.isArray(request.to) || request.to.length === 0) {
      throw new MoxAdapterError('INVALID_SEND_REQUEST', 'At least one "to" recipient is required', 400);
    }

    const fromDomain = extractDomainFromEmail(request.from);
    const messageId = normalizeMessageId(request.messageId, fromDomain);
    const headers: Array<[string, string]> = [];
    if (request.headers) {
      for (const [key, value] of Object.entries(request.headers)) {
        headers.push([key, value]);
      }
    }

    // mox derives `In-Reply-To` from the last element of `References`; send the
    // RFC 5322 chain natively instead of duplicating both as raw headers.
    const references = (request.references ?? []).map((ref) => normalizeMessageId(ref, fromDomain));
    if (request.inReplyTo) {
      const inReplyTo = normalizeMessageId(request.inReplyTo, fromDomain);
      if (references[references.length - 1] !== inReplyTo) {
        references.push(inReplyTo);
      }
    }

    const payload = {
      From: [{ Address: parseEmailAddress(request.from)?.address ?? request.from }],
      To: request.to.map((addr) => ({ Address: parseEmailAddress(addr)?.address ?? addr })),
      CC: (request.cc ?? []).map((addr) => ({ Address: parseEmailAddress(addr)?.address ?? addr })),
      BCC: (request.bcc ?? []).map((addr) => ({ Address: parseEmailAddress(addr)?.address ?? addr })),
      ReplyTo: request.replyTo ? [{ Address: parseEmailAddress(request.replyTo)?.address ?? request.replyTo }] : undefined,
      Subject: request.subject,
      Text: request.text ?? '',
      HTML: request.html ?? '',
      MessageID: messageId,
      References: references.length > 0 ? references : undefined,
      Headers: headers,
      Extra: request.Extra ?? request.extra,
      RequireTLS: request.RequireTLS ?? request.requireTls,
      FutureRelease: request.FutureRelease ?? request.futureRelease,
      SaveSent: request.SaveSent ?? request.saveSent,
      AlternativeFiles: request.AlternativeFiles,
      InlineFiles: request.InlineFiles ?? request.inlineFiles,
      AttachedFiles: request.AttachedFiles ?? request.attachedFiles,
    };

    const response = await this.requestJson<{ MessageID?: string; Submissions?: Array<{ QueueMsgID?: number | string }> }>(
      '/webapi/v0/Send',
      'POST',
      payload,
    );

    const firstSubmit = response.Submissions?.[0]?.QueueMsgID;
    return {
      messageId: response.MessageID ? normalizeMessageId(response.MessageID, fromDomain) : messageId,
      submitId: firstSubmit !== undefined ? String(firstSubmit) : `mox-${randomUUID()}`,
      acceptedAt: new Date().toISOString(),
      status: 'ACCEPTED',
      provider: 'mox-webapi',
    };
  }

  async getSuppressionList(): Promise<MoxSuppressionEntry[]> {
    const response = await this.requestJson<{
      Suppressions?: Array<{ Account?: string; BaseAddress?: string; Created?: string; Reason?: string }>;
    }>('/webapi/v0/SuppressionList', 'POST', {});

    return (response.Suppressions ?? [])
      .filter((entry): entry is { BaseAddress: string; Created?: string; Reason?: string } => Boolean(entry.BaseAddress))
      .map((entry) => ({
        email: entry.BaseAddress.toLowerCase(),
        reason: entry.Reason ?? 'suppressed',
        createdAt: entry.Created ?? new Date().toISOString(),
      }));
  }

  async addSuppression(email: string, reason: string): Promise<MoxSuppressionEntry> {
    const normalized = (parseEmailAddress(email)?.address ?? email).trim().toLowerCase();
    if (!normalized.includes('@')) {
      throw new MoxAdapterError('INVALID_EMAIL', `Invalid suppression address '${email}'`, 400);
    }

    await this.requestJson('/webapi/v0/SuppressionAdd', 'POST', {
      EmailAddress: normalized,
      Manual: true,
      Reason: reason.trim() || 'manual-suppression',
    });

    return {
      email: normalized,
      reason: reason.trim() || 'manual-suppression',
      createdAt: new Date().toISOString(),
    };
  }

  async removeSuppression(email: string): Promise<boolean> {
    const normalized = (parseEmailAddress(email)?.address ?? email).trim().toLowerCase();
    if (!normalized.includes('@')) {
      throw new MoxAdapterError('INVALID_EMAIL', `Invalid suppression address '${email}'`, 400);
    }
    await this.requestJson('/webapi/v0/SuppressionRemove', 'POST', { EmailAddress: normalized });
    return true;
  }

  async isSuppressed(email: string): Promise<boolean> {
    const normalized = (parseEmailAddress(email)?.address ?? email).trim().toLowerCase();
    if (!normalized.includes('@')) {
      throw new MoxAdapterError('INVALID_EMAIL', `Invalid suppression address '${email}'`, 400);
    }
    const response = await this.requestJson<{ Present?: boolean }>('/webapi/v0/SuppressionPresent', 'POST', {
      EmailAddress: normalized,
    });
    return response.Present === true;
  }

  async getMessage(msgId: number): Promise<MoxMessageGetResponse> {
    assertMessageId(msgId);
    return this.requestJson<MoxMessageGetResponse>('/webapi/v0/MessageGet', 'POST', { MsgID: msgId });
  }

  /** Returns the decoded bytes of one MIME part (raw, non-JSON response body). */
  async getMessagePart(msgId: number, partPath: number[]): Promise<Buffer> {
    assertMessageId(msgId);
    if (!Array.isArray(partPath)) {
      throw new MoxAdapterError('INVALID_PART_PATH', 'Message part path must be an array of part indexes', 400);
    }
    for (const index of partPath) {
      if (!Number.isInteger(index) || index < 0) {
        throw new MoxAdapterError('INVALID_PART_PATH', 'Message part indexes must be non-negative integers', 400);
      }
    }
    return this.requestRaw('/webapi/v0/MessagePartGet', { MsgID: msgId, PartPath: partPath });
  }

  async addMessageFlags(msgId: number, flags: string[]): Promise<void> {
    assertMessageId(msgId);
    await this.requestJson('/webapi/v0/MessageFlagsAdd', 'POST', {
      MsgID: msgId,
      Flags: sanitizeFlags(flags),
    });
  }

  async removeMessageFlags(msgId: number, flags: string[]): Promise<void> {
    assertMessageId(msgId);
    await this.requestJson('/webapi/v0/MessageFlagsRemove', 'POST', {
      MsgID: msgId,
      Flags: sanitizeFlags(flags),
    });
  }

  async moveMessage(msgId: number, destMailboxName: string): Promise<void> {
    assertMessageId(msgId);
    const destination = destMailboxName?.trim();
    if (!destination) {
      throw new MoxAdapterError('INVALID_MAILBOX', 'Destination mailbox name is required', 400);
    }
    await this.requestJson('/webapi/v0/MessageMove', 'POST', {
      MsgID: msgId,
      DestMailboxName: destination,
    });
  }

  async healthCheck(): Promise<MoxHealthResult> {
    try {
      const encoded = this.encodeRequestBody({});
      const response = await this.fetchImpl(`${this.baseUrl}/webapi/v0/SuppressionList`, {
        method: 'POST',
        headers: {
          authorization: this.authHeader,
          'content-type': encoded.contentType,
        },
        body: encoded.body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return {
        reachable: response.ok,
        baseUrl: this.baseUrl,
        statusCode: response.status,
      };
    } catch {
      return {
        reachable: false,
        baseUrl: this.baseUrl,
      };
    }
  }

  /**
   * Encodes a request the way mox expects it: an `application/x-www-form-urlencoded`
   * form with a single JSON `request` field. `@` is left literal because it is a
   * legal form-body character and form decoders treat `%40` and `@` identically,
   * keeping addresses readable in proxy logs.
   */
  private encodeRequestBody(body: unknown): { body: string; contentType: string } {
    if (this.wireFormat === 'json') {
      return { body: JSON.stringify(body ?? {}), contentType: 'application/json; charset=utf-8' };
    }
    const params = new URLSearchParams({ request: JSON.stringify(body ?? {}) });
    return {
      body: params.toString().replace(/%40/gi, '@'),
      contentType: 'application/x-www-form-urlencoded',
    };
  }

  private httpError(method: string, path: string, status: number, text: string): MoxAdapterError {
    let code = 'MOX_WEBAPI_ERROR';
    let detail = text.slice(0, 300);
    try {
      const parsed = JSON.parse(text) as { Code?: unknown; Message?: unknown };
      if (typeof parsed.Code === 'string' && parsed.Code.trim()) {
        code = parsed.Code.trim();
      }
      if (typeof parsed.Message === 'string' && parsed.Message.trim()) {
        detail = parsed.Message.trim();
      }
    } catch {
      // Non-JSON error body: keep the truncated text.
    }
    return new MoxAdapterError(
      code,
      `Mox WebAPI ${method} ${path} failed with HTTP ${status}: ${detail}`,
      status >= 400 && status < 600 ? status : 502,
    );
  }

  private async requestJson<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
    const encoded = body === undefined ? undefined : this.encodeRequestBody(body);
    const headers: Record<string, string> = {
      authorization: this.authHeader,
      accept: 'application/json',
    };
    if (encoded) {
      headers['content-type'] = encoded.contentType;
    }

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: encoded?.body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const text = await response.text();
    if (!response.ok) {
      throw this.httpError(method, path, response.status, text);
    }

    if (!text.trim()) {
      return {} as T;
    }

    try {
      return JSON.parse(text) as T;
    } catch {
      throw new MoxAdapterError('MOX_INVALID_RESPONSE', `Mox WebAPI ${path} returned non-JSON response`, 502);
    }
  }

  private async requestRaw(path: string, body: unknown): Promise<Buffer> {
    const encoded = this.encodeRequestBody(body);
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        authorization: this.authHeader,
        'content-type': encoded.contentType,
        accept: 'text/plain, application/octet-stream',
      },
      body: encoded.body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      const text = await response.text();
      throw this.httpError('POST', path, response.status, text);
    }
    return Buffer.from(await response.arrayBuffer());
  }
}

function assertMessageId(msgId: number): void {
  if (!Number.isInteger(msgId) || msgId < 1) {
    throw new MoxAdapterError('INVALID_MESSAGE_ID', `Mox MsgID must be a positive integer, got '${String(msgId)}'`, 400);
  }
}

function sanitizeFlags(flags: string[]): string[] {
  if (!Array.isArray(flags) || flags.length === 0) {
    throw new MoxAdapterError('INVALID_FLAGS', 'At least one message flag is required', 400);
  }
  const cleaned = flags.map((flag) => flag.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    throw new MoxAdapterError('INVALID_FLAGS', 'At least one non-empty message flag is required', 400);
  }
  return cleaned;
}

export interface RecordedMoxDelivery {
  request: MoxSendRequest;
  result: MoxSendResult;
}

/**
 * Deterministic in-memory Mox WebAPI port for local development & automated verification
 * when a remote Go Mox daemon is not attached.
 */
export class InMemoryMoxClient implements MoxClientPort {
  readonly deliveries: RecordedMoxDelivery[] = [];
  private readonly suppressions = new Map<string, MoxSuppressionEntry>();

  async sendMessage(request: MoxSendRequest): Promise<MoxSendResult> {
    if (!request.from.trim()) {
      throw new MoxAdapterError('INVALID_SEND_REQUEST', 'Sender "from" address is required', 400);
    }
    if (!Array.isArray(request.to) || request.to.length === 0) {
      throw new MoxAdapterError('INVALID_SEND_REQUEST', 'At least one "to" recipient is required', 400);
    }

    const allRecipients = [...request.to, ...(request.cc ?? []), ...(request.bcc ?? [])];
    for (const recipient of allRecipients) {
      const normalized = (parseEmailAddress(recipient)?.address ?? recipient).trim().toLowerCase();
      if (this.suppressions.has(normalized)) {
        throw new MoxAdapterError(
          'RECIPIENT_SUPPRESSED',
          `Recipient '${normalized}' is on the Mox suppression list`,
          422,
        );
      }
    }

    const fromDomain = extractDomainFromEmail(request.from);
    const result: MoxSendResult = {
      messageId: normalizeMessageId(request.messageId, fromDomain),
      submitId: `mox-local-${randomUUID()}`,
      acceptedAt: new Date().toISOString(),
      status: 'ACCEPTED',
      provider: 'mox-webapi',
    };

    this.deliveries.push({
      request: {
        ...request,
        to: [...request.to],
        cc: request.cc ? [...request.cc] : undefined,
        bcc: request.bcc ? [...request.bcc] : undefined,
        references: request.references ? [...request.references] : undefined,
        headers: request.headers ? { ...request.headers } : undefined,
      },
      result,
    });

    return result;
  }

  async getSuppressionList(): Promise<MoxSuppressionEntry[]> {
    return [...this.suppressions.values()];
  }

  async addSuppression(email: string, reason: string): Promise<MoxSuppressionEntry> {
    const normalized = (parseEmailAddress(email)?.address ?? email).trim().toLowerCase();
    if (!normalized.includes('@')) {
      throw new MoxAdapterError('INVALID_EMAIL', `Invalid suppression address '${email}'`, 400);
    }
    const entry: MoxSuppressionEntry = {
      email: normalized,
      reason: reason.trim() || 'manual-suppression',
      createdAt: new Date().toISOString(),
    };
    this.suppressions.set(normalized, entry);
    return entry;
  }

  async removeSuppression(email: string): Promise<boolean> {
    const normalized = (parseEmailAddress(email)?.address ?? email).trim().toLowerCase();
    if (!normalized.includes('@')) {
      throw new MoxAdapterError('INVALID_EMAIL', `Invalid suppression address '${email}'`, 400);
    }
    return this.suppressions.delete(normalized);
  }

  async isSuppressed(email: string): Promise<boolean> {
    const normalized = (parseEmailAddress(email)?.address ?? email).trim().toLowerCase();
    if (!normalized.includes('@')) {
      throw new MoxAdapterError('INVALID_EMAIL', `Invalid suppression address '${email}'`, 400);
    }
    return this.suppressions.has(normalized);
  }

  async healthCheck(): Promise<MoxHealthResult> {
    return {
      reachable: true,
      baseUrl: 'in-memory://mox-webapi',
      statusCode: 200,
    };
  }
}

export interface WebhookSignatureOptions {
  /** Optional Unix timestamp (seconds) bound into signed payload `${timestampSec}.${rawBody}` */
  timestampSec?: number;
  /** Maximum allowed replay skew in seconds when `timestampSec` is provided (default: 300s) */
  maxSkewSeconds?: number;
  /** Clock override for deterministic verification tests */
  nowMs?: number;
}

export interface WebhookSignatureVerificationResult {
  valid: boolean;
  algorithm: 'hmac-sha256';
  reason?: string;
}

function buildWebhookSigningBuffer(rawBody: string | Buffer, timestampSec?: number): Buffer {
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  if (timestampSec === undefined) {
    return bodyBuf;
  }
  return Buffer.concat([Buffer.from(`${timestampSec}.`, 'utf8'), bodyBuf]);
}

/**
 * Computes an HMAC-SHA256 signature for Mox inbound webhook payloads.
 */
export function signMoxWebhookPayload(
  rawBody: string | Buffer,
  secret: string | Buffer,
  options: { prefix?: 'sha256=' | ''; timestampSec?: number } = {},
): string {
  const secretBuf = Buffer.isBuffer(secret) ? secret : Buffer.from(secret, 'utf8');
  if (secretBuf.length === 0) {
    throw new MoxAdapterError('INVALID_WEBHOOK_SECRET', 'Webhook signing secret must not be empty', 400);
  }
  const payload = buildWebhookSigningBuffer(rawBody, options.timestampSec);
  const digestHex = createHmac('sha256', secretBuf).update(payload).digest('hex');
  const prefix = options.prefix ?? 'sha256=';
  return `${prefix}${digestHex}`;
}

/**
 * Constant-time HMAC-SHA256 inbound webhook signature verifier using `crypto.timingSafeEqual`.
 * Fails closed on empty secrets, malformed hex, mismatched lengths, or expired replay windows.
 */
export function verifyMoxWebhookSignature(
  rawBody: string | Buffer,
  signatureHeader: string | null | undefined,
  secret: string | Buffer,
  options: WebhookSignatureOptions = {},
): WebhookSignatureVerificationResult {
  const secretBuf = Buffer.isBuffer(secret) ? secret : Buffer.from(secret, 'utf8');
  // A whitespace-only key is a misconfiguration (e.g. `MOX_WEBHOOK_SECRET="   "`), not a key.
  if (secretBuf.toString('utf8').trim().length === 0) {
    return { valid: false, algorithm: 'hmac-sha256', reason: 'EMPTY_SECRET' };
  }

  if (!signatureHeader || !signatureHeader.trim()) {
    return { valid: false, algorithm: 'hmac-sha256', reason: 'MISSING_SIGNATURE' };
  }

  if (options.timestampSec !== undefined) {
    if (!Number.isFinite(options.timestampSec)) {
      return { valid: false, algorithm: 'hmac-sha256', reason: 'INVALID_TIMESTAMP' };
    }
    const maxSkew = options.maxSkewSeconds ?? 300;
    const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
    if (Math.abs(nowSec - options.timestampSec) > maxSkew) {
      return { valid: false, algorithm: 'hmac-sha256', reason: 'TIMESTAMP_OUT_OF_WINDOW' };
    }
  }

  const trimmed = signatureHeader.trim();
  const normalizedHex = trimmed.replace(/^(?:sha256=|v1=)/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(normalizedHex)) {
    return { valid: false, algorithm: 'hmac-sha256', reason: 'MALFORMED_SIGNATURE_FORMAT' };
  }

  const providedBuf = Buffer.from(normalizedHex, 'hex');
  const payload = buildWebhookSigningBuffer(rawBody, options.timestampSec);
  const expectedBuf = createHmac('sha256', secretBuf).update(payload).digest();

  if (providedBuf.length !== expectedBuf.length) {
    return { valid: false, algorithm: 'hmac-sha256', reason: 'DIGEST_LENGTH_MISMATCH' };
  }

  const matches = timingSafeEqual(expectedBuf, providedBuf);
  if (!matches) {
    return { valid: false, algorithm: 'hmac-sha256', reason: 'SIGNATURE_MISMATCH' };
  }

  return { valid: true, algorithm: 'hmac-sha256' };
}

export interface MoxWebhookRequestVerifierOptions {
  /** Shared HMAC secret. Empty, whitespace-only or missing makes every request fail closed. */
  secret: string | Buffer | undefined;
  /** Allowed clock skew for `x-mox-timestamp`, in seconds (default 300). */
  maxSkewSeconds?: number;
  /** Maximum remembered signatures (default 10000). The oldest entry is evicted first. */
  maxReplayEntries?: number;
  /** Clock override for tests. */
  now?: () => number;
}

export interface MoxWebhookRequestVerification {
  valid: boolean;
  reason?:
    | 'WEBHOOK_SECRET_NOT_CONFIGURED'
    | 'MISSING_SIGNATURE'
    | 'MISSING_TIMESTAMP'
    | 'INVALID_TIMESTAMP'
    | 'REPLAYED_SIGNATURE'
    | string;
}

/**
 * Strict verifier shared by every signed webhook route. A request must carry
 * `x-mox-signature` (`sha256=<hex>` or bare hex) and `x-mox-timestamp` (Unix seconds);
 * the HMAC covers `${timestamp}.${rawBody}`. The timestamp must be within the skew
 * window, and each accepted signature is remembered for twice that window so the
 * same request cannot be replayed. There is no unsigned or timestamp-less fallback.
 */
export function createMoxWebhookRequestVerifier(options: MoxWebhookRequestVerifierOptions): {
  verify(rawBody: Buffer | string, headers: Record<string, string | string[] | undefined>): MoxWebhookRequestVerification;
} {
  const maxSkewSeconds = options.maxSkewSeconds ?? 300;
  const maxEntries = Math.max(1, options.maxReplayEntries ?? 10_000);
  const replayTtlMs = maxSkewSeconds * 2 * 1000;
  const now = options.now ?? Date.now;
  const seen = new Map<string, number>();
  const secret = options.secret;
  const secretConfigured =
    secret !== undefined && (Buffer.isBuffer(secret) ? secret.toString('utf8') : secret).trim().length > 0;

  const firstHeader = (value: string | string[] | undefined): string | undefined =>
    Array.isArray(value) ? value[0] : value;

  const prune = (nowMs: number): void => {
    for (const [key, expiresAt] of seen) {
      if (expiresAt <= nowMs) seen.delete(key);
    }
  };

  return {
    verify(rawBody, headers) {
      if (secret === undefined || !secretConfigured) {
        return { valid: false, reason: 'WEBHOOK_SECRET_NOT_CONFIGURED' };
      }
      const signature = firstHeader(headers['x-mox-signature'])?.trim();
      if (!signature) return { valid: false, reason: 'MISSING_SIGNATURE' };
      const timestampRaw = firstHeader(headers['x-mox-timestamp'])?.trim();
      if (!timestampRaw) return { valid: false, reason: 'MISSING_TIMESTAMP' };
      if (!/^\d{1,12}$/.test(timestampRaw)) return { valid: false, reason: 'INVALID_TIMESTAMP' };

      const nowMs = now();
      const result = verifyMoxWebhookSignature(rawBody, signature, secret, {
        timestampSec: Number(timestampRaw),
        maxSkewSeconds,
        nowMs,
      });
      if (!result.valid) return { valid: false, reason: result.reason };

      const replayKey = signature.replace(/^(?:sha256=|v1=)/i, '').toLowerCase();
      const expiresAt = seen.get(replayKey);
      if (expiresAt !== undefined && expiresAt > nowMs) {
        return { valid: false, reason: 'REPLAYED_SIGNATURE' };
      }
      if (seen.size >= maxEntries) prune(nowMs);
      while (seen.size >= maxEntries) {
        const oldest = seen.keys().next().value;
        if (oldest === undefined) break;
        seen.delete(oldest);
      }
      seen.set(replayKey, nowMs + replayTtlMs);
      return { valid: true };
    },
  };
}

export interface MoxIncomingWebhookMeta {
  MsgID?: number;
  MailFrom: string;
  MailFromValidated: boolean;
  MsgFromValidated: boolean;
  RcptTo: string;
  DKIMVerifiedDomains: string[];
  RemoteIP: string;
  Received?: string;
  MailboxName: string;
  Automated: boolean;
}

/** Parsed `webhook.Incoming` payload (JSON POST body). */
export interface MoxIncomingWebhook {
  Version: number;
  From: MoxNameAddress[];
  To: MoxNameAddress[];
  CC: MoxNameAddress[];
  BCC: MoxNameAddress[];
  ReplyTo: MoxNameAddress[];
  Subject: string;
  MessageID: string;
  InReplyTo: string;
  References: string[];
  Date?: string;
  Text: string;
  HTML: string;
  Structure: MoxMimeStructure;
  Meta: MoxIncomingWebhookMeta;
  /** Lowercase aliases mirroring the parsed fields. */
  from: MoxNameAddress[];
  to: MoxNameAddress[];
  subject: string;
  messageId: string;
  inReplyTo: string;
  references: string[];
  text: string;
  html: string;
  structure: MoxMimeStructure;
  meta: MoxIncomingWebhookMeta;
  raw: Record<string, unknown>;
}

/** Parsed `webhook.Outgoing` payload (JSON POST body). */
export interface MoxOutgoingWebhook {
  Version: number;
  Event: string;
  DSN: boolean;
  Suppressing: boolean;
  QueueMsgID: number;
  FromID: string;
  MessageID: string;
  Subject: string;
  WebhookQueued?: string;
  SMTPCode?: number;
  SMTPEnhancedCode?: string;
  Error?: string;
  Extra: Record<string, string>;
  /** True for `delivered`, `relayed`, and `expanded` events. */
  delivered: boolean;
  /** True for `failed` and `suppressed` events. */
  failed: boolean;
  /** Whether this event should add an address to the suppression list. */
  shouldSuppress: boolean;
  /** Addresses (with reasons) that should be persisted as suppressions. */
  suppressionEntries: MoxSuppressionEntry[];
  /** Lowercase aliases mirroring the parsed fields. */
  event: string;
  dsn: boolean;
  suppressing: boolean;
  queueMsgId: number;
  messageId: string;
  subject: string;
  smtpCode?: number;
  error?: string;
  extra: Record<string, string>;
  raw: Record<string, unknown>;
}

export interface MoxSuppressionSink {
  addSuppression(entry: {
    ownerId: string;
    email: string;
    reason?: string;
    source?: string;
    createdAt?: string;
  }): unknown;
}

export interface MoxGatewayAuthOptions {
  /** Expected static bearer token (`Authorization: Bearer <token>`). */
  bearerToken?: string;
  /** Expected HTTP Basic credentials (`Authorization: Basic ...`). */
  basicAuth?: { username: string; password: string };
}

export interface MoxGatewayAuthResult {
  valid: boolean;
  scheme: 'bearer' | 'basic' | 'none';
  reason?: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function pickValue(source: Record<string, unknown>, ...names: string[]): unknown {
  const byLower = new Map<string, unknown>();
  for (const [key, value] of Object.entries(source)) {
    byLower.set(key.toLowerCase(), value);
  }
  for (const name of names) {
    const value = byLower.get(name.toLowerCase());
    if (value !== undefined) return value;
  }
  return undefined;
}

function pickText(source: Record<string, unknown>, ...names: string[]): string {
  const value = pickValue(source, ...names);
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  return String(value);
}

function pickNumber(source: Record<string, unknown>, ...names: string[]): number | undefined {
  const value = pickValue(source, ...names);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function pickBoolean(source: Record<string, unknown>, ...names: string[]): boolean {
  const value = pickValue(source, ...names);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return /^(?:true|1|yes)$/i.test(value.trim());
  return false;
}

function pickStringArray(source: Record<string, unknown>, ...names: string[]): string[] {
  const value = pickValue(source, ...names);
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim());
}

function parseWebhookJson(input: string | Buffer | Record<string, unknown>, label: string): Record<string, unknown> {
  if (typeof input === 'string' || Buffer.isBuffer(input)) {
    const text = Buffer.isBuffer(input) ? input.toString('utf8') : input;
    if (!text.trim()) {
      throw new MoxAdapterError('INVALID_WEBHOOK_PAYLOAD', `${label} webhook body must not be empty`, 400);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new MoxAdapterError('INVALID_WEBHOOK_PAYLOAD', `${label} webhook body is not valid JSON`, 400);
    }
    const record = asRecord(parsed);
    if (Object.keys(record).length === 0) {
      throw new MoxAdapterError('INVALID_WEBHOOK_PAYLOAD', `${label} webhook body must be a JSON object`, 400);
    }
    return record;
  }
  const record = asRecord(input);
  if (Object.keys(record).length === 0) {
    throw new MoxAdapterError('INVALID_WEBHOOK_PAYLOAD', `${label} webhook payload must be a non-empty object`, 400);
  }
  return record;
}

function parseMoxNameAddresses(value: unknown): MoxNameAddress[] {
  if (!Array.isArray(value)) return [];
  const result: MoxNameAddress[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    const address = pickText(record, 'Address', 'address').trim();
    if (!address) continue;
    const name = pickText(record, 'Name', 'name').trim();
    result.push(name ? { Name: name, Address: address } : { Address: address });
  }
  return result;
}

function parseMoxStructure(value: unknown): MoxMimeStructure {
  const record = asRecord(value);
  const params: Record<string, string> = {};
  for (const [key, entry] of Object.entries(asRecord(pickValue(record, 'ContentTypeParams', 'contentTypeParams')))) {
    if (typeof entry === 'string') params[key] = entry;
  }
  const partsValue = pickValue(record, 'Parts', 'parts');
  return {
    ContentType: pickText(record, 'ContentType', 'contentType') || undefined,
    ContentTypeParams: params,
    ContentID: pickText(record, 'ContentID', 'contentId') || undefined,
    ContentDisposition: pickText(record, 'ContentDisposition', 'contentDisposition') || undefined,
    Filename: pickText(record, 'Filename', 'filename') || undefined,
    DecodedSize: pickNumber(record, 'DecodedSize', 'decodedSize'),
    Parts: Array.isArray(partsValue) ? partsValue.map(parseMoxStructure) : [],
  };
}

function parseMoxIncomingMeta(value: unknown): MoxIncomingWebhookMeta {
  const record = asRecord(value);
  return {
    MsgID: pickNumber(record, 'MsgID', 'msgId'),
    MailFrom: pickText(record, 'MailFrom', 'mailFrom'),
    MailFromValidated: pickBoolean(record, 'MailFromValidated', 'mailFromValidated'),
    MsgFromValidated: pickBoolean(record, 'MsgFromValidated', 'msgFromValidated'),
    RcptTo: pickText(record, 'RcptTo', 'rcptTo'),
    DKIMVerifiedDomains: pickStringArray(record, 'DKIMVerifiedDomains', 'dkimVerifiedDomains'),
    RemoteIP: pickText(record, 'RemoteIP', 'remoteIp', 'remoteIP'),
    Received: pickText(record, 'Received', 'received') || undefined,
    MailboxName: pickText(record, 'MailboxName', 'mailboxName'),
    Automated: pickBoolean(record, 'Automated', 'automated'),
  };
}

/**
 * Parses the JSON body mox posts to a configured *incoming delivery* webhook
 * (`webhook.Incoming`). Unknown fields are ignored for forward compatibility.
 */
export function parseMoxIncomingWebhook(
  input: string | Buffer | Record<string, unknown>,
): MoxIncomingWebhook {
  const raw = parseWebhookJson(input, 'Mox incoming');
  const from = parseMoxNameAddresses(pickValue(raw, 'From', 'from'));
  const to = parseMoxNameAddresses(pickValue(raw, 'To', 'to'));
  const cc = parseMoxNameAddresses(pickValue(raw, 'CC', 'Cc', 'cc'));
  const bcc = parseMoxNameAddresses(pickValue(raw, 'BCC', 'Bcc', 'bcc'));
  const replyTo = parseMoxNameAddresses(pickValue(raw, 'ReplyTo', 'replyTo'));
  const subject = pickText(raw, 'Subject', 'subject');
  const messageId = pickText(raw, 'MessageID', 'messageId', 'messageID');
  const inReplyTo = pickText(raw, 'InReplyTo', 'inReplyTo');
  const references = pickStringArray(raw, 'References', 'references');
  const text = pickText(raw, 'Text', 'text');
  const html = pickText(raw, 'HTML', 'Html', 'html');
  const structure = parseMoxStructure(pickValue(raw, 'Structure', 'structure'));
  const meta = parseMoxIncomingMeta(pickValue(raw, 'Meta', 'meta'));

  return {
    Version: pickNumber(raw, 'Version', 'version') ?? 0,
    From: from,
    To: to,
    CC: cc,
    BCC: bcc,
    ReplyTo: replyTo,
    Subject: subject,
    MessageID: messageId,
    InReplyTo: inReplyTo,
    References: references,
    Date: pickText(raw, 'Date', 'date') || undefined,
    Text: text,
    HTML: html,
    Structure: structure,
    Meta: meta,
    from,
    to,
    subject,
    messageId,
    inReplyTo,
    references,
    text,
    html,
    structure,
    meta,
    raw,
  };
}

const WEBHOOK_EMAIL_RE = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

function collectSuppressionEmails(extra: Record<string, string>, errorText: string): string[] {
  const found = new Set<string>();
  const scan = (value: string): void => {
    const parsed = parseEmailAddress(value);
    if (parsed) {
      found.add(parsed.address.toLowerCase());
      return;
    }
    for (const match of value.matchAll(WEBHOOK_EMAIL_RE)) {
      const address = match[0]?.trim();
      if (address) found.add(address.toLowerCase());
    }
  };
  for (const value of Object.values(extra)) {
    if (typeof value === 'string') scan(value);
  }
  if (errorText) scan(errorText);
  return [...found];
}

/**
 * Parses the JSON body mox posts to a configured *outgoing delivery* webhook
 * (`webhook.Outgoing`) and derives QuantMail suppression-list actions.
 *
 * `delivered` clears failure state; `failed`, `suppressed`, and DSN reports
 * that mox marks as `Suppressing` produce ready-to-persist suppression entries
 * (the recipient address is recovered from `Extra` or the error text, since the
 * mox payload itself only carries queue/message identifiers).
 */
export function parseMoxOutgoingWebhook(
  input: string | Buffer | Record<string, unknown>,
): MoxOutgoingWebhook {
  const raw = parseWebhookJson(input, 'Mox outgoing');
  const event = (pickText(raw, 'Event', 'event').trim() || 'unrecognized').toLowerCase();
  const dsn = pickBoolean(raw, 'DSN', 'dsn') || event === 'dsn';
  const suppressing = pickBoolean(raw, 'Suppressing', 'suppressing');
  const smtpCode = pickNumber(raw, 'SMTPCode', 'smtpCode');
  const errorText = pickText(raw, 'Error', 'error');

  const delivered = event === 'delivered' || event === 'relayed' || event === 'expanded';
  const failed = event === 'failed' || event === 'suppressed' || (event === 'dsn' && !delivered);
  const shouldSuppress =
    event === 'suppressed' ||
    suppressing ||
    (failed && (dsn || suppressing || (smtpCode ?? 0) >= 500 || errorText.trim().length > 0)) ||
    (event === 'dsn' && !delivered && ((smtpCode ?? 0) >= 500 || errorText.trim().length > 0));

  const extra: Record<string, string> = {};
  for (const [key, value] of Object.entries(asRecord(pickValue(raw, 'Extra', 'extra')))) {
    if (value === null || value === undefined) continue;
    extra[key] = typeof value === 'string' ? value : String(value);
  }

  const suppressionEntries: MoxSuppressionEntry[] = [];
  if (shouldSuppress) {
    const reasonBase = event === 'suppressed' ? 'mox-suppressed' : `mox-${event || 'failed'}`;
    const reasonDetail = [
      smtpCode !== undefined ? `smtp-${smtpCode}` : undefined,
      pickText(raw, 'SMTPEnhancedCode', 'smtpEnhancedCode') || undefined,
      errorText.trim() || undefined,
    ]
      .filter((part): part is string => Boolean(part))
      .join(': ');
    const reason = reasonDetail ? `${reasonBase}: ${reasonDetail}` : reasonBase;
    const createdAt = new Date().toISOString();
    for (const email of collectSuppressionEmails(extra, errorText)) {
      suppressionEntries.push({ email, reason, createdAt });
    }
  }

  const queueMsgId = pickNumber(raw, 'QueueMsgID', 'queueMsgId') ?? 0;
  const messageId = pickText(raw, 'MessageID', 'messageId', 'messageID');
  const subject = pickText(raw, 'Subject', 'subject');

  return {
    Version: pickNumber(raw, 'Version', 'version') ?? 0,
    Event: event,
    DSN: dsn,
    Suppressing: suppressing,
    QueueMsgID: queueMsgId,
    FromID: pickText(raw, 'FromID', 'fromId', 'fromID'),
    MessageID: messageId,
    Subject: subject,
    WebhookQueued: pickText(raw, 'WebhookQueued', 'webhookQueued') || undefined,
    SMTPCode: smtpCode,
    SMTPEnhancedCode: pickText(raw, 'SMTPEnhancedCode', 'smtpEnhancedCode') || undefined,
    Error: errorText || undefined,
    Extra: extra,
    delivered,
    failed,
    shouldSuppress,
    suppressionEntries,
    event,
    dsn,
    suppressing,
    queueMsgId,
    messageId,
    subject,
    smtpCode,
    error: errorText || undefined,
    extra,
    raw,
  };
}

/**
 * Persists the suppression entries derived from a parsed outgoing webhook into
 * any sink exposing `addSuppression` (including `SqliteMailStore`). Returns the
 * number of entries written.
 */
export function applyMoxOutgoingWebhookSuppressions(
  webhook: MoxOutgoingWebhook,
  sink: MoxSuppressionSink,
  ownerId: string,
): number {
  const owner = ownerId.trim();
  if (!owner) {
    throw new MoxAdapterError('INVALID_OWNER_ID', 'ownerId is required to persist suppressions', 400);
  }
  if (!webhook.shouldSuppress) return 0;
  let written = 0;
  for (const entry of webhook.suppressionEntries) {
    sink.addSuppression({
      ownerId: owner,
      email: entry.email,
      reason: entry.reason,
      source: 'mox-webhook',
      createdAt: entry.createdAt,
    });
    written += 1;
  }
  return written;
}

// Hash both sides to fixed 32-byte digests first, so neither an early length check nor
// timingSafeEqual's own length requirement reveals the expected value's length.
function timingSafeTextEqual(provided: string, expected: string): boolean {
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/**
 * Optional gateway authentication for webhook endpoints that sit behind a
 * reverse proxy using a static bearer token or HTTP Basic credentials, in
 * addition to (or instead of) mox payload HMAC signing.
 */
export function verifyMoxWebhookGatewayAuth(
  authorizationHeader: string | null | undefined,
  options: MoxGatewayAuthOptions,
): MoxGatewayAuthResult {
  const header = authorizationHeader?.trim() ?? '';
  if (!header) {
    return { valid: false, scheme: 'none', reason: 'MISSING_AUTHORIZATION' };
  }

  const bearerToken = options.bearerToken?.trim() ?? '';
  if (bearerToken !== '') {
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (match?.[1]) {
      return timingSafeTextEqual(match[1].trim(), bearerToken)
        ? { valid: true, scheme: 'bearer' }
        : { valid: false, scheme: 'bearer', reason: 'BEARER_TOKEN_MISMATCH' };
    }
  }

  if (options.basicAuth) {
    const match = /^Basic\s+(.+)$/i.exec(header);
    if (match?.[1]) {
      let decoded = '';
      try {
        decoded = Buffer.from(match[1].trim(), 'base64').toString('utf8');
      } catch {
        return { valid: false, scheme: 'basic', reason: 'MALFORMED_BASIC_CREDENTIALS' };
      }
      const separator = decoded.indexOf(':');
      if (separator < 0) {
        return { valid: false, scheme: 'basic', reason: 'MALFORMED_BASIC_CREDENTIALS' };
      }
      const username = decoded.slice(0, separator);
      const password = decoded.slice(separator + 1);
      // Compare both fields every time so a username match is not visible in the timing.
      const usernameOk = timingSafeTextEqual(username, options.basicAuth.username);
      const passwordOk = timingSafeTextEqual(password, options.basicAuth.password);
      return usernameOk && passwordOk
        ? { valid: true, scheme: 'basic' }
        : { valid: false, scheme: 'basic', reason: 'BASIC_CREDENTIALS_MISMATCH' };
    }
    return { valid: false, scheme: 'basic', reason: 'MISSING_BASIC_CREDENTIALS' };
  }

  return { valid: false, scheme: 'none', reason: 'NO_GATEWAY_AUTH_CONFIGURED' };
}

export interface ParsedEmailAddress {
  name?: string;
  address: string;
  raw: string;
}

export interface ParsedRawEmail {
  from: ParsedEmailAddress | null;
  fromRaw: string;
  to: ParsedEmailAddress[];
  cc: ParsedEmailAddress[];
  bcc: ParsedEmailAddress[];
  replyTo: ParsedEmailAddress[];
  subject: string;
  messageId: string;
  inReplyTo: string | null;
  references: string[];
  date: string;
  dateRaw: string;
  body: string;
  textBody: string;
  htmlBody?: string;
  contentType: string;
  listUnsubscribe?: string;
  listId?: string;
  precedence?: string;
  autoSubmitted?: string;
  headers: Record<string, string[]>;
  /** MIME attachments and inline parts with a filename or Content-ID. */
  attachments: ParsedRawAttachment[];
  /** True when attachments were dropped because the decoded total exceeded MAX_TOTAL_ATTACHMENT_BYTES. */
  attachmentsTruncated?: boolean;
}

export interface ParsedRawAttachment {
  filename: string;
  contentType: string;
  sizeBytes: number;
  /** Omitted when the part was over the total size cap (metadata is kept). */
  contentBase64?: string;
  disposition: 'attachment' | 'inline';
  contentId?: string;
}

/**
 * Decodes RFC 2047 encoded-word header tokens (`=?UTF-8?B?...?=` and `=?UTF-8?Q?...?=`).
 */
export function decodeRfc2047(input: string): string {
  // Collapse whitespace strictly between adjacent encoded words per RFC 2047 §6.2
  const collapsed = input.replace(/(\?=\s+)(?==\?)/g, '?=');
  return collapsed.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (full, _charset: string, encoding: string, data: string) => {
    try {
      if (encoding.toUpperCase() === 'B') {
        return Buffer.from(data, 'base64').toString('utf8');
      }
      const bytes: number[] = [];
      for (let i = 0; i < data.length; i += 1) {
        const ch = data[i] ?? '';
        if (ch === '_') {
          bytes.push(0x20);
        } else if (ch === '=' && i + 2 < data.length) {
          const hex = data.slice(i + 1, i + 3);
          if (/^[0-9a-fA-F]{2}$/.test(hex)) {
            bytes.push(Number.parseInt(hex, 16));
            i += 2;
          } else {
            bytes.push(ch.charCodeAt(0));
          }
        } else {
          bytes.push(ch.charCodeAt(0));
        }
      }
      return Buffer.from(bytes).toString('utf8');
    } catch {
      return full;
    }
  });
}

function splitHeaderAddressTokens(value: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inQuotes = false;
  let angleDepth = 0;
  let escaped = false;

  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] ?? '';
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inQuotes) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes) {
      if (ch === '<') {
        angleDepth += 1;
      } else if (ch === '>' && angleDepth > 0) {
        angleDepth -= 1;
      } else if (ch === ',' && angleDepth === 0) {
        if (current.trim()) {
          tokens.push(current.trim());
        }
        current = '';
        continue;
      }
    }
    current += ch;
  }

  if (current.trim()) {
    tokens.push(current.trim());
  }
  return tokens;
}

export function parseEmailAddress(raw: string): ParsedEmailAddress | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const angleMatch = /^(.*?)<([^<>\s]+@[^<>\s]+)>\s*$/.exec(trimmed);
  if (angleMatch) {
    const rawName = (angleMatch[1] ?? '').trim().replace(/^"(.*)"$/, '$1').replace(/\\"/g, '"').trim();
    const address = (angleMatch[2] ?? '').trim().toLowerCase();
    const name = rawName ? decodeRfc2047(rawName) : undefined;
    return name ? { name, address, raw: trimmed } : { address, raw: trimmed };
  }

  const bareMatch = /([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/.exec(trimmed);
  if (bareMatch && bareMatch[1]) {
    return {
      address: bareMatch[1].toLowerCase(),
      raw: trimmed,
    };
  }

  return null;
}

export function parseEmailAddressList(headerValue: string | undefined): ParsedEmailAddress[] {
  if (!headerValue || !headerValue.trim()) {
    return [];
  }
  const results: ParsedEmailAddress[] = [];
  for (const token of splitHeaderAddressTokens(headerValue)) {
    const parsed = parseEmailAddress(token);
    if (parsed) {
      results.push(parsed);
    }
  }
  return results;
}

export function extractMessageIds(headerValue: string | undefined): string[] {
  if (!headerValue || !headerValue.trim()) {
    return [];
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  const angleMatches = headerValue.match(/<[^<>\s]+>/g);
  if (angleMatches && angleMatches.length > 0) {
    for (const id of angleMatches) {
      const normalized = id.trim();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        ids.push(normalized);
      }
    }
    return ids;
  }

  for (const part of headerValue.trim().split(/\s+/)) {
    if (part.includes('@')) {
      const normalized = `<${part.replace(/^<+|>+$/g, '')}>`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        ids.push(normalized);
      }
    }
  }
  return ids;
}

function decodeQuotedPrintableBytes(input: string): Buffer {
  const softUnwrapped = input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < softUnwrapped.length; i += 1) {
    const ch = softUnwrapped[i] ?? '';
    if (ch === '=' && i + 2 < softUnwrapped.length) {
      const hex = softUnwrapped.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    const charBytes = Buffer.from(ch, 'utf8');
    for (const b of charBytes) {
      bytes.push(b);
    }
  }
  return Buffer.from(bytes);
}

function decodeQuotedPrintable(input: string): string {
  return decodeQuotedPrintableBytes(input).toString('utf8');
}

/** Decodes a part body to raw bytes according to its Content-Transfer-Encoding. */
function decodeTransferBytes(body: string, encoding: string | undefined): Buffer {
  const enc = (encoding ?? '').trim().toLowerCase();
  if (enc === 'base64') return Buffer.from(body.replace(/\s+/g, ''), 'base64');
  if (enc === 'quoted-printable') return decodeQuotedPrintableBytes(body);
  return Buffer.from(body, 'utf8');
}

/** Splits `value; a=b; c="d;e"` into the main value and lowercase-keyed raw parameters. */
function splitHeaderParams(header: string): { value: string; raw: Array<[string, string]> } {
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < header.length; i += 1) {
    const ch = header[i] ?? '';
    if (ch === '\\' && inQuotes && i + 1 < header.length) {
      current += header[i + 1];
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ';' && !inQuotes) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  const value = (parts.shift() ?? '').trim();
  const raw: Array<[string, string]> = [];
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    raw.push([part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim()]);
  }
  return { value, raw };
}

function decodeRfc2231Value(value: string, charset: string | undefined): string {
  try {
    const bytes: number[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const ch = value[i] ?? '';
      if (ch === '%' && /^[0-9a-fA-F]{2}$/.test(value.slice(i + 1, i + 3))) {
        bytes.push(Number.parseInt(value.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
      }
    }
    const cs = (charset ?? 'utf-8').toLowerCase();
    const encoding: BufferEncoding = cs === 'iso-8859-1' || cs === 'latin1' || cs === 'us-ascii' ? 'latin1' : 'utf8';
    return Buffer.from(bytes).toString(encoding);
  } catch {
    return value;
  }
}

/**
 * Parses MIME header parameters, including RFC 2231 extended (`name*=utf-8''...`) and
 * continuation (`name*0=`, `name*1*=`) forms. Extended values win over plain ones.
 */
export function parseMimeHeaderParams(header: string | undefined): { value: string; params: Record<string, string> } {
  if (!header) return { value: '', params: {} };
  const { value, raw } = splitHeaderParams(header);
  const plain: Record<string, string> = {};
  const continued = new Map<string, Array<{ index: number; value: string; encoded: boolean }>>();
  const extended: Record<string, string> = {};

  for (const [key, val] of raw) {
    const contMatch = /^([^*]+)\*(\d+)(\*?)$/.exec(key);
    if (contMatch) {
      const name = contMatch[1] ?? '';
      const list = continued.get(name) ?? [];
      list.push({ index: Number(contMatch[2]), value: val, encoded: contMatch[3] === '*' });
      continued.set(name, list);
      continue;
    }
    if (key.endsWith('*')) {
      const name = key.slice(0, -1);
      const m = /^([^']*)'[^']*'(.*)$/.exec(val);
      extended[name] = m ? decodeRfc2231Value(m[2] ?? '', m[1] || undefined) : decodeRfc2231Value(val, undefined);
      continue;
    }
    plain[key] = val;
  }

  for (const [name, list] of continued) {
    list.sort((a, b) => a.index - b.index);
    let charset: string | undefined;
    let out = '';
    for (const [i, piece] of list.entries()) {
      let text = piece.value;
      if (piece.encoded) {
        if (i === 0) {
          const m = /^([^']*)'[^']*'(.*)$/.exec(text);
          if (m) {
            charset = m[1] || undefined;
            text = m[2] ?? '';
          }
        }
        out += decodeRfc2231Value(text, charset);
      } else {
        out += text;
      }
    }
    extended[name] = out;
  }

  return { value, params: { ...plain, ...extended } };
}

interface AttachmentCollector {
  attachments: ParsedRawAttachment[];
  totalBytes: number;
  truncated: boolean;
}

/** Cleans a MIME filename: decodes encoded words, strips paths and control characters. */
function cleanAttachmentFilename(name: string): string {
  const decoded = decodeRfc2047(name).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const base = decoded.split(/[/\\]/).pop() ?? '';
  return base.slice(0, 255).trim();
}

const MIME_EXTENSIONS: Record<string, string> = {
  'message/rfc822': 'eml',
  'text/calendar': 'ics',
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'text/plain': 'txt',
};

/**
 * Returns the attachment for a leaf MIME part, or null when the part is message body text.
 * A part is an attachment when it has `Content-Disposition: attachment`, a filename, a
 * Content-ID on a non-text part, or a non-text, non-multipart type.
 */
function collectAttachmentPart(
  partHeaders: Record<string, string[]>,
  partBodyRaw: string,
  collector: AttachmentCollector,
): boolean {
  const ct = parseMimeHeaderParams(partHeaders['content-type']?.[0] ?? 'text/plain');
  const type = (ct.value || 'text/plain').toLowerCase();
  const cd = parseMimeHeaderParams(partHeaders['content-disposition']?.[0]);
  const disposition = cd.value.toLowerCase();
  const rawName = cd.params['filename'] ?? ct.params['name'];
  const contentIdRaw = partHeaders['content-id']?.[0]?.trim();
  const contentId = contentIdRaw ? contentIdRaw.replace(/^<|>$/g, '') : undefined;
  const isText = type.startsWith('text/plain') || type.startsWith('text/html');

  const isAttachment =
    disposition === 'attachment' ||
    rawName !== undefined ||
    (contentId !== undefined && !isText) ||
    (!isText && !type.startsWith('multipart/'));
  if (!isAttachment) return false;

  let filename = rawName ? cleanAttachmentFilename(rawName) : '';
  if (!filename) {
    const ext = MIME_EXTENSIONS[type] ?? 'bin';
    filename = `attachment-${collector.attachments.length + 1}.${ext}`;
  }
  const bytes = decodeTransferBytes(partBodyRaw, partHeaders['content-transfer-encoding']?.[0]);
  const attachment: ParsedRawAttachment = {
    filename,
    contentType: type,
    sizeBytes: bytes.length,
    disposition: disposition === 'inline' ? 'inline' : 'attachment',
    ...(contentId ? { contentId } : {}),
  };
  if (!collector.truncated && collector.totalBytes + bytes.length <= MAX_TOTAL_ATTACHMENT_BYTES) {
    attachment.contentBase64 = bytes.toString('base64');
    collector.totalBytes += bytes.length;
  } else {
    // Over the cap: keep metadata so the message still lists the file, but drop the content.
    collector.truncated = true;
  }
  collector.attachments.push(attachment);
  return true;
}

function decodeTransferBody(body: string, encoding: string | undefined): string {
  const enc = (encoding ?? '').trim().toLowerCase();
  if (enc === 'base64') {
    const cleaned = body.replace(/\s+/g, '');
    try {
      return Buffer.from(cleaned, 'base64').toString('utf8');
    } catch {
      return body;
    }
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintable(body);
  }
  return body;
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseRawHeaderBlock(headerBlock: string): Record<string, string[]> {
  const headers: Record<string, string[]> = {};
  const unfoldedLines: string[] = [];
  const rawLines = headerBlock.split(/\r?\n/);

  for (const line of rawLines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && unfoldedLines.length > 0) {
      const prevIndex = unfoldedLines.length - 1;
      unfoldedLines[prevIndex] = `${unfoldedLines[prevIndex]} ${line.trim()}`;
    } else if (line.trim().length > 0) {
      unfoldedLines.push(line);
    }
  }

  for (const line of unfoldedLines) {
    const colonIndex = line.indexOf(':');
    if (colonIndex <= 0) continue;
    const key = line.slice(0, colonIndex).trim().toLowerCase();
    const value = line.slice(colonIndex + 1).trim();
    const existing = headers[key];
    if (existing) {
      existing.push(value);
    } else {
      headers[key] = [value];
    }
  }

  return headers;
}

function extractMultipartBodies(
  rawBody: string,
  contentType: string,
  collector?: AttachmentCollector,
  depth = 0,
): { textBody?: string; htmlBody?: string } {
  const boundary = parseMimeHeaderParams(contentType).params['boundary'];
  if (!boundary || depth > 20) {
    return {};
  }

  const delimiter = `--${boundary}`;
  const segments = rawBody.split(delimiter);
  // The preamble before the first delimiter is never a part.
  segments.shift();
  let textBody: string | undefined;
  let htmlBody: string | undefined;

  for (const segment of segments) {
    const trimmedSegment = segment.trim();
    if (!trimmedSegment || trimmedSegment === '--' || segment.startsWith('--')) {
      continue;
    }

    const splitMatch = /\r?\n\r?\n/.exec(segment);
    if (!splitMatch) continue;

    const partHeaderBlock = segment.slice(0, splitMatch.index).trim();
    const partBodyRaw = segment.slice(splitMatch.index + splitMatch[0].length).replace(/\r?\n$/, '');
    const partHeaders = parseRawHeaderBlock(partHeaderBlock);
    const partContentType = (partHeaders['content-type']?.[0] ?? 'text/plain').toLowerCase();
    const partEncoding = partHeaders['content-transfer-encoding']?.[0];

    if (partContentType.startsWith('multipart/')) {
      const nested = extractMultipartBodies(partBodyRaw, partHeaders['content-type']?.[0] ?? partContentType, collector, depth + 1);
      if (!textBody && nested.textBody) textBody = nested.textBody;
      if (!htmlBody && nested.htmlBody) htmlBody = nested.htmlBody;
    } else if (collector && collectAttachmentPart(partHeaders, partBodyRaw, collector)) {
      continue;
    } else if (partContentType.startsWith('text/plain') && textBody === undefined) {
      textBody = decodeTransferBody(partBodyRaw, partEncoding).trim();
    } else if (partContentType.startsWith('text/html') && htmlBody === undefined) {
      htmlBody = decodeTransferBody(partBodyRaw, partEncoding).trim();
    }
  }

  return { textBody, htmlBody };
}

/**
 * RFC 5322 raw email parser supporting header unfolding, RFC 2047 encoded words,
 * structured address lists, Message-ID / In-Reply-To / References extraction,
 * transfer-encoding decoding, and multipart MIME text/HTML extraction.
 */
export function parseRawEmail(rawEmail: string): ParsedRawEmail {
  if (typeof rawEmail !== 'string' || !rawEmail.trim()) {
    throw new MoxAdapterError('INVALID_RAW_EMAIL', 'Raw RFC 5322 email input must be a non-empty string', 400);
  }

  const separatorMatch = /\r?\n\r?\n/.exec(rawEmail);
  const headerBlock = separatorMatch ? rawEmail.slice(0, separatorMatch.index) : rawEmail;
  const rawBody = separatorMatch ? rawEmail.slice(separatorMatch.index + separatorMatch[0].length) : '';

  const headers = parseRawHeaderBlock(headerBlock);
  const firstHeader = (name: string): string | undefined => headers[name]?.[0];
  const joinedHeader = (name: string): string | undefined => {
    const vals = headers[name];
    return vals && vals.length > 0 ? vals.join(', ') : undefined;
  };

  const fromRaw = firstHeader('from') ?? '';
  const from = parseEmailAddress(fromRaw);
  const to = parseEmailAddressList(joinedHeader('to'));
  const cc = parseEmailAddressList(joinedHeader('cc'));
  const bcc = parseEmailAddressList(joinedHeader('bcc'));
  const replyTo = parseEmailAddressList(joinedHeader('reply-to'));

  const subjectRaw = firstHeader('subject') ?? '';
  const subject = decodeRfc2047(subjectRaw).trim();

  const messageIds = extractMessageIds(firstHeader('message-id'));
  const messageId = messageIds[0] ?? `<generated-${randomUUID()}@quantmail.in>`;

  const inReplyToIds = extractMessageIds(firstHeader('in-reply-to'));
  const inReplyTo = inReplyToIds[0] ?? null;

  const referencesHeader = headers['references']?.join(' ');
  const references = extractMessageIds(referencesHeader);

  const dateRaw = firstHeader('date') ?? '';
  const parsedDate = dateRaw ? new Date(dateRaw) : null;
  const date =
    parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : new Date().toISOString();

  const contentType = firstHeader('content-type') ?? 'text/plain; charset=utf-8';
  const transferEncoding = firstHeader('content-transfer-encoding');

  let textBody = '';
  let htmlBody: string | undefined;
  const collector: AttachmentCollector = { attachments: [], totalBytes: 0, truncated: false };

  if (/^multipart\//i.test(contentType)) {
    const extracted = extractMultipartBodies(rawBody, contentType, collector);
    textBody = extracted.textBody ?? (extracted.htmlBody ? stripHtmlTags(extracted.htmlBody) : rawBody.trim());
    htmlBody = extracted.htmlBody;
  } else if (/^text\/html/i.test(contentType)) {
    htmlBody = decodeTransferBody(rawBody, transferEncoding).trim();
    textBody = stripHtmlTags(htmlBody);
  } else if (/^text\//i.test(contentType) || !/^[a-z]+\//i.test(contentType)) {
    textBody = decodeTransferBody(rawBody, transferEncoding).trim();
  } else {
    // Single-part non-text message (e.g. a bare application/pdf): the body is the attachment.
    collectAttachmentPart(headers, rawBody, collector);
  }

  return {
    from,
    fromRaw,
    to,
    cc,
    bcc,
    replyTo,
    subject,
    messageId,
    inReplyTo,
    references,
    date,
    dateRaw,
    body: textBody,
    textBody,
    htmlBody,
    contentType,
    listUnsubscribe: firstHeader('list-unsubscribe'),
    listId: firstHeader('list-id'),
    precedence: firstHeader('precedence'),
    autoSubmitted: firstHeader('auto-submitted'),
    headers,
    attachments: collector.attachments,
    ...(collector.truncated ? { attachmentsTruncated: true } : {}),
  };
}

export type DnsCheckStatus = 'pass' | 'warn' | 'fail';

export interface DnsRecordCheckResult {
  status: DnsCheckStatus;
  score: number;
  maxScore: number;
  summary: string;
  issues: string[];
  recommendations: string[];
  recordsChecked: string[];
}

export interface DomainDnsRecordsInput {
  mx?: Array<string | { priority: number; exchange: string }>;
  spf?: string | string[];
  dkim?: string | { selector?: string; record: string } | Array<{ selector?: string; record: string }>;
  dmarc?: string | string[];
  mtaSts?: string | string[];
  mtaStsPolicy?: string;
  tlsRpt?: string;
}

export interface DomainDnsReadinessReport {
  domain: string;
  ready: boolean;
  score: number;
  grade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'F';
  checks: {
    mx: DnsRecordCheckResult;
    spf: DnsRecordCheckResult;
    dkim: DnsRecordCheckResult;
    dmarc: DnsRecordCheckResult;
    mtaSts: DnsRecordCheckResult;
  };
  tlsRpt?: {
    present: boolean;
    valid: boolean;
    record?: string;
  };
  evaluatedAt: string;
}

const FQDN_RE = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}\.?$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function toArray(value: string | string[] | undefined): string[] {
  if (!value) return [];
  return Array.isArray(value) ? value.map((v) => v.trim()).filter(Boolean) : [value.trim()].filter(Boolean);
}

function evaluateMxRecords(mxInput: DomainDnsRecordsInput['mx']): DnsRecordCheckResult {
  const issues: string[] = [];
  const recommendations: string[] = [];
  const recordsChecked: string[] = [];

  if (!mxInput || mxInput.length === 0) {
    return {
      status: 'fail',
      score: 0,
      maxScore: 20,
      summary: 'No MX records configured',
      issues: ['Missing MX record: inbound SMTP servers cannot route mail to this domain.'],
      recommendations: ['Add an MX record pointing to your QuantMail mail host (e.g. `10 mail.<domain>`).'],
      recordsChecked,
    };
  }

  let validCount = 0;
  for (const item of mxInput) {
    let priority: number;
    let exchange: string;

    if (typeof item === 'string') {
      const trimmed = item.trim();
      recordsChecked.push(trimmed);
      const parts = trimmed.split(/\s+/);
      if (parts.length !== 2) {
        issues.push(`Malformed MX record '${trimmed}' (expected '<priority> <hostname>').`);
        continue;
      }
      priority = Number(parts[0]);
      exchange = (parts[1] ?? '').trim();
    } else {
      priority = item.priority;
      exchange = item.exchange.trim();
      recordsChecked.push(`${priority} ${exchange}`);
    }

    if (!Number.isInteger(priority) || priority < 0 || priority > 65535) {
      issues.push(`Invalid MX priority '${priority}' (must be an integer between 0 and 65535).`);
      continue;
    }

    if (exchange === '.') {
      issues.push('Null MX (`.`) explicitly signals domain does not accept email.');
      continue;
    }

    if (IPV4_RE.test(exchange) || exchange.includes(':')) {
      issues.push(`MX target '${exchange}' must be a hostname FQDN, not an IP address (RFC 5321).`);
      continue;
    }

    if (!FQDN_RE.test(exchange)) {
      issues.push(`MX target '${exchange}' is not a valid FQDN.`);
      continue;
    }

    validCount += 1;
  }

  if (validCount === 0 || issues.length > 0) {
    return {
      status: 'fail',
      score: 0,
      maxScore: 20,
      summary: `MX validation failed (${issues.length} issue${issues.length === 1 ? '' : 's'})`,
      issues,
      recommendations: ['Fix MX entries so every record has integer priority 0-65535 and a valid FQDN target.'],
      recordsChecked,
    };
  }

  if (validCount === 1) {
    recommendations.push('Consider adding a secondary MX or high-availability failover if SLA requires multi-region ingress.');
  }

  return {
    status: 'pass',
    score: 20,
    maxScore: 20,
    summary: `${validCount} valid MX record${validCount === 1 ? '' : 's'} configured`,
    issues,
    recommendations,
    recordsChecked,
  };
}

function evaluateSpfRecords(spfInput: DomainDnsRecordsInput['spf']): DnsRecordCheckResult {
  const allTxt = toArray(spfInput);
  const spfRecords = allTxt.filter((r) => /^v=spf1(?:\s|$)/i.test(r));
  const issues: string[] = [];
  const recommendations: string[] = [];

  if (spfRecords.length === 0) {
    return {
      status: 'fail',
      score: 0,
      maxScore: 20,
      summary: 'Missing SPF record',
      issues: ['No TXT record starting with `v=spf1` was found.'],
      recommendations: ['Publish `v=spf1 mx -all` (or explicit Mox IPv4/IPv6 ranges with `-all`).'],
      recordsChecked: allTxt,
    };
  }

  if (spfRecords.length > 1) {
    return {
      status: 'fail',
      score: 0,
      maxScore: 20,
      summary: 'Multiple SPF records detected (RFC 7208 PermError)',
      issues: [`Found ${spfRecords.length} SPF records; RFC 7208 strictly permits at most one v=spf1 record.`],
      recommendations: ['Merge all authorized senders into a single `v=spf1 ... -all` TXT record.'],
      recordsChecked: spfRecords,
    };
  }

  const record = spfRecords[0] ?? '';
  const tokens = record.split(/\s+/).slice(1);
  let dnsLookupCount = 0;
  let allQualifier: string | null = null;

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (/^[+\-~?]?all$/.test(lower)) {
      allQualifier = lower.length === 3 ? '+' : (lower[0] ?? '+');
      continue;
    }
    if (
      /^[+\-~?]?(?:include:|a(?:[:/]|$)|mx(?:[:/]|$)|ptr(?:[:/]|$)|exists:)/.test(lower) ||
      lower.startsWith('redirect=')
    ) {
      dnsLookupCount += 1;
    }
  }

  if (dnsLookupCount > 10) {
    issues.push(`SPF triggers ${dnsLookupCount} DNS-lookup mechanisms (exceeds RFC 7208 hard limit of 10).`);
  }

  if (allQualifier === '+' || allQualifier === '?') {
    issues.push(`SPF uses insecure '${allQualifier}all' mechanism, allowing unauthorized senders.`);
  } else if (allQualifier === null && !tokens.some((t) => t.toLowerCase().startsWith('redirect='))) {
    issues.push('SPF record lacks an explicit `-all` or `~all` termination mechanism.');
  }

  if (issues.length > 0) {
    return {
      status: 'fail',
      score: 0,
      maxScore: 20,
      summary: `SPF validation failed (${issues.length} issue${issues.length === 1 ? '' : 's'})`,
      issues,
      recommendations: ['Enforce `-all` (hard fail) and keep DNS-lookup mechanisms <= 10.'],
      recordsChecked: spfRecords,
    };
  }

  if (allQualifier === '~') {
    recommendations.push('Tighten SPF softfail (`~all`) to hardfail (`-all`) once all outbound senders are verified.');
    return {
      status: 'warn',
      score: 17,
      maxScore: 20,
      summary: `SPF valid with softfail (~all), ${dnsLookupCount}/10 DNS lookups`,
      issues,
      recommendations,
      recordsChecked: spfRecords,
    };
  }

  return {
    status: 'pass',
    score: 20,
    maxScore: 20,
    summary: `Strict SPF (-all) configured with ${dnsLookupCount}/10 DNS lookups`,
    issues,
    recommendations,
    recordsChecked: spfRecords,
  };
}

function parseSemicolonTags(record: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const segment of record.split(';')) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim().toLowerCase();
    const val = trimmed.slice(eqIndex + 1).trim();
    tags.set(key, val);
  }
  return tags;
}

function evaluateDkimRecords(dkimInput: DomainDnsRecordsInput['dkim']): DnsRecordCheckResult {
  const entries: Array<{ selector: string; record: string }> = [];
  if (typeof dkimInput === 'string' && dkimInput.trim()) {
    entries.push({ selector: 'default', record: dkimInput.trim() });
  } else if (Array.isArray(dkimInput)) {
    for (const item of dkimInput) {
      if (item.record.trim()) {
        entries.push({ selector: item.selector?.trim() || 'default', record: item.record.trim() });
      }
    }
  } else if (dkimInput && typeof dkimInput === 'object' && dkimInput.record.trim()) {
    entries.push({ selector: dkimInput.selector?.trim() || 'default', record: dkimInput.record.trim() });
  }

  const recordsChecked = entries.map((e) => `${e.selector}._domainkey: ${e.record}`);
  const issues: string[] = [];
  const recommendations: string[] = [];

  if (entries.length === 0) {
    return {
      status: 'fail',
      score: 0,
      maxScore: 20,
      summary: 'No DKIM TXT record configured',
      issues: ['Missing DKIM public key record under `<selector>._domainkey.<domain>`.'],
      recommendations: ['Generate an Ed25519 or 2048-bit RSA DKIM key in Mox and publish `v=DKIM1; k=ed25519; p=...`.'],
      recordsChecked,
    };
  }

  let hasWarn = false;
  for (const entry of entries) {
    const tags = parseSemicolonTags(entry.record);
    const version = tags.get('v');
    if (version && version.toUpperCase() !== 'DKIM1') {
      issues.push(`DKIM selector '${entry.selector}' has invalid version 'v=${version}' (expected DKIM1).`);
    }
    if (!tags.has('p')) {
      issues.push(`DKIM selector '${entry.selector}' is missing required public key tag 'p='. `);
      continue;
    }
    const pubKey = (tags.get('p') ?? '').replace(/\s+/g, '');
    if (pubKey.length === 0) {
      issues.push(`DKIM selector '${entry.selector}' has an empty 'p=' tag (key explicitly revoked).`);
      continue;
    }
    if (!/^[A-Za-z0-9+/]+=*$/.test(pubKey)) {
      issues.push(`DKIM selector '${entry.selector}' public key 'p=' is not valid Base64.`);
      continue;
    }
    const keyType = (tags.get('k') ?? 'rsa').toLowerCase();
    if (keyType !== 'rsa' && keyType !== 'ed25519') {
      issues.push(`DKIM selector '${entry.selector}' uses unsupported key type 'k=${keyType}'.`);
    } else if (keyType === 'rsa' && pubKey.length < 180) {
      hasWarn = true;
      recommendations.push(`DKIM selector '${entry.selector}' RSA key appears shorter than 1024 bits; upgrade to 2048-bit RSA or Ed25519.`);
    }
  }

  if (issues.length > 0) {
    return {
      status: 'fail',
      score: 0,
      maxScore: 20,
      summary: `DKIM validation failed (${issues.length} issue${issues.length === 1 ? '' : 's'})`,
      issues,
      recommendations: ['Publish an active `v=DKIM1; k=rsa|ed25519; p=<base64>` record.'],
      recordsChecked,
    };
  }

  if (hasWarn) {
    return {
      status: 'warn',
      score: 16,
      maxScore: 20,
      summary: `DKIM configured (${entries.length} selector) with key strength advisory`,
      issues,
      recommendations,
      recordsChecked,
    };
  }

  return {
    status: 'pass',
    score: 20,
    maxScore: 20,
    summary: `DKIM active across ${entries.length} selector${entries.length === 1 ? '' : 's'}`,
    issues,
    recommendations,
    recordsChecked,
  };
}

function evaluateDmarcRecords(dmarcInput: DomainDnsRecordsInput['dmarc']): DnsRecordCheckResult {
  const allTxt = toArray(dmarcInput);
  const dmarcRecords = allTxt.filter((r) => /^v=DMARC1(?:\s*;|$)/i.test(r));
  const issues: string[] = [];
  const recommendations: string[] = [];

  if (dmarcRecords.length === 0) {
    return {
      status: 'fail',
      score: 0,
      maxScore: 20,
      summary: 'Missing DMARC record',
      issues: ['No `_dmarc.<domain>` TXT record starting with `v=DMARC1` found.'],
      recommendations: ['Publish `v=DMARC1; p=reject; rua=mailto:dmarc@<domain>; adkim=s; aspf=s`.'],
      recordsChecked: allTxt,
    };
  }

  if (dmarcRecords.length > 1) {
    return {
      status: 'fail',
      score: 0,
      maxScore: 20,
      summary: 'Multiple DMARC records detected',
      issues: ['Multiple `v=DMARC1` records violate RFC 7489 and cause receivers to ignore DMARC.'],
      recommendations: ['Keep exactly one `_dmarc` TXT record.'],
      recordsChecked: dmarcRecords,
    };
  }

  const tags = parseSemicolonTags(dmarcRecords[0] ?? '');
  const policy = (tags.get('p') ?? '').toLowerCase();
  if (policy !== 'none' && policy !== 'quarantine' && policy !== 'reject') {
    issues.push(`Invalid or missing DMARC policy 'p=${policy || '(missing)'}' (must be reject, quarantine, or none).`);
    return {
      status: 'fail',
      score: 0,
      maxScore: 20,
      summary: 'Invalid DMARC policy tag',
      issues,
      recommendations: ['Set `p=quarantine` or `p=reject` on `_dmarc.<domain>`.'],
      recordsChecked: dmarcRecords,
    };
  }

  const rua = tags.get('rua');
  if (!rua || !rua.toLowerCase().includes('mailto:')) {
    recommendations.push('Add `rua=mailto:dmarc@<domain>` to receive DMARC aggregate authentication reports.');
  }

  if (policy === 'none') {
    recommendations.push('DMARC is in monitoring-only mode (`p=none`); upgrade to `p=quarantine` or `p=reject` to block spoofing.');
    return {
      status: 'warn',
      score: 12,
      maxScore: 20,
      summary: 'DMARC present in monitoring mode (p=none)',
      issues,
      recommendations,
      recordsChecked: dmarcRecords,
    };
  }

  return {
    status: 'pass',
    score: policy === 'reject' ? 20 : 18,
    maxScore: 20,
    summary: `DMARC enforced with p=${policy}${rua ? ' + aggregate reporting (rua)' : ''}`,
    issues,
    recommendations,
    recordsChecked: dmarcRecords,
  };
}

function evaluateMtaStsRecords(
  mtaStsInput: DomainDnsRecordsInput['mtaSts'],
  mtaStsPolicy?: string,
): DnsRecordCheckResult {
  const records = toArray(mtaStsInput);
  const stsRecords = records.filter((r) => /^v=STSv1(?:\s*;|$)/i.test(r));
  const issues: string[] = [];
  const recommendations: string[] = [];

  if (stsRecords.length === 0) {
    return {
      status: 'fail',
      score: 0,
      maxScore: 20,
      summary: 'Missing MTA-STS DNS record',
      issues: ['No `_mta-sts.<domain>` TXT record starting with `v=STSv1` found.'],
      recommendations: [
        'Publish `_mta-sts.<domain>` TXT `v=STSv1; id=<YYYYMMDDHHMMSS>` and serve `https://mta-sts.<domain>/.well-known/mta-sts.txt`.',
      ],
      recordsChecked: records,
    };
  }

  if (stsRecords.length > 1) {
    return {
      status: 'fail',
      score: 0,
      maxScore: 20,
      summary: 'Multiple MTA-STS TXT records detected',
      issues: ['RFC 8461 permits only a single `_mta-sts` TXT record.'],
      recommendations: ['Remove duplicate `_mta-sts` TXT entries.'],
      recordsChecked: stsRecords,
    };
  }

  const tags = parseSemicolonTags(stsRecords[0] ?? '');
  const id = tags.get('id');
  if (!id || !/^[A-Za-z0-9]{1,32}$/.test(id)) {
    issues.push(`Invalid or missing MTA-STS 'id=' tag ('${id ?? ''}'); must be 1-32 alphanumeric characters.`);
  }

  let policyWarn = false;
  if (mtaStsPolicy !== undefined) {
    const lines = mtaStsPolicy
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const policyMap = new Map<string, string[]>();
    for (const line of lines) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      const val = line.slice(idx + 1).trim();
      const existing = policyMap.get(key) ?? [];
      existing.push(val);
      policyMap.set(key, existing);
    }

    if (policyMap.get('version')?.[0] !== 'STSv1') {
      issues.push('MTA-STS policy file must declare `version: STSv1`.');
    }
    const mode = policyMap.get('mode')?.[0]?.toLowerCase();
    if (mode !== 'enforce' && mode !== 'testing') {
      issues.push(`MTA-STS policy mode '${mode ?? '(missing)'}' does not protect TLS transport (use 'enforce' or 'testing').`);
    } else if (mode === 'testing') {
      policyWarn = true;
      recommendations.push('Promote MTA-STS policy from `mode: testing` to `mode: enforce` to stop SMTP downgrade attacks.');
    }
    if (!policyMap.get('mx') || (policyMap.get('mx')?.length ?? 0) === 0) {
      issues.push('MTA-STS policy file must declare at least one `mx:` pattern.');
    }
    const maxAge = Number(policyMap.get('max_age')?.[0]);
    if (!Number.isInteger(maxAge) || maxAge < 86400) {
      issues.push('MTA-STS policy `max_age` must be an integer >= 86400 seconds (1 day).');
    }
  }

  if (issues.length > 0) {
    return {
      status: 'fail',
      score: 0,
      maxScore: 20,
      summary: `MTA-STS validation failed (${issues.length} issue${issues.length === 1 ? '' : 's'})`,
      issues,
      recommendations: ['Ensure valid `_mta-sts` TXT `v=STSv1; id=<alnum>` and compliant HTTPS policy document.'],
      recordsChecked: stsRecords,
    };
  }

  if (policyWarn) {
    return {
      status: 'warn',
      score: 16,
      maxScore: 20,
      summary: `MTA-STS TXT valid (id=${id}) with policy in testing mode`,
      issues,
      recommendations,
      recordsChecked: stsRecords,
    };
  }

  return {
    status: 'pass',
    score: 20,
    maxScore: 20,
    summary: `MTA-STS valid (id=${id})${mtaStsPolicy ? ' + enforce policy verified' : ''}`,
    issues,
    recommendations,
    recordsChecked: stsRecords,
  };
}

/**
 * Evaluates full sovereign email DNS deliverability readiness across MX, SPF, DKIM, DMARC, and MTA-STS.
 */
export function evaluateDomainDnsRecords(
  domain: string,
  records: DomainDnsRecordsInput,
): DomainDnsReadinessReport {
  const normalizedDomain = domain.trim().toLowerCase().replace(/\.$/, '');
  if (!normalizedDomain || !FQDN_RE.test(normalizedDomain)) {
    throw new MoxAdapterError('INVALID_DOMAIN', `Invalid domain name '${domain}'`, 400);
  }

  const mx = evaluateMxRecords(records.mx);
  const spf = evaluateSpfRecords(records.spf);
  const dkim = evaluateDkimRecords(records.dkim);
  const dmarc = evaluateDmarcRecords(records.dmarc);
  const mtaSts = evaluateMtaStsRecords(records.mtaSts, records.mtaStsPolicy);

  const checks = { mx, spf, dkim, dmarc, mtaSts };
  const ready = Object.values(checks).every((c) => c.status !== 'fail');
  const score = mx.score + spf.score + dkim.score + dmarc.score + mtaSts.score;

  let grade: DomainDnsReadinessReport['grade'] = 'F';
  if (score >= 95 && ready) grade = 'A+';
  else if (score >= 85 && ready) grade = 'A';
  else if (score >= 75) grade = 'B';
  else if (score >= 60) grade = 'C';
  else if (score >= 40) grade = 'D';

  const tlsRpt =
    records.tlsRpt !== undefined
      ? {
          present: Boolean(records.tlsRpt.trim()),
          valid: /^v=TLSRPTv1;\s*rua=/i.test(records.tlsRpt.trim()),
          record: records.tlsRpt.trim() || undefined,
        }
      : undefined;

  return {
    domain: normalizedDomain,
    ready,
    score,
    grade,
    checks,
    tlsRpt,
    evaluatedAt: new Date().toISOString(),
  };
}

export interface MoxResolvedDnsRecords {
  mx: Array<{ priority: number; exchange: string }>;
  spf: string[];
  dkim: string[];
  dmarc: string[];
  mtaSts: string[];
}

export interface MoxLiveDomainDnsReport extends DomainDnsReadinessReport {
  selector: string;
  resolvedRecords: MoxResolvedDnsRecords;
  /** Per-query DNS failures (ENOTFOUND/ENODATA are expected for missing records). */
  lookupErrors: string[];
}

async function queryMx(domain: string, errors: string[]): Promise<Array<{ priority: number; exchange: string }>> {
  try {
    const records = await resolveMx(domain);
    return records.map((record) => ({ priority: record.priority, exchange: record.exchange }));
  } catch (err) {
    errors.push(`MX ${domain}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

async function queryTxt(name: string, errors: string[]): Promise<string[]> {
  try {
    const rows = await resolveTxt(name);
    // A TXT record is returned as an array of character-string chunks.
    return rows.map((chunks) => chunks.join(''));
  } catch (err) {
    errors.push(`TXT ${name}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/**
 * Resolves a domain's live DNS records with Node's built-in `node:dns/promises`
 * resolver and feeds them directly into `evaluateDomainDnsRecords`.
 *
 * Queries: apex MX, apex TXT (SPF + TLS-RPT), `_dmarc.<domain>` TXT,
 * `_mta-sts.<domain>` TXT, and `<selector>._domainkey.<domain>` TXT. Missing
 * records are treated as absent (a failing check) rather than as an error.
 */
export async function resolveDomainDnsLive(
  domain: string,
  selector = 'mox',
): Promise<MoxLiveDomainDnsReport> {
  const normalizedDomain = domain.trim().toLowerCase().replace(/\.$/, '');
  if (!normalizedDomain || !FQDN_RE.test(normalizedDomain)) {
    throw new MoxAdapterError('INVALID_DOMAIN', `Invalid domain name '${domain}'`, 400);
  }
  const normalizedSelector = selector.trim();
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62})$/.test(normalizedSelector)) {
    throw new MoxAdapterError('INVALID_DKIM_SELECTOR', `Invalid DKIM selector '${selector}'`, 400);
  }

  const lookupErrors: string[] = [];
  const [mx, apexTxt, dmarcTxt, mtaStsTxt, dkimTxt] = await Promise.all([
    queryMx(normalizedDomain, lookupErrors),
    queryTxt(normalizedDomain, lookupErrors),
    queryTxt(`_dmarc.${normalizedDomain}`, lookupErrors),
    queryTxt(`_mta-sts.${normalizedDomain}`, lookupErrors),
    queryTxt(`${normalizedSelector}._domainkey.${normalizedDomain}`, lookupErrors),
  ]);

  const spf = apexTxt.filter((record) => /^v=spf1(?:\s|$)/i.test(record));
  const dmarc = dmarcTxt.filter((record) => /^v=DMARC1(?:\s*;|$)/i.test(record));
  const mtaSts = mtaStsTxt.filter((record) => /^v=STSv1(?:\s*;|$)/i.test(record));
  const dkimRecord = dkimTxt.find((record) => /^v=DKIM1(?:\s*;|$)/i.test(record)) ?? dkimTxt[0];

  const records: DomainDnsRecordsInput = {
    mx,
    spf,
    dmarc,
    mtaSts,
  };
  if (dkimRecord) {
    records.dkim = { selector: normalizedSelector, record: dkimRecord };
  }

  const report = evaluateDomainDnsRecords(normalizedDomain, records);
  return {
    ...report,
    selector: normalizedSelector,
    resolvedRecords: {
      mx,
      spf,
      dkim: dkimRecord ? [dkimRecord] : [],
      dmarc,
      mtaSts,
    },
    lookupErrors,
  };
}
