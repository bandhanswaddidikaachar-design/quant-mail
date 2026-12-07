/**
 * Authenticated SMTP submission (port 587) for one internal service credential.
 *
 * The SmtpInboundServer does the protocol work (STARTTLS required, AUTH only after TLS,
 * AUTH before MAIL FROM). This module adds the policy around it:
 *   - one credential, checked against a scrypt hash (the password is never stored),
 *   - per-IP lockout after repeated failed AUTH,
 *   - envelope sender and header From pinned to one address (553 otherwise),
 *   - per-credential recipient rate limits (hour and day),
 *   - logs that carry only the message id, recipient domains and the result.
 */

import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

import { MoxAdapterError } from './mox-adapter.js';
import {
  SmtpInboundServer,
  SmtpReplyError,
  type InboundEnvelope,
  type SmtpTlsMaterial,
} from './sovereign-mail-engine.js';

export interface SubmissionLimits {
  /** Recipients per credential in any rolling hour. */
  perHour: number;
  /** Recipients per credential in any rolling 24 hours. */
  perDay: number;
  /** Most recipients in one message. */
  maxRecipients: number;
  /** Failed AUTH attempts from one IP inside `failureWindowMs` before it is locked out. */
  maxFailures: number;
  failureWindowMs: number;
  lockoutMs: number;
}

export const DEFAULT_SUBMISSION_LIMITS: SubmissionLimits = {
  perHour: 100,
  perDay: 500,
  maxRecipients: 50,
  maxFailures: 5,
  failureWindowMs: 15 * 60_000,
  lockoutMs: 15 * 60_000,
};

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** AUTH answers longer than this are refused before hashing. */
const MAX_PASSWORD_LENGTH = 1024;

function scryptAsync(password: string, salt: string, keyLength: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

/** Hash in the same `scrypt:<salt>:<hex64>` format the account store uses. */
export async function hashSubmissionPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const hash = (await scryptAsync(password, salt, 64)).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

/** True for a well-formed `scrypt:<salt>:<128 hex>` hash. Other formats are refused. */
export function isScryptHash(value: string | undefined): value is string {
  return typeof value === 'string' && /^scrypt:[0-9a-f]{16,}:[0-9a-f]{128}$/.test(value.trim());
}

async function verifyScrypt(password: string, stored: string): Promise<boolean> {
  const [, salt = '', expected = ''] = stored.trim().split(':');
  const actual = (await scryptAsync(password, salt, 64)).toString('hex');
  return actual.length === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export interface SubmissionGuardOptions {
  username: string;
  passwordHash: string;
  /** The only envelope / header From this credential may use. */
  allowedFrom: string;
  limits?: Partial<SubmissionLimits>;
  now?: () => number;
  log?: (line: string) => void;
}

/** Credential check, lockout, sender pin and rate limit for one submission credential. */
export class SubmissionGuard {
  readonly username: string;
  readonly allowedFrom: string;
  readonly limits: SubmissionLimits;
  private readonly passwordHash: string;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly failures = new Map<string, { times: number[]; lockedUntil: number; inFlight: number }>();
  /** Recipient counts by time, newest last; pruned to the last 24 hours. */
  private sent: Array<{ at: number; count: number }> = [];

  constructor(options: SubmissionGuardOptions) {
    if (!isScryptHash(options.passwordHash)) throw new Error('submission password hash must be scrypt:<salt>:<hex64>');
    this.username = options.username.trim().toLowerCase();
    this.allowedFrom = options.allowedFrom.trim().toLowerCase();
    this.passwordHash = options.passwordHash.trim();
    this.limits = { ...DEFAULT_SUBMISSION_LIMITS, ...options.limits };
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => undefined);
  }

  /**
   * Checks a credential. A locked-out IP gets 454 without the password being checked;
   * a wrong credential counts toward the lockout and gets false (535).
   */
  async verify(user: string, pass: string, remoteAddress = 'unknown'): Promise<boolean> {
    const now = this.now();
    this.pruneFailures(now);
    const record = this.failures.get(remoteAddress) ?? { times: [], lockedUntil: 0, inFlight: 0 };
    record.times = record.times.filter((at) => now - at < this.limits.failureWindowMs);
    // Checks still running count as failures until they finish, so parallel connections
    // cannot get more than maxFailures guesses past the lockout.
    if (record.lockedUntil > now || record.times.length + record.inFlight >= this.limits.maxFailures) {
      this.log(`[quant-mail-submission] auth refused ip=${remoteAddress} result=locked`);
      throw new SmtpReplyError('454 4.7.0 Too many failed authentication attempts, try again later');
    }
    record.inFlight += 1;
    this.failures.set(remoteAddress, record);
    let passwordOk: boolean;
    try {
      // Always run scrypt so a wrong username costs the same time as a wrong password.
      passwordOk = pass.length <= MAX_PASSWORD_LENGTH && (await verifyScrypt(pass, this.passwordHash));
    } finally {
      record.inFlight -= 1;
    }
    const userOk = sameText(user.trim().toLowerCase(), this.username);
    if (passwordOk && userOk) {
      record.times = [];
      record.lockedUntil = 0;
      if (record.inFlight === 0) this.failures.delete(remoteAddress);
      this.log(`[quant-mail-submission] auth ok ip=${remoteAddress}`);
      return true;
    }
    const failedAt = this.now();
    record.times = record.times.filter((at) => failedAt - at < this.limits.failureWindowMs);
    record.times.push(failedAt);
    if (record.times.length >= this.limits.maxFailures) {
      record.lockedUntil = failedAt + this.limits.lockoutMs;
      record.times = [];
      this.log(`[quant-mail-submission] auth failed ip=${remoteAddress} result=lockout`);
    } else {
      this.log(`[quant-mail-submission] auth failed ip=${remoteAddress} result=bad-credentials`);
    }
    this.failures.set(remoteAddress, record);
    return false;
  }

  /** Envelope sender pin: only the authenticated credential, only the pinned address. */
  checkSender(address: string, user: string | undefined): boolean {
    return user?.trim().toLowerCase() === this.username && address.trim().toLowerCase() === this.allowedFrom;
  }

  /**
   * Reserves `count` recipients against the hour and day limits. Throws 451 4.7.1 when over
   * either. The returned function gives the reservation back (for a failed send).
   */
  reserve(count: number): () => void {
    const now = this.now();
    this.sent = this.sent.filter((entry) => now - entry.at < DAY_MS);
    const day = this.sent.reduce((sum, entry) => sum + entry.count, 0);
    const hour = this.sent.filter((entry) => now - entry.at < HOUR_MS).reduce((sum, entry) => sum + entry.count, 0);
    if (hour + count > this.limits.perHour || day + count > this.limits.perDay) {
      this.log(`[quant-mail-submission] rate limited hour=${hour} day=${day} requested=${count}`);
      throw new SmtpReplyError('451 4.7.1 Sending rate limit exceeded, try again later');
    }
    const entry = { at: now, count };
    this.sent.push(entry);
    return () => {
      this.sent = this.sent.filter((candidate) => candidate !== entry);
    };
  }

  private pruneFailures(now: number): void {
    for (const [ip, record] of this.failures) {
      const recent = record.times.some((at) => now - at < this.limits.failureWindowMs);
      if (!recent && record.lockedUntil <= now && record.inFlight === 0) this.failures.delete(ip);
    }
  }
}

/** Unfolded header fields of a raw message (stops at the first empty line). */
function headerFields(raw: string): Array<{ name: string; value: string }> {
  const normalized = raw.replace(/\r?\n/g, '\r\n');
  const end = normalized.indexOf('\r\n\r\n');
  const block = end === -1 ? normalized : normalized.slice(0, end);
  const fields: Array<{ name: string; value: string }> = [];
  for (const line of block.split('\r\n')) {
    const last = fields[fields.length - 1];
    if (/^[ \t]/.test(line) && last) {
      last.value += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    fields.push({ name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1).trim() });
  }
  return fields;
}

/**
 * The single mailbox in a From/Sender value, or null when the value is not exactly one
 * plain mailbox ("addr" or "Name <addr>" with no '@', '<', '>' or ',' in the name).
 */
function singleMailbox(value: string): string | null {
  const angle = /^(?:"[^"<>@\r\n]*"|[^"<>@,\r\n]*)\s*<([^<>\s@]+@[^<>\s@]+)>$/.exec(value.trim());
  if (angle?.[1]) return angle[1].toLowerCase();
  const bare = /^([^<>\s@,"()]+@[^<>\s@,"()]+)$/.exec(value.trim());
  return bare?.[1] ? bare[1].toLowerCase() : null;
}

/** Null when the header From (and Sender, if present) is exactly `allowedFrom`; else the reason. */
export function headerFromProblem(raw: string, allowedFrom: string): string | null {
  const allowed = allowedFrom.trim().toLowerCase();
  const fields = headerFields(raw);
  const from = fields.filter((field) => field.name === 'from');
  if (from.length !== 1) return 'message must have exactly one From header';
  if (singleMailbox(from[0]!.value) !== allowed) return 'header From is not the allowed sender';
  for (const name of ['sender', 'resent-from', 'resent-sender']) {
    for (const field of fields.filter((entry) => entry.name === name)) {
      if (singleMailbox(field.value) !== allowed) return `${field.name} header is not the allowed sender`;
    }
  }
  return null;
}

function recipientDomains(recipients: string[]): string {
  const domains = new Set(
    recipients.map((recipient) => recipient.slice(recipient.lastIndexOf('@') + 1).toLowerCase()).filter(Boolean),
  );
  return [...domains].sort().join(',') || '-';
}

/** Maps a send failure to an SMTP reply without exposing relay detail to the client. */
function replyForSendError(error: unknown): SmtpReplyError {
  if (error instanceof SmtpReplyError) return error;
  if (error instanceof MoxAdapterError) {
    if (error.code === 'MESSAGE_TOO_LARGE') return new SmtpReplyError('552 5.3.4 Message too large for outbound delivery');
    if (error.code === 'INVALID_RECIPIENTS' || error.code === 'RECIPIENT_SUPPRESSED') {
      return new SmtpReplyError('550 5.1.1 No deliverable recipients');
    }
    if (error.code === 'SMTP_RECIPIENTS_REJECTED') return new SmtpReplyError('550 5.1.1 Recipients rejected by the remote server');
  }
  return new SmtpReplyError('451 4.3.0 Temporary delivery failure, try again later');
}

export interface SubmissionHandlerOptions {
  guard: SubmissionGuard;
  /** Hands the message to the outbound queue (OCI relay); resolves once it is accepted or queued. */
  send: (input: { raw: string; envelopeFrom: string; recipients: string[] }) => Promise<{ messageId: string }>;
  log?: (line: string) => void;
}

export interface SubmissionConfig {
  port: number;
  host: string;
  username: string;
  passwordHash: string;
  /** Pinned envelope and header From; the same as the username. */
  allowedFrom: string;
  perHour: number;
  perDay: number;
  /** Optional application-level source allow-list (the firewall is the primary control). */
  allowedIps: string[];
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value?.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Reads QUANTMAIL_SUBMISSION_* settings. Returns null when submission is disabled and
 * throws when it is enabled but misconfigured, so the caller fails closed.
 */
export function submissionConfigFromEnv(env: NodeJS.ProcessEnv): SubmissionConfig | null {
  if (env['QUANTMAIL_SUBMISSION_ENABLED']?.trim() !== 'true') return null;
  const username = (env['QUANTMAIL_SUBMISSION_USER'] ?? 'no-reply@quantmail.in').trim().toLowerCase();
  if (!/^[^\s@<>]+@[^\s@<>]+$/.test(username)) throw new Error('QUANTMAIL_SUBMISSION_USER must be an email address');
  const passwordHash = env['QUANTMAIL_SUBMISSION_PASS_HASH']?.trim();
  if (!isScryptHash(passwordHash)) throw new Error('QUANTMAIL_SUBMISSION_PASS_HASH must be scrypt:<salt>:<hex64>');
  return {
    port: positiveInt(env['QUANTMAIL_SUBMISSION_PORT'], 587),
    host: env['QUANTMAIL_SUBMISSION_HOST']?.trim() || '0.0.0.0',
    username,
    passwordHash,
    allowedFrom: username,
    perHour: positiveInt(env['QUANTMAIL_SUBMISSION_RATE_HOUR'], DEFAULT_SUBMISSION_LIMITS.perHour),
    perDay: positiveInt(env['QUANTMAIL_SUBMISSION_RATE_DAY'], DEFAULT_SUBMISSION_LIMITS.perDay),
    allowedIps: (env['QUANTMAIL_SUBMISSION_ALLOWED_IPS'] ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  };
}

/** Strips the IPv4-mapped IPv6 prefix so "::ffff:1.2.3.4" matches "1.2.3.4". */
export function normalizeIp(address: string | undefined): string {
  const value = (address ?? 'unknown').trim();
  return value.toLowerCase().startsWith('::ffff:') && value.includes('.') ? value.slice(7) : value;
}

export interface CreateSubmissionServerOptions {
  config: SubmissionConfig;
  tls: SmtpTlsMaterial | (() => SmtpTlsMaterial | undefined);
  heloName?: string;
  maxMessageBytes?: number;
  maxConnections?: number;
  send: SubmissionHandlerOptions['send'];
  log?: (line: string) => void;
  onError?: (error: Error, context: string) => void;
  now?: () => number;
  limits?: Partial<SubmissionLimits>;
}

/**
 * Builds the port 587 server: STARTTLS required, AUTH PLAIN/LOGIN only after TLS, MAIL FROM
 * only after AUTH and only as the pinned sender, no local delivery (localDomains is empty).
 */
export function createSubmissionServer(options: CreateSubmissionServerOptions): {
  server: SmtpInboundServer;
  guard: SubmissionGuard;
} {
  const { config } = options;
  const log = options.log ?? (() => undefined);
  const guard = new SubmissionGuard({
    username: config.username,
    passwordHash: config.passwordHash,
    allowedFrom: config.allowedFrom,
    limits: { perHour: config.perHour, perDay: config.perDay, ...options.limits },
    ...(options.now ? { now: options.now } : {}),
    log,
  });
  const allowed = new Set(config.allowedIps.map((ip) => normalizeIp(ip)));
  const server = new SmtpInboundServer({
    port: config.port,
    host: config.host,
    heloName: options.heloName ?? 'mail.quantmail.in',
    localDomains: [],
    maxMessageBytes: options.maxMessageBytes ?? 32 * 1024 * 1024,
    // One internal client; a small cap keeps a flood of idle sessions from piling up.
    maxConnections: options.maxConnections ?? 20,
    tls: options.tls,
    requireStartTls: true,
    ...(options.onError ? { onError: options.onError } : {}),
    submission: {
      verify: async (user, pass, remoteAddress) => {
        const ip = normalizeIp(remoteAddress);
        if (allowed.size > 0 && !allowed.has(ip)) {
          log(`[quant-mail-submission] auth refused ip=${ip} result=ip-not-allowed`);
          throw new SmtpReplyError('454 4.7.0 Submission is not available from this address');
        }
        return guard.verify(user, pass, ip);
      },
      requireAuth: true,
      checkSender: (address, user) => guard.checkSender(address, user),
      maxRecipients: guard.limits.maxRecipients,
      mechanisms: ['PLAIN', 'LOGIN'],
    },
    onMessage: createSubmissionHandler({ guard, send: options.send, log }),
  });
  return { server, guard };
}

/** `onMessage` for the submission SmtpInboundServer. Throws SmtpReplyError for every refusal. */
export function createSubmissionHandler(options: SubmissionHandlerOptions): (envelope: InboundEnvelope) => Promise<void> {
  const log = options.log ?? (() => undefined);
  const { guard } = options;
  return async (envelope) => {
    const domains = recipientDomains(envelope.recipients);
    if (!envelope.authenticatedUser || !envelope.tls) {
      log(`[quant-mail-submission] refused rcpt_domains=${domains} result=unauthenticated`);
      throw new SmtpReplyError('530 5.7.0 Authentication required');
    }
    if (!guard.checkSender(envelope.from, envelope.authenticatedUser)) {
      log(`[quant-mail-submission] refused rcpt_domains=${domains} result=envelope-from`);
      throw new SmtpReplyError('553 5.7.1 Sender address not allowed for this account');
    }
    // A bare CR survives our CRLF normalization and can be read as a line break further
    // down the chain, which would smuggle a second From header past the check below.
    if (/\r(?!\n)|\0/.test(envelope.raw)) {
      log(`[quant-mail-submission] refused rcpt_domains=${domains} result=bare-cr`);
      throw new SmtpReplyError('550 5.6.0 Message contains a bare CR or NUL');
    }
    const problem = headerFromProblem(envelope.raw, guard.allowedFrom);
    if (problem) {
      log(`[quant-mail-submission] refused rcpt_domains=${domains} result=header-from`);
      throw new SmtpReplyError(`553 5.7.1 ${problem}`);
    }
    if (envelope.recipients.length > guard.limits.maxRecipients) {
      log(`[quant-mail-submission] refused rcpt_domains=${domains} result=too-many-recipients`);
      throw new SmtpReplyError('452 4.5.3 Too many recipients');
    }
    const release = guard.reserve(envelope.recipients.length);
    try {
      const result = await options.send({
        raw: envelope.raw,
        envelopeFrom: guard.allowedFrom,
        recipients: envelope.recipients,
      });
      log(`[quant-mail-submission] id=${result.messageId} rcpt_domains=${domains} result=accepted`);
    } catch (error) {
      release();
      const code = error instanceof MoxAdapterError ? error.code : error instanceof SmtpReplyError ? 'reply' : 'error';
      log(`[quant-mail-submission] rcpt_domains=${domains} result=failed code=${code}`);
      throw replyForSendError(error);
    }
  };
}
