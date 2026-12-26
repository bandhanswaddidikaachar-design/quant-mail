import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  randomUUID,
  scrypt,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import {
  buildDeliveryStatusNotification,
  createSovereignMailEngine,
  SmtpInboundServer,
  SovereignMailEngine,
} from './sovereign-mail-engine.js';
import { createSubmissionServer, submissionConfigFromEnv } from './smtp-submission.js';
import { SqliteRetryStore } from './delivery-queue-store.js';
import { DirectMxController, parseDirectMxMode } from './direct-mx.js';
import {
  isQuantIdAssetPath,
  isQuantIdPath,
  resolveQuantIdConfig,
  type QuantIdAccount,
  type QuantIdHandler,
  type QuantIdOptions,
} from './quant-id/config.js';
import { listPortalActivity, readAvatar, unixSecondsToMs } from './quant-id/account-portal.js';
import { createAiMailAssistant, handleAiMailRequest, type QuantyChatWorkspaceContext } from './ai-mail-assistant.js';
import { createQuantyWorkspaceTools, type QuantyWorkspaceAdapter } from './quanty-workspace.js';
import { AccountOAuthError, AccountOAuthManager, isOAuthProviderId } from './account-oauth.js';
import { AccountSyncCoordinator } from './account-sync-coordinator.js';
import { handlePushRequest, notifyNewMail, PushTokenStore } from './push-notifications.js';
import {
  evaluateDomainDnsRecords,
  extractMessageIds,
  InMemoryMoxClient,
  MoxAdapterError,
  parseEmailAddress,
  parseMoxIncomingWebhook,
  parseMoxOutgoingWebhook,
  parseRawEmail,
  createMoxWebhookRequestVerifier,
  verifyMoxWebhookGatewayAuth,
  type DomainDnsRecordsInput,
  type MoxWebhookRequestVerification,
  type MoxClientPort,
} from './mox-adapter.js';
import {
  MultiAccountSyncEngine,
  MultiAccountSyncError,
  isOAuthMailbox,
  publicMailAccount,
  type ConnectAccountRequest,
  type MailAlias,
  type MailProviderType,
  type RedactedMailAccount,
} from './multi-account-sync.js';
import {
  isValidMailCategory,
  isValidMailFolder,
  mailContentHash,
  parseMailImportance,
  SmartInboxEngine,
  SmartInboxError,
  type ClassificationResult,
  type CreateDraftInput,
  type IngestEmailInput,
  type IngestObserverEvent,
  type MailAttachmentInput,
  type MailCategory,
  type MailDraft,
  type MailFolder,
  type MailThreadSummary,
  type PhishingScanReport,
  type ScheduledSendJob,
  type StoredMailMessage,
  type SendMailInput,
  type ThreadReportReason,
  type UpdateDraftInput,
} from './smart-inbox.js';
import { renderQuantMailHtml } from './quant-mail-ui.js';
import { AttachmentLimitError, InvalidAttachmentError, assertAttachmentsWithinLimit } from './attachment-limits.js';
import {
  DeveloperApiEngine,
  DeveloperApiError,
  renderMtaStsPolicy,
  type ApiKeyRecord,
  type ResendEmailInput,
  type ResendEmailResult,
} from './developer-api.js';
import { TemplateError, type UpdateTemplateInput } from './email-templates.js';
import {
  SqliteMailStore,
  SqliteStoreError,
  type SqliteAccountRecord,
  type SqliteDraftRecord,
  type SqliteMessageRecord,
  type SqliteScheduledSendRecord,
  type SqliteThreadRecord,
  type SqliteUserRecord,
} from './sqlite-store.js';
import { UserDataError, UserDataStore, type DevicePlatform, type UserPrefs, type ViewFilters } from './user-data-store.js';
import { RouteError, domainDbPath, type DomainRoutes, type RouteContext } from './route-context.js';
import { AuthSecurityStore } from './auth-security-store.js';
import { createAuthSecurity, describeUserAgent, isSessionRevokedInStore } from './auth-security.js';
import { parseOriginList } from './webauthn.js';
import { createCalendarRoutes, type CalendarNotifier } from './calendar-routes.js';
import { createPeopleRoutes } from './people-routes.js';
import { createFilesRoutes } from './files-routes.js';
import { createMailRulesRoutes } from './mail-rules.js';
import { createSearchRoutes } from './search-routes.js';
import { registerDriveRoutes } from './drive/index.js';
import { createAppPasswordAuthenticator, createDavRoutes, isDavPath } from './dav-routes.js';
import { IdempotencyError, IdempotencyStore, hashIdempotentRequest, normalizeIdempotencyKey } from './idempotency.js';
import { SendRateLimitError, createSendRateLimiter, parseSendLimit, type SendRateLimiterOptions } from './send-rate-limit.js';
import { WebhookReplayCache, WebhookReplayError } from './webhook-replay.js';
import {
  McpToolError,
  QUANTMAIL_MCP_PROTOCOL_VERSION,
  executeQuantMailMcpTool,
  approvedDraftFields,
  type ApprovedDraft,
  getQuantMailMcpManifest,
  handleMcpJsonRpcRequest,
  type McpExecutionDeps,
  type McpPendingApprovalRecord,
} from './mcp-server.js';

export { getQuantMailMcpManifest, QUANTMAIL_MCP_PROTOCOL_VERSION };

export class QuantMailServerError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'QuantMailServerError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ApprovalGrant {
  approvalGrantId: string;
  toolName: string;
  ownerId: string;
  approvedBy: string;
  issuedAt: string;
  expiresAt: string;
  singleUse: boolean;
  usedAt: string | null;
  revoked: boolean;
}

export interface IssueApprovalGrantInput {
  toolName: string;
  ownerId: string;
  approvedBy: string;
  ttlMs?: number;
  singleUse?: boolean;
  /** The exact tool arguments the user approved. When given, the grant only works for that payload. */
  arguments?: Record<string, unknown>;
  /** Attachments and importance of the referenced draft at approval time. */
  draft?: ApprovedDraft;
}

/** Hash of an approved payload. Ownership is checked separately; grant and retry ids are not payload. */
function approvalPayloadHash(args: Record<string, unknown>): string {
  const { ownerId: _owner, approvalGrantId: _grant, idempotencyKey: _key, ...payload } = args;
  return hashIdempotentRequest(payload);
}

export type ApprovalGrantCheckResult =
  | { valid: true; grant: ApprovalGrant }
  | {
      valid: false;
      reason:
        | 'MISSING_GRANT'
        | 'UNKNOWN_GRANT'
        | 'GRANT_REVOKED'
        | 'GRANT_EXPIRED'
        | 'TOOL_MISMATCH'
        | 'OWNER_MISMATCH'
        | 'GRANT_ALREADY_USED'
        | 'PAYLOAD_MISMATCH';
    };

/**
 * Fail-closed approval grant registry guarding destructive Quanty MCP tools (`mail_send`).
 */
export class ApprovalGrantStore {
  private readonly grants = new Map<string, ApprovalGrant>();
  private readonly pending = new Map<string, McpPendingApprovalRecord>();
  // Kept apart from the grant and pending records, which are returned to clients.
  private readonly payloadHashes = new Map<string, string>();
  private readonly approvedDrafts = new Map<string, ApprovedDraft>();
  private readonly pendingArgs = new Map<string, { args: Record<string, unknown>; draft?: ApprovedDraft }>();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  private prunePending(nowMs: number): void {
    for (const [id, rec] of this.pending.entries()) {
      if (nowMs > Date.parse(rec.expiresAt) || rec.status !== 'pending') {
        this.pending.delete(id);
        this.pendingArgs.delete(id);
      }
    }
  }

  issueGrant(input: IssueApprovalGrantInput): ApprovalGrant {
    if (!input.toolName?.trim()) {
      throw new QuantMailServerError('INVALID_TOOL_NAME', 'toolName is required to issue an approval grant', 400);
    }
    if (!input.ownerId?.trim()) {
      throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required to issue an approval grant', 400);
    }
    if (!input.approvedBy?.trim()) {
      throw new QuantMailServerError('INVALID_APPROVER', 'approvedBy is required to issue an approval grant', 400);
    }

    const nowMs = this.now();
    const ttlMs = input.ttlMs ?? 300_000;
    const grant: ApprovalGrant = {
      approvalGrantId: `apr_${randomUUID()}`,
      toolName: input.toolName.trim(),
      ownerId: input.ownerId.trim(),
      approvedBy: input.approvedBy.trim(),
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      singleUse: input.singleUse ?? true,
      usedAt: null,
      revoked: false,
    };

    this.grants.set(grant.approvalGrantId, grant);
    if (input.arguments) this.payloadHashes.set(grant.approvalGrantId, approvalPayloadHash(input.arguments));
    if (input.draft) this.approvedDrafts.set(grant.approvalGrantId, structuredClone(input.draft));
    return { ...grant };
  }

  getApprovedDraft(approvalGrantId: string): ApprovedDraft | undefined {
    return this.approvedDrafts.get(approvalGrantId);
  }

  recordPendingRequest(
    req: Omit<McpPendingApprovalRecord, 'status'>,
    args?: Record<string, unknown>,
    draft?: ApprovedDraft,
  ): McpPendingApprovalRecord {
    const nowMs = this.now();
    this.prunePending(nowMs);
    const ownerPending = [...this.pending.values()]
      .filter((entry) => entry.ownerId === req.ownerId)
      .sort((a, b) => Date.parse(a.issuedAt) - Date.parse(b.issuedAt));
    while (ownerPending.length >= 50) {
      const oldest = ownerPending.shift();
      if (oldest) {
        this.pending.delete(oldest.approvalId);
        this.pendingArgs.delete(oldest.approvalId);
      }
    }
    if (args) this.pendingArgs.set(req.approvalId, structuredClone({ args, draft }));
    const stored: McpPendingApprovalRecord = { ...req, status: 'pending' };
    this.pending.set(stored.approvalId, stored);
    return { ...stored };
  }

  listPendingRequests(ownerId: string): McpPendingApprovalRecord[] {
    this.prunePending(this.now());
    return [...this.pending.values()]
      .filter((entry) => entry.ownerId === ownerId && entry.status === 'pending')
      .sort((a, b) => Date.parse(b.issuedAt) - Date.parse(a.issuedAt))
      .map((entry) => ({ ...entry }));
  }

  listGrants(ownerId: string): ApprovalGrant[] {
    const nowMs = this.now();
    return [...this.grants.values()]
      .filter((g) => g.ownerId === ownerId && !g.revoked && g.usedAt === null && nowMs <= Date.parse(g.expiresAt))
      .sort((a, b) => Date.parse(b.issuedAt) - Date.parse(a.issuedAt))
      .map((g) => ({ ...g }));
  }

  approvePendingRequest(
    ownerId: string,
    approvalId: string,
    approvedBy: string,
    ttlMs?: number,
  ): { request: McpPendingApprovalRecord; grant: ApprovalGrant } | null {
    this.prunePending(this.now());
    const rec = this.pending.get(approvalId);
    if (!rec || rec.ownerId !== ownerId || rec.status !== 'pending') return null;
    const shown = this.pendingArgs.get(approvalId);
    const grant = this.issueGrant({
      arguments: shown?.args,
      draft: shown?.draft,
      toolName: rec.toolName,
      ownerId,
      approvedBy,
      ttlMs: ttlMs ?? 300_000,
      singleUse: true,
    });
    rec.status = 'approved';
    rec.approvalGrantId = grant.approvalGrantId;
    this.pending.delete(approvalId);
    this.pendingArgs.delete(approvalId);
    return { request: { ...rec }, grant };
  }

  denyPendingRequest(ownerId: string, approvalId: string): boolean {
    const rec = this.pending.get(approvalId);
    if (!rec || rec.ownerId !== ownerId) return false;
    rec.status = 'denied';
    this.pending.delete(approvalId);
    this.pendingArgs.delete(approvalId);
    return true;
  }

  getGrant(approvalGrantId: string): ApprovalGrant | null {
    const grant = this.grants.get(approvalGrantId);
    return grant ? { ...grant } : null;
  }

  verifyGrant(
    approvalGrantId: string | null | undefined,
    expectedToolName: string,
    expectedOwnerId?: string,
    payload?: Record<string, unknown>,
  ): ApprovalGrantCheckResult {
    const trimmed = approvalGrantId?.trim();
    if (!trimmed) {
      return { valid: false, reason: 'MISSING_GRANT' };
    }

    const grant = this.grants.get(trimmed);
    if (!grant) {
      return { valid: false, reason: 'UNKNOWN_GRANT' };
    }
    if (grant.revoked) {
      return { valid: false, reason: 'GRANT_REVOKED' };
    }
    if (this.now() > Date.parse(grant.expiresAt)) {
      return { valid: false, reason: 'GRANT_EXPIRED' };
    }
    if (grant.toolName !== expectedToolName) {
      return { valid: false, reason: 'TOOL_MISMATCH' };
    }
    if (expectedOwnerId && grant.ownerId !== expectedOwnerId) {
      return { valid: false, reason: 'OWNER_MISMATCH' };
    }
    if (grant.singleUse && grant.usedAt !== null) {
      return { valid: false, reason: 'GRANT_ALREADY_USED' };
    }
    const approvedHash = this.payloadHashes.get(trimmed);
    if (approvedHash && approvedHash !== approvalPayloadHash(payload ?? {})) {
      return { valid: false, reason: 'PAYLOAD_MISMATCH' };
    }

    return { valid: true, grant: { ...grant } };
  }

  /**
   * Marks a single-use grant used. Call it synchronously before the side effect, so two requests
   * cannot both pass verifyGrant and send. False when another request already took it.
   */
  consumeGrant(approvalGrantId: string): boolean {
    const grant = this.grants.get(approvalGrantId);
    if (!grant || !grant.singleUse) return true;
    if (grant.usedAt !== null) return false;
    grant.usedAt = new Date(this.now()).toISOString();
    return true;
  }

  /** Gives a grant back when the side effect it was consumed for failed. */
  releaseGrant(approvalGrantId: string): void {
    const grant = this.grants.get(approvalGrantId);
    if (grant) grant.usedAt = null;
  }

  revokeGrant(approvalGrantId: string): boolean {
    const grant = this.grants.get(approvalGrantId);
    if (!grant) return false;
    grant.revoked = true;
    return true;
  }
}

/** What a Quant ID access token issued for this API lets its client do. */
export interface OAuthApiAccess {
  ownerId: string;
  clientId: string;
  scopes: string[];
}

/** Every REST route an access token can reach. Anything not listed is refused. */
const OAUTH_ROUTES: ReadonlyArray<readonly [method: string, path: RegExp, anyScope: readonly string[]]> = [
  // The token is bound to this API, so it carries API scopes only: any of them may read who it is.
  ['GET', /^\/v1\/auth\/me$/, ['mail.read', 'mail.draft', 'mail.send', 'calendar.read', 'calendar.write', 'contacts.read']],
  ['GET', /^\/v1\/mail\/threads(\/[^/]+)?$/, ['mail.read']],
  ['GET', /^\/v1\/mail\/drafts\/[^/]+$/, ['mail.read', 'mail.draft']],
  ['POST', /^\/v1\/mail\/drafts$/, ['mail.draft']],
  ['GET', /^\/v1\/calendar\/events$/, ['calendar.read']],
  ['GET', /^\/v1\/people$/, ['contacts.read']],
  // Sending, inviting and approving: each still needs a grant for the exact payload.
  ['POST', /^\/v1\/mail\/send$/, ['mail.send']],
  ['POST', /^\/v1\/calendar\/events\/?$/, ['calendar.write']],
  ['POST', /^\/v1\/mcp\/approvals$/, ['mail.send', 'calendar.write']],
];

/** The scope an access token needs to approve each tool. */
const OAUTH_APPROVAL_SCOPES: Readonly<Record<string, string>> = {
  mail_send: 'mail.send',
  calendar_create_event: 'calendar.write',
};

export interface QuantMailServerDeps {
  /** Checks a Quant ID access token meant for this API. Defaults to the Quant ID handler's check. */
  verifyOAuthToken?: (token: string) => OAuthApiAccess | null | Promise<OAuthApiAccess | null>;
  moxClient?: MoxClientPort;
  accountSync?: MultiAccountSyncEngine;
  /** Injectable provider transport for the OAuth exchange and linked mailbox imports. */
  accountFetch?: typeof fetch;
  inbox?: SmartInboxEngine;
  approvalGrants?: ApprovalGrantStore;
  moxWebhookSecret?: string;
  /**
   * Static bearer token Mox sends in its webhook `Authorization` header. Kept separate from
   * `moxWebhookSecret` (the HMAC key) so a leaked bearer cannot sign `/v1/mail/ingest`.
   */
  moxWebhookBearerToken?: string;
  /**
   * Comma-separated exact client IPs allowed to call the Mox webhook routes. Unset or empty
   * means no IP check. Defaults to MOX_WEBHOOK_IP_ALLOWLIST.
   */
  moxWebhookIpAllowlist?: string;
  masterKey?: Buffer | string;
  developerApi?: DeveloperApiEngine;
  sqliteStore?: SqliteMailStore;
  dbPath?: string;
  userDataStore?: UserDataStore;
  /** SQLite path for user data (labels, prefs, ...). Defaults next to the mail DB, or ':memory:'. */
  userDataDbPath?: string;
  authSecret?: string;
  /**
   * Require an authenticated session or API key for every non-public route, even when
   * QUANTMAIL_AUTH_SECRET is unset. Defaults to true when NODE_ENV=production.
   */
  requireAuth?: boolean;
  requireApprovalGrant?: boolean;
  /**
   * Per-owner outbound send quota. Defaults to QUANTMAIL_SEND_LIMIT_PER_HOUR (60) and
   * QUANTMAIL_SEND_LIMIT_PER_DAY (300). Applies to POST /v1/mail/send, /v1/emails, /v1/emails/batch
   * and the MCP mail_send tool.
   */
  sendLimits?: SendRateLimiterOptions;
  /**
   * Separate per-owner quota for mail the server sends for the owner (rule forwards, auto-replies).
   * Defaults to QUANTMAIL_SYSTEM_SEND_LIMIT_PER_HOUR (100) and QUANTMAIL_SYSTEM_SEND_LIMIT_PER_DAY (500).
   */
  systemSendLimits?: SendRateLimiterOptions;
  smtpInbound?: { enabled?: boolean };
  /**
   * Quant ID OIDC provider at /oidc (ADR-024). Off unless this is an options object or
   * QUANTID_ENABLED=1; `false` forces it off.
   */
  quantId?: QuantIdOptions | false;
}

export interface QuantMailServerInstance {
  server: Server;
  moxClient: MoxClientPort;
  accountSync: MultiAccountSyncEngine;
  inbox: SmartInboxEngine;
  approvalGrants: ApprovalGrantStore;
  developerApi: DeveloperApiEngine;
  sqliteStore?: SqliteMailStore;
  userDataStore: UserDataStore;
  issueApprovalGrant: (input: IssueApprovalGrantInput) => ApprovalGrant;
  listen: (port?: number, host?: string) => Promise<{ port: number; host: string; url: string }>;
  close: () => Promise<void>;
}

const DEFAULT_PORT = 4200;

/**
 * Fallback signing secret used when QUANTMAIL_AUTH_SECRET is unset. It is random per process,
 * so tokens never verify against a value an attacker can read from the source, and they stop
 * working after a restart. Set QUANTMAIL_AUTH_SECRET for sessions that survive restarts.
 */
const PROCESS_AUTH_SECRET = randomBytes(32).toString('base64url');
let warnedMissingAuthSecret = false;
const MAX_BODY_BYTES = 2_097_152; // 2 MiB (accommodates raw RFC 5322 emails)
const MAX_MAIL_BODY_BYTES = 31_457_280; // 30 MiB for send / draft bodies carrying attachments
/** Folders a client may move a thread into via POST /v1/mail/threads/:id/move. */
const THREAD_MOVE_FOLDERS = ['INBOX', 'ARCHIVE', 'TRASH', 'SPAM'] as const;

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none';",
  'x-powered-by': 'QuantMail/3.0',
};

function sendJson(res: ServerResponse, statusCode: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.write(body);
  res.end();
}

function sendHtml(res: ServerResponse, statusCode: number, html: string): void {
  res.writeHead(statusCode, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.write(html);
  res.end();
}

/** Escapes untrusted text for an HTML text node or a quoted attribute value. */
function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Reads the request body up to `maxBytes`. Oversized bodies reject with a 413
 * QuantMailServerError. After overflow the remaining bytes are drained (up to 4x the
 * limit) instead of destroying the socket, so the client still receives the 413.
 */
function readRawBody(req: IncomingMessage, maxBytes: number = MAX_BODY_BYTES): Promise<Buffer> {
  const tooLarge = (): QuantMailServerError =>
    new QuantMailServerError(
      'PAYLOAD_TOO_LARGE',
      `Request body exceeds ${Math.round(maxBytes / 1_048_576)} MiB limit`,
      413,
    );

  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume();
    return Promise.reject(tooLarge());
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let overflowed = false;
    const drainCap = maxBytes * 4;

    const cleanup = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (overflowed) {
        if (totalBytes > drainCap) {
          req.off('data', onData);
          req.destroy();
        }
        return;
      }
      if (totalBytes > maxBytes) {
        overflowed = true;
        chunks.length = 0;
        reject(tooLarge());
        return;
      }
      chunks.push(buf);
    };
    const onEnd = (): void => {
      cleanup();
      if (!overflowed) resolve(Buffer.concat(chunks));
    };
    const onError = (err: Error): void => {
      cleanup();
      if (!overflowed) reject(err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function parseJsonBuffer<T>(rawBuffer: Buffer): T {
  const text = rawBuffer.toString('utf8').trim();
  if (!text) {
    return {} as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new QuantMailServerError('INVALID_JSON', 'Request body must be valid JSON', 400);
  }
}

interface McpInvokeBody {
  tool?: string;
  toolName?: string;
  arguments?: Record<string, unknown>;
  args?: Record<string, unknown>;
  approvalGrantId?: string;
}

interface DnsCheckBody {
  domain?: string;
  records?: DomainDnsRecordsInput;
}

interface ReassignCategoryBody {
  ownerId?: string;
  category?: MailCategory;
  learnSenderOverride?: boolean;
}

interface SendEmailHttpBody {
  ownerId?: string;
  accountId?: string;
  from?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  htmlBody?: string;
  inReplyTo?: string;
  references?: string[];
  replyToHeaders?: string[];
  draftId?: string;
  scheduledAt?: string;
  /** Undo-send window. When set (1..60), the send is held and returns {status:'pending', jobId, sendAt}. */
  undoSendSeconds?: number;
  attachments?: MailAttachmentInput[];
  approvalGrantId?: string;
  importance?: unknown;
  /** Same as the Idempotency-Key header; the header wins when both are sent. */
  idempotencyKey?: string;
}

interface CreateDraftHttpBody {
  importance?: unknown;
  ownerId?: string;
  accountId?: string;
  from?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  htmlBody?: string;
  inReplyTo?: string;
  references?: string[];
  replyToHeaders?: string[];
  threadId?: string;
  attachments?: MailAttachmentInput[];
}

interface AiAssistHttpBody {
  ownerId?: string;
  action: 'reply_suggestions' | 'summary' | 'rewrite';
  threadId?: string;
  subject?: string;
  body?: string;
  prompt?: string;
  style?: 'formal' | 'concise' | 'friendly' | 'elaborate';
}

function verifyPassword(password: string, storedHash: string): boolean {
  if (storedHash.startsWith('scrypt:')) {
    const parts = storedHash.split(':');
    if (parts.length === 3) {
      const salt = parts[1]!;
      const expected = parts[2]!;
      const actual = scryptSync(password, salt, 64).toString('hex');
      return actual.length === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
    }
  }
  if (storedHash.startsWith('sha256:')) {
    const expected = storedHash.slice(7);
    const actual = createHash('sha256').update(password).digest('hex');
    return actual.length === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
  }
  const actual = createHash('sha256').update(password).digest('hex');
  return actual.length === storedHash.length && timingSafeEqual(Buffer.from(actual), Buffer.from(storedHash));
}

// Async scrypt runs on the libuv thread pool, so a burst of logins does not block the event loop.
const scryptAsync = (password: string, salt: string): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (error, key) => (error ? reject(error) : resolve(key)));
  });

async function hashPasswordAsync(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const hash = (await scryptAsync(password, salt)).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

async function verifyPasswordAsync(password: string, storedHash: string): Promise<boolean> {
  if (storedHash.startsWith('scrypt:')) {
    const parts = storedHash.split(':');
    if (parts.length === 3) {
      const expected = parts[2]!;
      const actual = (await scryptAsync(password, parts[1]!)).toString('hex');
      return actual.length === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
    }
  }
  return verifyPassword(password, storedHash);
}

/** Hash checked for unknown users so a miss costs the same scrypt as a hit. */
const DUMMY_PASSWORD_HASH = `scrypt:${'0'.repeat(32)}:${'0'.repeat(128)}`;

function createSessionToken(
  user: { id: string; email: string; handle: string },
  secret: string,
): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const nowSec = Math.floor(Date.now() / 1000);
  const payloadB64 = Buffer.from(
    JSON.stringify({
      sub: user.id,
      ownerId: user.id,
      userId: user.id,
      email: user.email,
      handle: user.handle,
      iat: nowSec,
      exp: nowSec + 7 * 86400,
      jti: randomUUID(),
    }),
  ).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`).digest('base64url');
  return `${headerB64}.${payloadB64}.${sig}`;
}

function sanitizeUser(user: SqliteUserRecord | {
  id: string;
  email: string;
  handle: string;
  displayName?: string;
  display_name?: string;
  avatarUrl?: string | null;
  avatar_url?: string | null;
  createdAt?: string;
  created_at?: string;
  updatedAt?: string;
  updated_at?: string;
}) {
  const displayName = (user.displayName ?? (user as any).display_name ?? user.handle).trim() || user.handle;
  return {
    id: user.id,
    email: user.email,
    handle: user.handle,
    displayName,
    name: displayName,
    avatarUrl: user.avatarUrl ?? (user as any).avatar_url ?? null,
    createdAt: user.createdAt ?? (user as any).created_at ?? new Date().toISOString(),
    updatedAt: user.updatedAt ?? (user as any).updated_at ?? new Date().toISOString(),
  };
}

/**
 * Denylist key for a session token: its `jti` claim when present, else a sha256 of the whole
 * token. `exp` is the token's own expiry (seconds), defaulting to the 7-day session lifetime.
 * Only meaningful for tokens that already passed verifySessionToken.
 */
function sessionTokenRevocationKey(token: string): { id: string; expiresAt: Date } {
  const parts = token.split('.');
  const payloadB64 = parts.length === 3 ? parts[1] : parts.length === 2 ? parts[0] : undefined;
  let jti: string | undefined;
  let exp: number | undefined;
  if (payloadB64) {
    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as { jti?: unknown; exp?: unknown };
      if (typeof parsed.jti === 'string' && parsed.jti.length > 0) jti = parsed.jti;
      if (typeof parsed.exp === 'number' && Number.isFinite(parsed.exp)) exp = parsed.exp;
    } catch {
      // Fall through to the hash key and default expiry.
    }
  }
  const id = jti ? `jti:${jti}` : `sha256:${createHash('sha256').update(token).digest('hex')}`;
  const expiresAt = new Date((exp ?? Math.floor(Date.now() / 1000) + 7 * 86400) * 1000);
  return { id, expiresAt };
}

function verifySessionToken(token: string, secret: string): { valid: boolean; ownerId?: string } {
  const parts = token.split('.');
  if (parts.length === 2) {
    const [payloadB64, sig] = parts;
    if (!payloadB64 || !sig) return { valid: false };
    const expected = createHmac('sha256', secret).update(payloadB64).digest('base64url');
    if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
      return { valid: false };
    }
    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        ownerId?: string;
        sub?: string;
        userId?: string;
        exp?: number;
      };
      if (typeof parsed.exp === 'number' && parsed.exp < Math.floor(Date.now() / 1000)) {
        return { valid: false };
      }
      return { valid: true, ownerId: parsed.ownerId || parsed.sub || parsed.userId };
    } catch {
      return { valid: false };
    }
  } else if (parts.length === 3) {
    // Standard JWT: header.payload.signature
    const [headerB64, payloadB64, sig] = parts;
    if (!headerB64 || !payloadB64 || !sig) return { valid: false };
    const expected = createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`).digest('base64url');
    if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
      return { valid: false };
    }
    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        ownerId?: string;
        sub?: string;
        userId?: string;
        exp?: number;
      };
      if (typeof parsed.exp === 'number' && parsed.exp < Math.floor(Date.now() / 1000)) {
        return { valid: false };
      }
      return { valid: true, ownerId: parsed.ownerId || parsed.sub || parsed.userId };
    } catch {
      return { valid: false };
    }
  }
  return { valid: false };
}

// The client address for rate limits and the Mox webhook allowlist. In production the socket peer
// is the local reverse proxy; only then use the last X-Forwarded-For hop, which is the address the
// proxy itself saw. CF-Connecting-IP is not used: the origin is reachable directly, so a client
// could forge it.
function resolveClientIp(req: IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? 'unknown';
  if (!/^(127\.|::1$|::ffff:127\.)/.test(peer)) return peer;
  const xff = req.headers['x-forwarded-for'];
  const hops = (Array.isArray(xff) ? xff.join(',') : xff ?? '').split(',').map((hop) => hop.trim()).filter(Boolean);
  return hops[hops.length - 1] ?? peer;
}

/** Lower-cased, trimmed, with an IPv4-mapped IPv6 prefix (::ffff:) removed. */
function normalizeClientIp(ip: string): string {
  return ip.trim().toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
}

export function createQuantMailServer(deps: QuantMailServerDeps = {}): QuantMailServerInstance {
  // Resolved first so an unsafe Quant ID config fails at startup before any store is opened.
  const quantIdConfig = resolveQuantIdConfig(deps.quantId);
  const quantIdAdminEmails = new Set(
    (process.env['QUANTID_ADMIN_EMAILS'] ?? '')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  );
  const dbPath = deps.dbPath ?? process.env['QUANTMAIL_DB_PATH'];
  let sqliteStore: SqliteMailStore | undefined = deps.sqliteStore;
  let ownsSqliteStore = false;
  if (!sqliteStore && dbPath) {
    sqliteStore = new SqliteMailStore({ path: dbPath });
    ownsSqliteStore = true;
  }

  // User data (labels, views, prefs, blocked senders, token denylist, ...). Persisted next to the
  // mail DB (or in QUANTMAIL_DATA_DIR); in-memory when no on-disk DB is configured (tests, dev).
  let userData: UserDataStore | undefined = deps.userDataStore;
  let ownsUserData = false;
  if (!userData) {
    const dataDir = process.env['QUANTMAIL_DATA_DIR']?.trim();
    const userDataDbPath =
      deps.userDataDbPath ??
      (dataDir
        ? join(dataDir, 'user-data.sqlite')
        : dbPath && dbPath !== ':memory:'
          ? join(dirname(dbPath), 'user-data.sqlite')
          : ':memory:');
    userData = new UserDataStore({ dbPath: userDataDbPath });
    ownsUserData = true;
  }
  const userDataStore: UserDataStore = userData;
  const authSecurityStore = new AuthSecurityStore(
    domainDbPath('auth-security.sqlite', dbPath, process.env['QUANTMAIL_DATA_DIR'], join, dirname),
  );
  const isSessionTokenRevoked = (token: string): boolean =>
    userDataStore.isTokenRevoked(sessionTokenRevocationKey(token).id) || isSessionRevokedInStore(authSecurityStore, token);

  // Push registration tokens. Opened on first use so servers that never touch push stay in-memory.
  let pushTokenStore: PushTokenStore | null = null;
  const getPushTokenStore = (): PushTokenStore => {
    if (!pushTokenStore) {
      pushTokenStore = new PushTokenStore({
        dbPath: domainDbPath('push-tokens.sqlite', dbPath, process.env['QUANTMAIL_DATA_DIR'], join, dirname),
      });
    }
    return pushTokenStore;
  };

  const platformDkimDomain = process.env['QUANTMAIL_DKIM_DOMAIN']?.trim().toLowerCase();
  const platformDkimSelector = process.env['QUANTMAIL_DKIM_SELECTOR']?.trim();
  const platformDkimKeyPath = process.env['QUANTMAIL_DKIM_PRIVATE_KEY_PATH']?.trim();
  let platformDkimKey: { selector: string; privateKeyPem: string } | undefined;
  if (platformDkimDomain && platformDkimSelector && platformDkimKeyPath) {
    try {
      platformDkimKey = { selector: platformDkimSelector, privateKeyPem: readFileSync(platformDkimKeyPath, 'utf8') };
    } catch (error) {
      console.error(
        `[quant-mail] could not read QUANTMAIL_DKIM_PRIVATE_KEY_PATH: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const relayHost = process.env['QUANTMAIL_SMTP_RELAY_HOST']?.trim();
  const relayPort = Number(process.env['QUANTMAIL_SMTP_RELAY_PORT'] ?? 587) || 587;
  const relayMaxBytes = Number(process.env['QUANTMAIL_SMTP_RELAY_MAX_BYTES'] ?? '') || undefined;
  const relayConfig = relayHost
    ? {
        host: relayHost,
        port: relayPort,
        username: process.env['QUANTMAIL_SMTP_RELAY_USER'],
        password: process.env['QUANTMAIL_SMTP_RELAY_PASS'],
        tls: relayPort === 465,
        maxMessageBytes: relayMaxBytes,
      }
    : undefined;
  // Optional second relay (e.g. Cloudflare Email Sending on smtps 465): used when the primary
  // fails, refuses a sender, or the message is over QUANTMAIL_SMTP_RELAY_MAX_BYTES.
  const relay2Host = process.env['QUANTMAIL_SMTP_RELAY2_HOST']?.trim();
  const relay2Port = Number(process.env['QUANTMAIL_SMTP_RELAY2_PORT'] ?? 465) || 465;
  // Cloudflare Email Sending caps the whole message at 25 MiB; set this so oversized mail
  // is refused with a clear 413 instead of being retried.
  const relay2MaxBytes = Number(process.env['QUANTMAIL_SMTP_RELAY2_MAX_BYTES'] ?? '') || undefined;
  const secondaryRelayConfig =
    relayConfig && relay2Host
      ? {
          host: relay2Host,
          port: relay2Port,
          username: process.env['QUANTMAIL_SMTP_RELAY2_USER'],
          password: process.env['QUANTMAIL_SMTP_RELAY2_PASS'],
          tls: relay2Port === 465,
          maxMessageBytes: relay2MaxBytes,
        }
      : undefined;
  if (relayConfig && !deps.moxClient) {
    console.log(
      `[quant-mail] outbound relay ${relayConfig.host}:${relayConfig.port} (${relayConfig.tls ? 'implicit TLS' : 'STARTTLS'}, auth ${relayConfig.username ? 'on' : 'off'})`,
    );
    if (secondaryRelayConfig) {
      console.log(
        `[quant-mail] secondary relay ${secondaryRelayConfig.host}:${secondaryRelayConfig.port} (${secondaryRelayConfig.tls ? 'implicit TLS' : 'STARTTLS'}, auth ${secondaryRelayConfig.username ? 'on' : 'off'})`,
      );
    }
  }

  const localMailDomains = (process.env['QUANTMAIL_LOCAL_DOMAINS'] ?? 'quantmail.in')
    .split(',')
    .map((d: string) => d.trim().toLowerCase())
    .filter(Boolean);

  // Own-engine outbound: deliver straight to the recipient's MX on port 25 when the network
  // and DNS allow it (QUANTMAIL_DIRECT_MX=auto checks port 25, FCrDNS and SPF in the
  // background), with the relays as fallback. Off by default.
  const smtpHeloName = process.env['QUANTMAIL_SMTP_HELO']?.trim() || 'mail.quantmail.in';
  const directMxMode = parseDirectMxMode(process.env['QUANTMAIL_DIRECT_MX']);
  /** Numeric env with a fallback: unset, blank or non-numeric values keep the default. */
  const numberEnv = (name: string, fallback: number): number => {
    const raw = process.env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  const directMx =
    relayConfig && !deps.moxClient && directMxMode !== 'off'
      ? new DirectMxController({
          mode: directMxMode,
          heloName: smtpHeloName,
          senderDomains: localMailDomains,
          share: numberEnv('QUANTMAIL_DIRECT_SHARE', 1),
          dailyCap: numberEnv('QUANTMAIL_DIRECT_DAILY_CAP', 200),
          probeHost: process.env['QUANTMAIL_DIRECT_PROBE_HOST']?.trim() || undefined,
          log: (message) => console.log(message),
        })
      : undefined;
  directMx?.start();
  /** Keeps logs free of full recipient addresses: "alice@gmail.com" becomes "a***@gmail.com". */
  const maskAddresses = (text: string): string =>
    text.replace(/([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '$1***@$2');

  // RFC 5321 s4.5.1 / RFC 2142: postmaster@ (and abuse@) must be deliverable. They are
  // reserved handles, so mail for them goes to the admin handle named in the env.
  const roleAliasTarget = (process.env['QUANTMAIL_POSTMASTER_HANDLE'] ?? '').trim().replace(/^@/, '').toLowerCase();
  const ROLE_ALIASES = new Set(['postmaster', 'abuse']);
  const resolveLocalPart = (localPart: string): string =>
    roleAliasTarget && ROLE_ALIASES.has(localPart) ? roleAliasTarget : localPart;

  // Relays such as OCI Email Delivery only accept approved senders; unapproved user
  // addresses are resent from this shared address with Reply-To set to the user.
  const relayFallbackFrom =
    process.env['QUANTMAIL_RELAY_FALLBACK_FROM']?.trim() ||
    process.env['QUANTMAIL_OTP_FROM']?.trim() ||
    'QuantMail <no-reply@quantmail.in>';
  const relayFallbackAddress = (/<([^<>\s]+@[^<>\s]+)>/.exec(relayFallbackFrom)?.[1] ?? relayFallbackFrom)
    .trim()
    .toLowerCase();
  const isRelayFallbackAddress = (address: string): boolean => address.trim().toLowerCase() === relayFallbackAddress;

  // Approves new senders with the relay (OCI approved senders) right away instead of waiting
  // for the per-minute cron: runs after signup and whenever the relay refuses a sender.
  const senderSyncCmd = (process.env['QUANTMAIL_SENDER_SYNC_CMD'] ?? '/usr/local/sbin/qm-sync-senders').trim();
  let lastSenderSyncAt = 0;
  const requestSenderSync = (): void => {
    if (!senderSyncCmd || !existsSync(senderSyncCmd)) return;
    const nowMs = Date.now();
    if (nowMs - lastSenderSyncAt < 30_000) return;
    lastSenderSyncAt = nowMs;
    try {
      const child = spawn(senderSyncCmd, [], { detached: true, stdio: 'ignore', shell: false });
      child.on('error', (error) => console.error(`[quant-mail] sender sync failed: ${error.message}`));
      child.unref();
    } catch (error) {
      console.error(`[quant-mail] sender sync failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /** In-Reply-To and References ids of a raw message (header block only, folded lines joined). */
  const replyMessageIds = (raw: string): string[] => {
    const end = raw.search(/\r?\n\r?\n/);
    const head = (end === -1 ? raw : raw.slice(0, end)).replace(/\r?\n[ \t]+/g, ' ');
    const ids: string[] = [];
    for (const line of head.split(/\r?\n/)) {
      const match = /^(in-reply-to|references)\s*:(.*)$/i.exec(line);
      if (match) ids.push(...extractMessageIds(match[2]));
    }
    return [...new Set(ids)];
  };

  /**
   * Owner of the sent message a reply refers to. Replies to the shared fallback sender
   * carry the Message-ID of the user's original mail, which is stored in their SENT folder.
   */
  const findReplyOwner = (raw: string): string | null => {
    const ids = replyMessageIds(raw);
    if (ids.length === 0) return null;
    if (sqliteStore) {
      try {
        const owner = sqliteStore.findSentMessageOwner(ids);
        if (owner) return owner;
      } catch (error) {
        logPersistError('reply owner lookup', error);
      }
    }
    const wanted = new Set(ids.flatMap((id) => [id, id.replace(/^<|>$/g, '')]));
    for (const thread of inbox.listThreads({})) {
      for (const message of thread.messages ?? []) {
        if (message.folder === 'SENT' && wanted.has(message.messageId)) return message.ownerId;
      }
    }
    return null;
  };

  /** Stores a raw message in the mailbox of each local recipient. Returns the recipients that had a mailbox. */
  const deliverToLocalMailboxes = (recipients: string[], raw: string): string[] => {
    const delivered: string[] = [];
    for (const original of recipients) {
      if (isRelayFallbackAddress(original)) {
        // Accept and route, or drop with a log line: throwing here turns into 451 and the
        // remote sender would keep retrying for days.
        const ownerId = findReplyOwner(raw);
        const owner = ownerId ? getUserById(ownerId) : null;
        const ownerAddress = owner ? `${owner.handle.toLowerCase()}@${localMailDomains[0] ?? 'quantmail.in'}` : undefined;
        const account = ownerId ? ensureLocalMailbox(ownerId, ownerAddress ?? '', owner) : undefined;
        if (account) {
          inbox.ingestEmail({ ownerId: account.ownerId, accountId: account.accountId, rawEmail: raw });
          console.log(`[quant-mail] reply to ${original} routed to its sender's mailbox`);
        } else {
          console.log(`[quant-mail] dropped mail to ${original}: no matching sent message`);
        }
        delivered.push(original);
        continue;
      }
      const [rawLocal, domain] = original.toLowerCase().split('@');
      const localPart = rawLocal ? resolveLocalPart(rawLocal) : rawLocal;
      const recipient = localPart && domain ? `${localPart}@${domain}` : original;
      if (!localPart || !domain || !localMailDomains.includes(domain)) continue;
      // Called only at send/receive time, after getUserByHandle (declared below) is initialized.
      const user = getUserByHandle(localPart);
      const ownerId = user?.id ?? localPart;
      const account = ensureLocalMailbox(ownerId, recipient, user);
      if (!account) {
        console.error(`[quant-mail] no mailbox for ${recipient}`);
        continue;
      }
      inbox.ingestEmail({ ownerId: account.ownerId, accountId: account.accountId, rawEmail: raw });
      delivered.push(original);
    }
    return delivered;
  };

  // Deferred outbound deliveries survive restarts in delivery-queue.sqlite next to the mail DB.
  const retryStore = deps.moxClient
    ? undefined
    : new SqliteRetryStore({
        dbPath: domainDbPath('delivery-queue.sqlite', dbPath, process.env['QUANTMAIL_DATA_DIR'], join, dirname),
      });
  const moxClient: MoxClientPort =
    deps.moxClient ??
    createSovereignMailEngine({
      ...(retryStore ? { retryStore } : {}),
      ...(relayConfig
        ? {
            relay: relayConfig,
            ...(secondaryRelayConfig ? { secondaryRelay: secondaryRelayConfig } : {}),
            starttls: 'require' as const,
            relayFallbackFrom,
            onRelaySenderRefused: () => requestSenderSync(),
          }
        : {}),
      ...(directMx
        ? {
            heloName: smtpHeloName,
            directGate: (info: { messageId: string; envelopeFrom: string }) => directMx.gate(info),
            // Deferred mail is retried for about a day (60 s doubling, capped at 1 h).
            maxAttempts: 30,
            retryBaseMs: 60_000,
            retryMaxDelayMs: 60 * 60_000,
          }
        : {}),
      onDelivery: (event) => {
        if (event.route !== 'direct' && event.status === 'delivered') return;
        const detail = event.detail ? ` ${maskAddresses(event.detail).slice(0, 300)}` : '';
        const rejected = event.rejected?.length
          ? ` rejected=${event.rejected.map((entry) => entry.code).join(',')}`
          : '';
        console.log(
          `[quant-mail] delivery ${event.route ?? 'relay'} ${event.status} domain=${event.domain} attempt=${event.attempt}${rejected}${detail}`,
        );
      },
      onBounce: (bounce) => {
        const report = buildDeliveryStatusNotification(bounce, { reportingMta: smtpHeloName });
        const delivered = deliverToLocalMailboxes([bounce.originalSender], report);
        console.log(
          `[quant-mail] bounce (${bounce.reason}) for ${bounce.recipients.length} recipient(s) ${delivered.length > 0 ? 'sent to sender' : 'not deliverable to sender'}`,
        );
      },
      localDomains: localMailDomains,
      localDeliver: ({ recipients, raw }) => deliverToLocalMailboxes(recipients, raw),
      dkimLookup: (domain) => {
        // The platform domain always signs with the platform key; a developer domain record
        // (only DNS-verified ones qualify) can never take it over.
        if (platformDkimKey && platformDkimDomain && domain.toLowerCase() === platformDkimDomain) return platformDkimKey;
        if (localMailDomains.includes(domain.toLowerCase())) return undefined;
        return developerApi.findDomainDkim(domain);
      },
    });
  const vaultKey = deps.masterKey ?? (process.env['QUANT_MAIL_VAULT_KEY']?.trim() || undefined);
  const accountSync = deps.accountSync ?? new MultiAccountSyncEngine({ masterKey: vaultKey, fetchImpl: deps.accountFetch });
  const inbox = deps.inbox ?? new SmartInboxEngine();

  // Per-owner outbound quota for mail the user sends (POST /v1/mail/send, /v1/emails, /v1/emails/batch,
  // MCP mail_send). Reserved inside runIdempotentSend's send callback, so an idempotent replay (which
  // sends nothing) never counts, and refunded when the send throws.
  const sendLimiter = createSendRateLimiter({
    perHour: parseSendLimit(deps.sendLimits?.perHour ?? process.env['QUANTMAIL_SEND_LIMIT_PER_HOUR'], 60),
    perDay: parseSendLimit(deps.sendLimits?.perDay ?? process.env['QUANTMAIL_SEND_LIMIT_PER_DAY'], 300),
    ...(deps.sendLimits?.now ? { now: deps.sendLimits.now } : {}),
  });
  const reserveSend = (ownerId: string, units = 1): { refund: (units?: number) => void } => {
    const quota = sendLimiter.consume(ownerId, units);
    if (!quota.ok) throw new SendRateLimitError(quota.retryAfterSeconds, quota.window, quota.max);
    return quota;
  };
  // Separate, higher quota for mail the server sends on the owner's behalf (rule forwards and
  // auto-replies). Over quota the auto-send is dropped with a warning; inbound delivery is never failed.
  const systemSendLimiter = createSendRateLimiter({
    perHour: parseSendLimit(deps.systemSendLimits?.perHour ?? process.env['QUANTMAIL_SYSTEM_SEND_LIMIT_PER_HOUR'], 100),
    perDay: parseSendLimit(deps.systemSendLimits?.perDay ?? process.env['QUANTMAIL_SYSTEM_SEND_LIMIT_PER_DAY'], 500),
    ...(deps.systemSendLimits?.now ? { now: deps.systemSendLimits.now } : {}),
  });
  const reserveSystemSend = (ownerId: string, kind: 'auto-reply' | 'rule forward', units = 1) => {
    const quota = systemSendLimiter.consume(ownerId, units);
    if (quota.ok) return quota;
    console.warn(
      `[quant-mail] ${kind} dropped for owner ${ownerId}: system send limit reached (${quota.max} per ${quota.window}), retry in ${quota.retryAfterSeconds}s`,
    );
    return null;
  };

  // Blocked senders (Settings > Blocked) drop inbound mail at ingest; linked
  // external accounts send through their own transport instead of the platform relay.
  // Injected test doubles may not implement these hooks, so each is optional.
  if (typeof inbox.setIngestPolicy === 'function') {
    inbox.setIngestPolicy({ isBlocked: (ownerId, fromEmail) => userDataStore.isBlocked(ownerId, fromEmail) });
  }
  if (typeof inbox.setAccountSenderResolver === 'function' && typeof accountSync.resolveAccountSender === 'function') {
    inbox.setAccountSenderResolver((accountId, ownerId) => accountSync.resolveAccountSender(accountId, ownerId));
  }

  // Auto-reply (prefs.autoReply): at most one reply per sender per 4 days; never to
  // no-reply/mailer-daemon, mailing lists, auto-submitted mail, blocked senders or the owner.
  const AUTO_REPLY_SKIP_LOCAL = /^(?:no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|bounces?)$/i;
  // The People and rules routes are created further down; the ingest observer reaches
  // them through these late-bound slots so it never touches a const before its declaration.
  let isSavedContact: (ownerId: string, email: string) => boolean = () => false;
  let applyMailRules: (event: IngestObserverEvent) => void = () => undefined;
  let ingestCalendarInvites: (event: IngestObserverEvent) => void = () => undefined;
  if (typeof inbox.setIngestObserver === 'function') {
    inbox.setIngestObserver((event) => {
      const { message, headers, blockedBySender } = event;
      try {
        if (!blockedBySender) applyMailRules(event);
      } catch (error) {
        console.error(`[quant-mail] mail rules skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        if (!blockedBySender && message.folder !== 'SPAM' && message.folder !== 'TRASH') ingestCalendarInvites(event);
      } catch (error) {
        console.error(`[quant-mail] calendar invite skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        if (!blockedBySender && message.folder === 'INBOX' && !headers.quantmailForwarded) {
          const store = getPushTokenStore();
          if (store.countForAccount(message.ownerId) > 0) {
            const sender = message.from.name?.trim() || message.from.address;
            void notifyNewMail(store, message.ownerId, {
              threadId: message.threadId,
              sender,
              subject: message.subject || '(no subject)',
            }).catch((error: unknown) => {
              console.error(`[quant-mail] push notify failed: ${error instanceof Error ? error.message : String(error)}`);
            });
          }
        }
      } catch (error) {
        console.error(`[quant-mail] push notify skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        if (blockedBySender || message.folder === 'SPAM' || message.folder === 'TRASH') return;
        const prefs = userDataStore.getPrefs(message.ownerId);
        const ar = prefs.autoReply;
        if (!ar?.enabled) return;
        const nowMs = Date.now();
        if (ar.start && Date.parse(ar.start) > nowMs) return;
        if (ar.end && Date.parse(ar.end) <= nowMs) return;
        if (headers.listId || headers.listUnsubscribe) return;
        if (headers.autoSubmitted && headers.autoSubmitted.trim().toLowerCase() !== 'no') return;
        if (headers.precedence && /^(?:bulk|list|junk)$/i.test(headers.precedence.trim())) return;
        if (/^\s*automatic reply:/i.test(message.subject)) return;
        const sender = message.from.address.trim().toLowerCase();
        const [senderLocal, senderDomain] = sender.split('@');
        if (!senderLocal || !senderDomain || AUTO_REPLY_SKIP_LOCAL.test(senderLocal)) return;
        const owner = getUserById(message.ownerId);
        const selfAddresses = new Set<string>(
          [owner?.email, owner?.handle ? `${owner.handle}@${localMailDomains[0] ?? 'quantmail.in'}` : undefined]
            .filter((a): a is string => Boolean(a))
            .map((a) => a.toLowerCase()),
        );
        for (const account of accountSync.listAccounts(message.ownerId)) {
          const addr = (account as { emailAddress?: string; email?: string }).emailAddress ??
            (account as { email?: string }).email;
          if (addr) selfAddresses.add(addr.toLowerCase());
        }
        if (selfAddresses.has(sender)) return;
        const ownDomains = new Set([...selfAddresses].map((a) => a.split('@')[1] ?? '').filter(Boolean));
        const internal = ownDomains.has(senderDomain);
        let text = internal ? ar.internalMessage : ar.externalMessage;
        if (!internal) {
          if (ar.externalAudience === 'none') return;
          if (ar.externalAudience === 'contacts') {
            // A contact is a saved People contact or anyone the owner has sent mail to.
            const saved = isSavedContact(message.ownerId, sender);
            const mailedBefore =
              saved ||
              inbox.listThreads(message.ownerId).some((thread) =>
                thread.messages.some(
                  (m) =>
                    (m.folder === 'SENT' || selfAddresses.has(m.from.address.toLowerCase())) &&
                    [...m.to, ...m.cc].some((r) => r.address.toLowerCase() === sender),
                ),
              );
            if (!saved && !mailedBefore) return;
          }
        }
        if (!text?.trim()) text = ar.internalMessage || ar.externalMessage;
        if (!text?.trim()) return;
        // System quota first, so a dropped reply does not consume the one-reply-per-sender claim.
        const quota = reserveSystemSend(message.ownerId, 'auto-reply');
        if (!quota) return;
        if (!userDataStore.claimAutoReply(message.ownerId, sender)) {
          quota.refund();
          return;
        }
        let identity: { accountId: string; from: string };
        try {
          identity = resolveOutboundIdentity({ ownerId: message.ownerId, accountId: message.accountId });
        } catch (error) {
          quota.refund();
          throw error;
        }
        void inbox
          .queueOrSendEmail(
            {
              ownerId: message.ownerId,
              accountId: identity.accountId,
              from: identity.from,
              to: [sender],
              subject: `Automatic reply: ${message.subject || '(no subject)'}`,
              body: text,
              inReplyTo: message.messageId,
              references: [...message.references, message.messageId],
            },
            moxClient,
          )
          .catch((error: unknown) => {
            quota.refund();
            console.error(`[quant-mail] auto-reply failed: ${error instanceof Error ? error.message : String(error)}`);
          });
      } catch (error) {
        console.error(`[quant-mail] auto-reply skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // SQLite persistence: engine <-> row mapping, write-through hooks, boot hydration.
  // Persistence failures are logged and never thrown into the request path.
  // ---------------------------------------------------------------------------
  const logPersistError = (what: string, error: unknown): void => {
    console.error(`[quant-mail] persistence: ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
  };
  const PHISHING_VERDICTS: ReadonlyArray<PhishingScanReport['verdict']> = ['SAFE', 'SUSPICIOUS', 'PHISHING'];
  const toVerdict = (value: unknown): PhishingScanReport['verdict'] =>
    PHISHING_VERDICTS.includes(value as PhishingScanReport['verdict']) ? (value as PhishingScanReport['verdict']) : 'SAFE';
  const toFocus = (value: unknown): 'FOCUSED' | 'OTHER' => (value === 'OTHER' ? 'OTHER' : 'FOCUSED');
  const isPhishingReport = (value: unknown): value is PhishingScanReport =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as PhishingScanReport).riskScore === 'number' &&
    Array.isArray((value as PhishingScanReport).signals);
  const isClassification = (value: unknown): value is ClassificationResult =>
    typeof value === 'object' && value !== null && isValidMailCategory((value as ClassificationResult).category);

  const threadToRecord = (thread: MailThreadSummary, createdAt?: string): SqliteThreadRecord => ({
    threadId: thread.threadId,
    ownerId: thread.ownerId,
    accountIds: [...thread.accountIds],
    subject: thread.subject,
    snippet: thread.snippet,
    participants: [...thread.participants],
    primarySender: thread.primarySender,
    folder: thread.folder,
    previousFolder: thread.previousFolder ?? null,
    category: thread.category,
    focus: thread.focus,
    unread: thread.unread,
    flagged: thread.flagged,
    pinned: thread.pinned === true,
    importance: thread.importance ?? null,
    snoozedUntil: thread.snoozedUntil ?? null,
    highestPhishingRisk: thread.highestPhishingRiskScore,
    phishingVerdict: thread.phishingVerdict,
    messageCount: thread.messageCount,
    lastMessageAt: thread.lastMessageAt,
    createdAt: createdAt ?? thread.messages[0]?.createdAt ?? thread.lastMessageAt,
    updatedAt: new Date().toISOString(),
    labels: [...(thread.labels ?? [])],
  });

  const messageToRecord = (message: StoredMailMessage): SqliteMessageRecord => ({
    id: message.id,
    threadId: message.threadId,
    ownerId: message.ownerId,
    accountId: message.accountId,
    messageId: message.messageId,
    inReplyTo: message.inReplyTo ?? null,
    references: [...(message.references ?? [])],
    from: message.from?.address ?? '',
    fromName: message.from?.name ?? null,
    to: (message.to ?? []).map((a) => a.address),
    cc: (message.cc ?? []).map((a) => a.address),
    replyTo: (message.replyTo ?? []).map((a) => a.address),
    subject: message.subject,
    body: message.body,
    htmlBody: message.htmlBody ?? null,
    attachments: message.attachments ?? [],
    phishingSignals: message.phishing?.signals ?? [],
    phishing: message.phishing,
    classification: message.classification,
    providerMessageId: message.providerMessageId ?? null,
    removedAt: message.removedAt ?? null,
    folder: message.folder,
    category: message.category,
    focus: message.focus,
    unread: message.unread,
    sentAt: message.date,
    createdAt: message.createdAt,
    updatedAt: new Date().toISOString(),
  });

  const recordToMessage = (row: SqliteMessageRecord, thread: SqliteThreadRecord): StoredMailMessage => {
    const category: MailCategory = isValidMailCategory(row.category)
      ? row.category
      : isValidMailCategory(thread.category)
        ? thread.category
        : 'PRIMARY';
    const folder: MailFolder = isValidMailFolder(row.folder)
      ? row.folder
      : isValidMailFolder(thread.folder)
        ? thread.folder
        : 'INBOX';
    const focus = toFocus(row.focus ?? thread.focus);
    const signals = Array.isArray(row.phishingSignals) ? (row.phishingSignals as PhishingScanReport['signals']) : [];
    const phishing: PhishingScanReport = isPhishingReport(row.phishing)
      ? row.phishing
      : {
          riskScore: signals.length > 0 ? thread.highestPhishingRisk : 0,
          verdict: signals.length > 0 ? toVerdict(thread.phishingVerdict) : 'SAFE',
          signals,
          suspiciousLinks: [],
          scannedAt: row.createdAt,
        };
    const classification: ClassificationResult = isClassification(row.classification)
      ? row.classification
      : { category, focus, source: 'HEURISTIC', matchedRule: 'restored', confidence: 0.5 };
    const attachments =
      Array.isArray(row.attachments) && row.attachments.length > 0
        ? (row.attachments as StoredMailMessage['attachments'])
        : undefined;
    const toAddress = (address: string) => ({ address, raw: address });
    return {
      id: row.id,
      threadId: row.threadId,
      ownerId: row.ownerId,
      accountId: row.accountId,
      messageId: row.messageId,
      inReplyTo: row.inReplyTo ?? null,
      references: [...(row.references ?? [])],
      from: {
        address: row.from,
        ...(row.fromName ? { name: row.fromName } : {}),
        raw: row.fromName ? `${row.fromName} <${row.from}>` : row.from,
      },
      to: (row.to ?? []).map(toAddress),
      cc: (row.cc ?? []).map(toAddress),
      replyTo: (row.replyTo ?? []).map(toAddress),
      subject: row.subject,
      body: row.body,
      ...(row.htmlBody ? { htmlBody: row.htmlBody } : {}),
      ...(attachments ? { attachments } : {}),
      date: row.sentAt,
      folder,
      category,
      focus,
      classification,
      phishing,
      unread: row.unread ?? thread.unread,
      ...(row.providerMessageId ? { providerMessageId: row.providerMessageId } : {}),
      createdAt: row.createdAt,
    };
  };

  /** A sqlite thread row as a list item (no messages), for the sqlite-backed list responses. */
  const sqlThreadToListItem = (st: SqliteThreadRecord): MailThreadSummary => ({
    threadId: st.threadId,
    ownerId: st.ownerId,
    accountIds: st.accountIds,
    subject: st.subject,
    snippet: st.snippet,
    participants: st.participants,
    primarySender: st.primarySender,
    folder: st.folder as any,
    category: st.category as any,
    focus: st.focus as any,
    unread: Boolean(st.unread),
    flagged: Boolean(st.flagged),
    highestPhishingRiskScore: st.highestPhishingRisk,
    phishingVerdict: st.phishingVerdict as any,
    messageCount: st.messageCount,
    lastMessageAt: st.lastMessageAt,
    hasAttachments: st.hasAttachments === true,
    messages: [],
  });

  const recordToThread = (row: SqliteThreadRecord, messages: StoredMailMessage[]): MailThreadSummary => ({
    threadId: row.threadId,
    ownerId: row.ownerId,
    accountIds: [...(row.accountIds ?? [])],
    subject: row.subject,
    snippet: row.snippet,
    participants: [...(row.participants ?? [])],
    primarySender: row.primarySender,
    folder: isValidMailFolder(row.folder) ? row.folder : 'INBOX',
    ...(isValidMailFolder(row.previousFolder) ? { previousFolder: row.previousFolder } : {}),
    category: isValidMailCategory(row.category) ? row.category : 'PRIMARY',
    focus: toFocus(row.focus),
    unread: Boolean(row.unread),
    flagged: Boolean(row.flagged),
    pinned: Boolean(row.pinned),
    ...(row.importance === 'high' || row.importance === 'low' || row.importance === 'normal'
      ? { importance: row.importance }
      : {}),
    messageCount: row.messageCount,
    lastMessageAt: row.lastMessageAt,
    snoozedUntil: row.snoozedUntil ?? null,
    highestPhishingRiskScore: row.highestPhishingRisk,
    phishingVerdict: toVerdict(row.phishingVerdict),
    labels: [...(row.labels ?? [])],
    messages,
  });

  const draftToRecord = (draft: MailDraft): SqliteDraftRecord => ({
    draftId: draft.draftId,
    ownerId: draft.ownerId,
    accountId: draft.accountId,
    from: draft.from,
    to: [...draft.to],
    cc: [...draft.cc],
    bcc: [...draft.bcc],
    subject: draft.subject,
    body: draft.body,
    htmlBody: draft.htmlBody ?? null,
    inReplyTo: draft.inReplyTo ?? null,
    references: [...(draft.references ?? [])],
    threadId: draft.threadId ?? null,
    attachments: draft.attachments ?? [],
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
  });

  const recordToDraft = (row: SqliteDraftRecord): MailDraft => {
    const attachments =
      Array.isArray(row.attachments) && row.attachments.length > 0 ? (row.attachments as MailDraft['attachments']) : undefined;
    return {
      draftId: row.draftId,
      ownerId: row.ownerId,
      accountId: row.accountId,
      from: row.from,
      to: [...row.to],
      cc: [...row.cc],
      bcc: [...row.bcc],
      subject: row.subject,
      body: row.body,
      ...(row.htmlBody ? { htmlBody: row.htmlBody } : {}),
      ...(attachments ? { attachments } : {}),
      ...(row.inReplyTo ? { inReplyTo: row.inReplyTo } : {}),
      ...(row.references.length > 0 ? { references: [...row.references] } : {}),
      ...(row.threadId ? { threadId: row.threadId } : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  };

  const jobToRecord = (job: ScheduledSendJob): SqliteScheduledSendRecord => ({
    jobId: job.jobId,
    ownerId: job.ownerId,
    accountId: job.accountId,
    from: job.from,
    to: [...job.to],
    cc: [...job.cc],
    bcc: [...job.bcc],
    subject: job.subject,
    body: job.body,
    htmlBody: job.htmlBody ?? null,
    inReplyTo: job.inReplyTo ?? null,
    references: [...(job.references ?? [])],
    draftId: job.draftId ?? null,
    approvalGrantId: job.approvalGrantId ?? null,
    attachments: job.attachments ?? [],
    scheduledAt: job.scheduledAt,
    status: job.status,
    createdAt: job.createdAt,
    executedAt: job.executedAt ?? null,
    messageId: job.messageId ?? null,
    error: job.error ?? null,
  });

  const recordToJob = (row: SqliteScheduledSendRecord): ScheduledSendJob => {
    const attachments =
      Array.isArray(row.attachments) && row.attachments.length > 0
        ? (row.attachments as ScheduledSendJob['attachments'])
        : undefined;
    return {
      jobId: row.jobId,
      ownerId: row.ownerId,
      accountId: row.accountId,
      from: row.from,
      to: [...row.to],
      cc: [...row.cc],
      bcc: [...row.bcc],
      subject: row.subject,
      body: row.body,
      ...(row.htmlBody ? { htmlBody: row.htmlBody } : {}),
      ...(attachments ? { attachments } : {}),
      ...(row.inReplyTo ? { inReplyTo: row.inReplyTo } : {}),
      ...(row.references.length > 0 ? { references: [...row.references] } : {}),
      ...(row.draftId ? { draftId: row.draftId } : {}),
      ...(row.approvalGrantId ? { approvalGrantId: row.approvalGrantId } : {}),
      scheduledAt: row.scheduledAt,
      status: row.status,
      createdAt: row.createdAt,
      ...(row.executedAt ? { executedAt: row.executedAt } : {}),
      ...(row.messageId ? { messageId: row.messageId } : {}),
      ...(row.error ? { error: row.error } : {}),
    };
  };

  /** A successful link or cursor commit requires an acknowledged account write. */
  const persistAccount = (account: RedactedMailAccount): void => {
    if (!sqliteStore) return;
    const durable = vaultKey && isOAuthMailbox(account.provider) && account.hasCredentials && account.status !== 'DISCONNECTED';
    try {
      sqliteStore.upsertAccount({
        accountId: account.accountId,
        ownerId: account.ownerId,
        provider: account.provider,
        email: account.email,
        displayName: account.displayName,
        encryptedCredentials: durable
          ? accountSync.exportEncryptedEnvelope(account.accountId, account.ownerId)
          : account.credentialVault.fingerprint,
        aliases: account.aliases,
        status: account.status,
        syncCursor: durable
          ? accountSync.exportStoredCursor(account.accountId, account.ownerId)
          : publicMailAccount(account).syncCursor,
        createdAt: account.createdAt,
        updatedAt: account.updatedAt,
      });
    } catch {
      throw new MultiAccountSyncError('ACCOUNT_SAVE_FAILED', 'Could not save mailbox', 500);
    }
  };
  accountSync.setAccountPersistence(persistAccount);

  /** Writes a provider removal's tombstone to SQLite; throws on failure so the sync pass retries. */
  const persistRemoval = (ownerId: string, accountId: string, providerMessageId: string): void => {
    if (!sqliteStore) return;
    sqliteStore.markMessageRemovedByProviderId(ownerId, accountId, providerMessageId, new Date().toISOString());
  };

  /**
   * Re-writes thread summary rows for a removal: the in-memory thread already reflects the
   * removal (count/unread), so this heals a summary row left stale by a prior failed pass.
   * Looks the thread up by provider id in storage, because the removed copy is no longer
   * in the in-memory thread. Throws on failure so the sync pass retries instead of
   * advancing the cursor.
   */
  const repairRemovalThreads = (ownerId: string, accountId: string, providerMessageId: string): void => {
    if (!sqliteStore || !ownerId.trim() || !accountId.trim() || !providerMessageId.trim()) return;
    const rows = sqliteStore.db
      .prepare(
        'SELECT DISTINCT thread_id FROM messages WHERE owner_id = ? AND account_id = ? AND provider_message_id = ?',
      )
      .all(ownerId, accountId, providerMessageId) as Array<{ thread_id?: unknown }>;
    for (const row of rows) {
      const threadId = typeof row.thread_id === 'string' ? row.thread_id : '';
      if (!threadId) continue;
      const thread = inbox.getThread(threadId, ownerId);
      if (!thread) continue;
      const existing = sqliteStore.getThread(threadId);
      sqliteStore.upsertThread(threadToRecord(thread, existing?.createdAt));
    }
  };

  const accountImports = new AccountSyncCoordinator(accountSync, inbox, ({ thread, message }) => {
    if (!sqliteStore) return;
    try {
      // The normal write-through hook is best effort and dedup does not invoke it at all.
      // Check both rows and repair missing writes before acknowledging this message.
      let saved = sqliteStore.getThread(thread.threadId);
      if (saved && saved.ownerId !== message.ownerId) throw new Error();
      if (!saved || saved.messageCount !== thread.messageCount || !saved.accountIds.includes(message.accountId)) {
        sqliteStore.upsertThread(threadToRecord(thread, saved?.createdAt));
        saved = sqliteStore.getThread(thread.threadId);
      }
      let copy = sqliteStore.getMessage(message.id);
      if (!copy) {
        sqliteStore.upsertMessage(messageToRecord(message));
        copy = sqliteStore.getMessage(message.id);
      }
      if (saved?.ownerId !== message.ownerId || saved.messageCount !== thread.messageCount ||
          !saved.accountIds.includes(message.accountId) || copy?.ownerId !== message.ownerId ||
          copy.threadId !== thread.threadId || copy.accountId !== message.accountId || copy.messageId !== message.messageId) {
        throw new Error();
      }
    } catch {
      throw new MultiAccountSyncError('IMPORT_SAVE_FAILED', 'Could not save imported message', 500);
    }
  }, persistRemoval, repairRemovalThreads);

  /** Re-registers a persisted account row in the sync engine (same accountId). */
  const restoreAccountFromRecord = (row: SqliteAccountRecord): RedactedMailAccount =>
    accountSync.restoreAccount({
      accountId: row.accountId,
      ownerId: row.ownerId,
      provider: row.provider as MailProviderType,
      oauthEnvelope: vaultKey ? row.encryptedCredentials : undefined,
      syncCursor: vaultKey ? row.syncCursor : undefined,
      email: row.email,
      displayName: row.displayName,
      aliases: Array.isArray(row.aliases) ? (row.aliases as MailAlias[]) : [],
      status: row.status,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });

  /** Loads a sqlite-persisted thread into the inbox engine, propagating DB errors. */
  const ensureThreadLoadedStrict = (ownerId: string | undefined, threadId: string): void => {
    if (!sqliteStore || !ownerId || !threadId) return;
    if (inbox.getThread(threadId)) return;
    const row = sqliteStore.getThread(threadId);
    if (!row || row.ownerId !== ownerId) return;
    const messages = sqliteStore.listMessagesByThread(threadId).map((m) => recordToMessage(m, row));
    inbox.restoreThread(recordToThread(row, messages), messages, { removedOnly: sqliteStore.hasOnlyRemovedMessages(threadId) });
  };

  /** Loads a sqlite-persisted thread into the inbox engine when it is not in memory yet. */
  const ensureThreadLoaded = (ownerId: string | undefined, threadId: string): void => {
    try {
      ensureThreadLoadedStrict(ownerId, threadId);
    } catch (error) {
      logPersistError(`load thread ${threadId}`, error);
    }
  };

  if (sqliteStore) {
    const store = sqliteStore;
    inbox.setThreadPersistenceHooks({
      onThreadChanged: (thread, messages) => {
        try {
          const existing = store.getThread(thread.threadId);
          store.upsertThread(threadToRecord(thread, existing?.createdAt));
          // A thread new to sqlite gets all its messages; otherwise only the changed ones.
          for (const message of existing ? (messages ?? []) : thread.messages) {
            store.upsertMessage(messageToRecord(message));
          }
        } catch (error) {
          logPersistError(`thread ${thread.threadId}`, error);
        }
      },
      onThreadDeleted: (threadId) => {
        try {
          store.deleteThread(threadId);
        } catch (error) {
          logPersistError(`delete thread ${threadId}`, error);
        }
      },
      onDraftChanged: (draft) => {
        try {
          store.upsertDraft(draftToRecord(draft));
        } catch (error) {
          logPersistError(`draft ${draft.draftId}`, error);
        }
      },
      onDraftDeleted: (draftId) => {
        try {
          store.deleteDraft(draftId);
        } catch (error) {
          logPersistError(`delete draft ${draftId}`, error);
        }
      },
      onScheduledSendChanged: (job) => {
        try {
          store.upsertScheduledSend(jobToRecord(job));
        } catch (error) {
          logPersistError(`scheduled send ${job.jobId}`, error);
        }
      },
    });

    // Boot hydration: accounts first (mail routing needs them), then threads, drafts, scheduled sends.
    const counts = { accounts: 0, threads: 0, drafts: 0, scheduledSends: 0, failed: 0 };
    try {
      for (const row of store.listAllAccounts()) {
        try {
          restoreAccountFromRecord(row);
          counts.accounts += 1;
        } catch (error) {
          counts.failed += 1;
          logPersistError(`restore account ${row.accountId}`, error);
        }
      }
    } catch (error) {
      logPersistError('list accounts', error);
    }
    try {
      for (const row of store.listAllThreads()) {
        if (inbox.getThread(row.threadId)) continue;
        try {
          const messages = store.listMessagesByThread(row.threadId).map((m) => recordToMessage(m, row));
          inbox.restoreThread(recordToThread(row, messages), messages, { removedOnly: store.hasOnlyRemovedMessages(row.threadId) });
          counts.threads += 1;
        } catch (error) {
          counts.failed += 1;
          logPersistError(`restore thread ${row.threadId}`, error);
        }
      }
    } catch (error) {
      logPersistError('list threads', error);
    }
    try {
      for (const row of store.listAllDrafts()) {
        if (inbox.getDraft(row.draftId)) continue;
        try {
          inbox.restoreDraft(recordToDraft(row));
          counts.drafts += 1;
        } catch (error) {
          counts.failed += 1;
          logPersistError(`restore draft ${row.draftId}`, error);
        }
      }
    } catch (error) {
      logPersistError('list drafts', error);
    }
    try {
      const known = new Set(inbox.listScheduledSends().map((job) => job.jobId));
      for (const row of store.listAllScheduledSends()) {
        if (known.has(row.jobId)) continue;
        try {
          inbox.restoreScheduledSend(recordToJob(row));
          counts.scheduledSends += 1;
        } catch (error) {
          counts.failed += 1;
          logPersistError(`restore scheduled send ${row.jobId}`, error);
        }
      }
    } catch (error) {
      logPersistError('list scheduled sends', error);
    }
    if (counts.accounts + counts.threads + counts.drafts + counts.scheduledSends + counts.failed > 0) {
      console.log(
        `[quant-mail] restored from sqlite: ${counts.accounts} accounts, ${counts.threads} threads, ${counts.drafts} drafts, ${counts.scheduledSends} scheduled sends (${counts.failed} failed)`,
      );
    }
  }

  /**
   * Finds the mailbox account for a local recipient. Falls back to the sqlite account rows
   * (re-registering them) and, for a real user with no account row, provisions their
   * platform mailbox — so delivery never fails just because the process restarted.
   */
  const ensureLocalMailbox = (
    ownerId: string,
    recipient: string,
    user: SqliteUserRecord | null,
  ): RedactedMailAccount | undefined => {
    const email = recipient.toLowerCase();
    const live = accountSync.listAccounts(ownerId);
    const liveMatch = live.find((a) => a.email.toLowerCase() === email) ?? live[0];
    if (liveMatch) return liveMatch;
    if (!sqliteStore) return undefined;
    try {
      let rows = sqliteStore.listAccounts(ownerId);
      if (rows.length === 0) {
        // Only restore a row that belongs to the recipient. Any caller can register an
        // account under its own owner with any email, so an email match alone must never
        // route someone else's mail into that account.
        const allowedOwners = new Set([ownerId, ...(user ? [user.id] : [])]);
        rows = sqliteStore
          .listAllAccounts()
          .filter((r) => r.email.toLowerCase() === email && allowedOwners.has(r.ownerId));
      }
      const row = rows.find((r) => r.email.toLowerCase() === email) ?? rows[0];
      if (row) return restoreAccountFromRecord(row);
      if (user && email === `${user.handle.toLowerCase()}@quantmail.in`) {
        const account = accountSync.connectAccount({
          ownerId: user.id,
          provider: 'QUANT_MOX',
          email,
          displayName: user.displayName,
          credentials: { moxApiKey: `qm_mox_${randomUUID()}` },
        });
        persistAccount(account);
        console.log(`[quant-mail] provisioned missing mailbox for ${email}`);
        return account;
      }
    } catch (error) {
      logPersistError(`mailbox lookup for ${email}`, error);
    }
    return undefined;
  };
  /**
   * Resolves the mailbox an inbound Mox delivery is addressed to. Mox does not send an owner or
   * account id; Meta.RcptTo is the envelope recipient, so the server-side account row is the only
   * authority for who may receive the message. Body owner fields are never consulted.
   */
  const findAccountForRecipient = (recipient: string): RedactedMailAccount | undefined => {
    const email = recipient.trim().toLowerCase();
    if (!email) return undefined;
    const live = accountSync.listAccounts().find((account) => account.email.toLowerCase() === email);
    if (live) return live;
    if (sqliteStore) {
      try {
        const row = sqliteStore.listAllAccounts().find((account) => account.email.toLowerCase() === email);
        if (row) return restoreAccountFromRecord(row);
      } catch (error) {
        logPersistError(`recipient lookup for ${email}`, error);
      }
    }
    return undefined;
  };
  const approvalGrants = deps.approvalGrants ?? new ApprovalGrantStore();
  // Trim where read: a trailing newline from an env file must not change the key, and a
  // whitespace-only value counts as not configured (fail closed).
  const moxWebhookSecret = (deps.moxWebhookSecret ?? process.env['MOX_WEBHOOK_SECRET'])?.trim() || undefined;
  const moxWebhookBearerToken =
    (deps.moxWebhookBearerToken ?? process.env['MOX_WEBHOOK_BEARER_TOKEN'])?.trim() || undefined;
  // One verifier (and replay cache) for every signed webhook route, so a captured
  // signature cannot be replayed against the same or a different route.
  const moxWebhookVerifier = createMoxWebhookRequestVerifier({ secret: moxWebhookSecret });
  // Mox itself does not sign webhooks: its IncomingWebhook/OutgoingWebhook config only adds a
  // static Authorization header. So the Mox webhook routes accept either the HMAC signature
  // (x-mox-signature + x-mox-timestamp, keyed with MOX_WEBHOOK_SECRET, replay-checked) or
  // `Authorization: Bearer <MOX_WEBHOOK_BEARER_TOKEN>`. The bearer token is never an HMAC key.
  // A request that carries a signature is always held to the HMAC check.
  const verifyMoxWebhookRequest = (rawBuf: Buffer, req: IncomingMessage): MoxWebhookRequestVerification => {
    if (!moxWebhookSecret && !moxWebhookBearerToken) return { valid: false, reason: 'WEBHOOK_SECRET_NOT_CONFIGURED' };
    const authorization = req.headers['authorization'];
    if (req.headers['x-mox-signature'] === undefined && authorization) {
      // Only the HMAC secret is configured here, so the bearer path is disabled.
      if (!moxWebhookBearerToken) return { valid: false, reason: 'NO_GATEWAY_AUTH_CONFIGURED' };
      const gateway = verifyMoxWebhookGatewayAuth(authorization, { bearerToken: moxWebhookBearerToken });
      return gateway.valid ? { valid: true } : { valid: false, reason: gateway.reason };
    }
    // Bearer-only deployments: an unsigned request with no Authorization header is missing
    // credentials, not a server misconfiguration.
    if (!moxWebhookSecret && req.headers['x-mox-signature'] === undefined) {
      return { valid: false, reason: 'MISSING_AUTHORIZATION' };
    }
    return moxWebhookVerifier.verify(rawBuf, req.headers);
  };
  // Replay protection for the bearer path. A static bearer token has no per-request nonce, so a
  // captured request could be re-sent forever. Mox sends no delivery id header we can rely on, so
  // the replay key is derived from the payload (see bearerReplayKey) and claimed in
  // WebhookReplayCache: in sqlite when a database is configured (survives a restart; assumes one
  // server process per SQLite file), otherwise in process memory. Keys are kept 24 h. This only
  // stops identical re-delivery: a token holder can still send new content, which is why the
  // token must stay secret (and why MOX_WEBHOOK_IP_ALLOWLIST exists).
  const bearerReplayCache = new WebhookReplayCache({ db: sqliteStore?.db });
  // Optional allowlist for the Mox webhook routes: comma-separated exact IP addresses. Unset or
  // empty means off. The client address is resolved like the handle-check limiter does (socket
  // peer, or the last X-Forwarded-For hop only when the peer is loopback; never CF-Connecting-IP).
  const moxWebhookIpAllowlist = new Set(
    (deps.moxWebhookIpAllowlist ?? process.env['MOX_WEBHOOK_IP_ALLOWLIST'] ?? '')
      .split(',')
      .map((ip) => normalizeClientIp(ip))
      .filter(Boolean),
  );
  // The inbound replay key is derived from the real Mox envelope/payload, not from caller-supplied
  // owner fields: the route ignores the body's owner and maps Meta.RcptTo to a mailbox instead.
  const bearerReplayKey = (route: string, rawBuf: Buffer): string => {
    const bodyHash = createHash('sha256').update(rawBuf).digest('hex');
    if (route === 'inbound') {
      // A Mox retry carries the same recipient, Message-ID, sender and content. Including all of
      // them keeps distinct deliveries of the same Message-ID from collapsing into one replay.
      try {
        const parsed = parseMoxIncomingWebhook(rawBuf);
        const recipient = parsed.Meta.RcptTo.trim().toLowerCase();
        const messageId = extractMessageIds(parsed.MessageID || undefined)[0];
        const sender = parsed.From[0]?.Address ?? '';
        if (recipient && messageId) {
          const contentHash = mailContentHash(parsed.Subject, parsed.Text);
          return JSON.stringify(['inbound', recipient, sender.toLowerCase(), messageId, contentHash]);
        }
      } catch {
        // Not a Mox payload: fall through to the body hash; the route rejects it later.
      }
    }
    // Outgoing delivery events (and inbound bodies without a Message-ID): Mox re-sends the stored
    // payload byte for byte, while distinct events (e.g. repeated "delayed" attempts) differ in
    // WebhookQueued/Error, so the whole-body hash never merges two real events.
    return JSON.stringify([route, bodyHash]);
  };
  type MoxWebhookClaim =
    | { valid: true; replayed: false; inProgress: false; complete: () => void; release: () => void }
    | { valid: true; replayed: true }
    | { valid: true; replayed: false; inProgress: true }
    | { valid: false; reason: string | undefined };
  const noopClaim = { complete: () => {}, release: () => {} };
  /**
   * Checks the optional IP allowlist, verifies a Mox webhook and, on the bearer path, claims it
   * against replay. A replay is authenticated but already handled: the caller answers 200 so Mox
   * stops retrying. A copy that arrives while the first is still being processed gets 409, so Mox
   * retries it later. The caller must call complete() after processing, or release() on failure
   * so the Mox retry is accepted.
   */
  const verifyAndClaimMoxWebhook = (route: string, rawBuf: Buffer, req: IncomingMessage): MoxWebhookClaim => {
    if (moxWebhookIpAllowlist.size > 0 && !moxWebhookIpAllowlist.has(normalizeClientIp(resolveClientIp(req)))) {
      return { valid: false, reason: 'WEBHOOK_IP_NOT_ALLOWED' };
    }
    const verification = verifyMoxWebhookRequest(rawBuf, req);
    if (!verification.valid) return { valid: false, reason: verification.reason };
    // Signed requests are already replay-checked by moxWebhookVerifier.
    if (req.headers['x-mox-signature'] !== undefined) {
      return { valid: true, replayed: false, inProgress: false, ...noopClaim };
    }
    const claim = bearerReplayCache.claim(bearerReplayKey(route, rawBuf));
    if (claim.kind === 'replay') return { valid: true, replayed: true };
    if (claim.kind === 'in_progress') return { valid: true, replayed: false, inProgress: true };
    return { valid: true, replayed: false, inProgress: false, complete: claim.complete, release: claim.release };
  };
  const idempotency = new IdempotencyStore({ db: sqliteStore?.db });
  /**
   * Runs a send under an optional Idempotency-Key. A matching retry gets the stored response
   * (with `Idempotent-Replayed: true`) and does not send again. A send that fails before
   * recording progress stores nothing; one that recorded progress (batch items already sent)
   * resumes from it on retry, so those items are not sent twice.
   */
  const runIdempotentSend = async (
    res: ServerResponse,
    params: { ownerId: string; route: string; key: string | undefined; body: unknown },
    send: (ctx: { priorProgress: unknown[]; recordProgress: (progress: unknown[]) => void }) => Promise<{
      statusCode: number;
      body: unknown;
    }>,
  ): Promise<void> => {
    if (!params.key) {
      const result = await send({ priorProgress: [], recordProgress: () => {} });
      sendJson(res, result.statusCode, result.body);
      return;
    }
    const claim = idempotency.begin(params.ownerId, params.route, params.key, hashIdempotentRequest(params.body));
    if (claim.kind === 'replay') {
      if (claim.response.stored === false) {
        // The first response was over the storage cap: report the outcome without re-sending.
        sendJson(
          res,
          claim.response.statusCode,
          {
            replayed: true,
            responseStored: false,
            message: 'This request already succeeded; its response was too large to store for replay',
          },
          { 'idempotent-replayed': 'true' },
        );
        return;
      }
      sendJson(res, claim.response.statusCode, claim.response.body, { 'idempotent-replayed': 'true' });
      return;
    }
    let result: { statusCode: number; body: unknown };
    try {
      result = await send({ priorProgress: claim.priorProgress, recordProgress: claim.recordProgress });
    } catch (error) {
      claim.release();
      throw error;
    }
    if (result.statusCode >= 200 && result.statusCode < 300) claim.complete(result);
    else claim.release();
    sendJson(res, result.statusCode, result.body);
  };
  const rejectWebhook = (res: ServerResponse, reason: string | undefined): void => {
    if (reason === 'WEBHOOK_IP_NOT_ALLOWED') {
      sendJson(res, 403, {
        error: { code: 'WEBHOOK_IP_NOT_ALLOWED', message: 'This client address may not call the Mox webhook' },
      });
      return;
    }
    if (reason === 'WEBHOOK_SECRET_NOT_CONFIGURED') {
      sendJson(res, 401, {
        error: {
          code: 'WEBHOOK_SECRET_NOT_CONFIGURED',
          message: 'Mox webhook secret is not configured on this server instance',
        },
      });
      return;
    }
    sendJson(res, 401, {
      error: {
        code: 'INVALID_WEBHOOK_SIGNATURE',
        reason,
        message:
          'Webhook verification failed (send x-mox-signature with x-mox-timestamp, or Authorization: Bearer <webhook bearer token>)',
      },
    });
  };
  const authSecret = deps.authSecret ?? process.env['QUANTMAIL_AUTH_SECRET'];
  if (!authSecret && !warnedMissingAuthSecret) {
    warnedMissingAuthSecret = true;
    console.warn(
      '[quant-mail] QUANTMAIL_AUTH_SECRET is not set; using a random per-process signing secret (sessions end on restart).',
    );
  }
  const jwtSecret = authSecret ?? PROCESS_AUTH_SECRET;
  // Fixed-window limiter for the unauthenticated handle-availability probe (limits handle enumeration).
  const HANDLE_CHECK_LIMIT = 120;
  const HANDLE_CHECK_WINDOW_MS = 60_000;
  const handleCheckWindows = new Map<string, { windowStart: number; count: number }>();
  const allowHandleCheck = (clientKey: string): boolean => {
    const now = Date.now();
    if (handleCheckWindows.size > 10_000) {
      for (const [key, entry] of handleCheckWindows) {
        if (now - entry.windowStart >= HANDLE_CHECK_WINDOW_MS) handleCheckWindows.delete(key);
      }
    }
    const entry = handleCheckWindows.get(clientKey);
    if (!entry || now - entry.windowStart >= HANDLE_CHECK_WINDOW_MS) {
      handleCheckWindows.set(clientKey, { windowStart: now, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= HANDLE_CHECK_LIMIT;
  };
  // In production the socket peer is the local reverse proxy, so every caller would share one
  // window. Only then use the last X-Forwarded-For hop, which is the address the proxy itself
  // saw. CF-Connecting-IP is not used: the origin is reachable directly, so a client could forge it.
  const handleCheckClientKey = (req: IncomingMessage): string => resolveClientIp(req);
  // Generic fixed-window limiter for the unauthenticated signup endpoints. State is per process
  // and is lost on restart.
  const createFixedWindowLimiter = (limit: number, windowMs: number) => {
    const windows = new Map<string, { windowStart: number; count: number }>();
    return (key: string): boolean => {
      const now = Date.now();
      if (windows.size > 10_000) {
        for (const [k, entry] of windows) {
          if (now - entry.windowStart >= windowMs) windows.delete(k);
        }
      }
      const entry = windows.get(key);
      if (!entry || now - entry.windowStart >= windowMs) {
        windows.set(key, { windowStart: now, count: 1 });
        return true;
      }
      entry.count += 1;
      return entry.count <= limit;
    };
  };
  const allowSignupStartForEmail = createFixedWindowLimiter(5, 60 * 60_000);
  const allowSignupStartForClient = createFixedWindowLimiter(30, 10 * 60_000);
  const allowSignupVerifyForClient = createFixedWindowLimiter(60, 10 * 60_000);
  // Failed OTP guesses per email. Reset when a new code is issued or a code verifies. Together
  // with the 5-per-hour start limit this caps guessing at about 25 attempts per hour per email.
  const OTP_MAX_FAILED_ATTEMPTS = 5;
  const otpFailedAttempts = new Map<string, number>();
  const requireAuth = deps.requireAuth ?? process.env['NODE_ENV'] === 'production';
  // Sender-address ownership is only meaningful when callers cannot pick their own ownerId.
  // Without a secret or requireAuth (local dev), any caller may act as any owner anyway.
  const authEnforced = requireAuth || Boolean(authSecret);
  const developerApi =
    deps.developerApi ??
    new DeveloperApiEngine({
      sqliteStore,
      // Unsubscribe signing: QUANTMAIL_UNSUBSCRIBE_SECRET, then the auth secret, then the
      // engine's own per-process random value. Never the session-signing fallback.
      authSecret: process.env['QUANTMAIL_UNSUBSCRIBE_SECRET'] ?? authSecret,
    });

  const templates = developerApi.getTemplateEngine();
  // User templates (compose snippets) are owner-scoped and persisted with the other user data.
  templates.setStore(userDataStore.templateStore());
  if (typeof (templates as any).renderTemplate !== 'function') {
    // Server-side mail (signup OTP, welcome) renders system templates only: no owner is passed.
    (templates as any).renderTemplate = (templateId: string, vars: Record<string, unknown>) =>
      templates.render(templateId, vars);
  }

  interface InMemoryVerification {
    id: string;
    email: string;
    code: string;
    verificationToken: string | null;
    expiresAt: string;
    used: number;
    createdAt: string;
  }

  const inMemoryUsers = new Map<string, SqliteUserRecord>();
  const inMemoryVerifications: InMemoryVerification[] = [];

  const isHandleAvailable = (handle: string): boolean => {
    const norm = handle.trim().replace(/^@/, '').toLowerCase();
    if (!norm) return false;
    const RESERVED = new Set([
      'admin',
      'administrator',
      'support',
      'root',
      'quant',
      'quantmail',
      'system',
      'postmaster',
      'abuse',
      'security',
      'founder',
      'help',
      'api',
      'mail',
      'noreply',
      'no-reply',
    ]);
    // Handles share a namespace with owner ids in ownerId parameters, so id-shaped handles are refused.
    if (RESERVED.has(norm) || /^usr_/.test(norm)) {
      return false;
    }
    if (sqliteStore) {
      return sqliteStore.isHandleAvailable(handle);
    }
    for (const u of inMemoryUsers.values()) {
      if (u.handle.toLowerCase() === norm) return false;
    }
    return true;
  };

  const resolveOwnerId = (rawOwnerId: string | undefined): string | undefined => {
    if (!rawOwnerId) return rawOwnerId;
    const trimmed = rawOwnerId.trim();
    if (!trimmed) return undefined;
    // An exact user id always wins over a handle, so a handle that looks like someone's id
    // can never redirect their owner scope to another user.
    if (sqliteStore) {
      try {
        const byId = sqliteStore.getUserById(trimmed);
        if (byId) return byId.id;
      } catch {
        // Fall through
      }
    }
    if (inMemoryUsers.has(trimmed)) return trimmed;
    if (sqliteStore) {
      try {
        const byHandle = sqliteStore.getUserByHandle(trimmed);
        if (byHandle) return byHandle.id;
      } catch {
        // Fall through
      }
    }
    const lower = trimmed.toLowerCase();
    for (const u of inMemoryUsers.values()) {
      if (u.handle.toLowerCase() === lower) return u.id;
    }
    return trimmed;
  };

  const storeVerification = (email: string, code: string, expiresAt: string): string => {
    const normEmail = email.trim().toLowerCase();
    const trimmedCode = code.trim();
    if (sqliteStore) {
      return sqliteStore.createVerification(normEmail, trimmedCode, expiresAt);
    }
    const id = `ver_${randomUUID()}`;
    inMemoryVerifications.push({
      id,
      email: normEmail,
      code: trimmedCode,
      verificationToken: null,
      expiresAt,
      used: 0,
      createdAt: new Date().toISOString(),
    });
    return id;
  };

  const verifyCode = (email: string, code: string): string | null => {
    if (sqliteStore) {
      return sqliteStore.verifyCode(email, code);
    }
    const norm = email.trim().toLowerCase();
    const trimmed = code.trim();
    for (let i = inMemoryVerifications.length - 1; i >= 0; i--) {
      const v = inMemoryVerifications[i]!;
      if (v.email === norm && v.code === trimmed && v.used === 0) {
        if (Date.parse(v.expiresAt) > Date.now()) {
          const token = randomUUID();
          v.verificationToken = token;
          return token;
        }
      }
    }
    return null;
  };

  const consumeVerificationToken = (token: string): string | null => {
    if (sqliteStore) {
      return sqliteStore.consumeVerificationToken(token);
    }
    const trimmed = token.trim();
    for (const v of inMemoryVerifications) {
      if (v.verificationToken === trimmed && v.used === 0) {
        if (Date.parse(v.expiresAt) > Date.now()) {
          v.used = 1;
          return v.email;
        }
        return null;
      }
    }
    return null;
  };

  const getUserById = (id: string): SqliteUserRecord | null => {
    if (sqliteStore) {
      const u = sqliteStore.getUserById(id);
      if (u) return u;
    }
    return inMemoryUsers.get(id) ?? null;
  };

  const getUserByEmail = (email: string): SqliteUserRecord | null => {
    if (sqliteStore) {
      const u = sqliteStore.getUserByEmail(email);
      if (u) return u;
    }
    const norm = email.trim().toLowerCase();
    for (const u of inMemoryUsers.values()) {
      if (u.email.toLowerCase() === norm) return u;
    }
    return null;
  };

  const getUserByHandle = (handle: string): SqliteUserRecord | null => {
    const clean = handle.trim().replace(/^@/, '').toLowerCase();
    if (sqliteStore) {
      const u = sqliteStore.getUserByHandle(clean);
      if (u) return u;
    }
    for (const u of inMemoryUsers.values()) {
      if (u.handle.toLowerCase() === clean) return u;
    }
    return null;
  };

  /** Look up a user by email or handle, the same way for /v1/auth/login and Quant ID. */
  const findUserByIdentifier = (identifier: string): SqliteUserRecord | null => {
    let user: SqliteUserRecord | null = null;
    if (identifier.includes('@') && !identifier.startsWith('@')) {
      user = getUserByEmail(identifier);
      if (!user && identifier.endsWith('@quantmail.in')) {
        user = getUserByHandle(identifier.replace('@quantmail.in', ''));
      }
    } else {
      user = getUserByHandle(identifier);
      if (!user) {
        user = getUserByEmail(identifier);
      }
    }
    return user;
  };

  const createUser = (user: SqliteUserRecord): SqliteUserRecord => {
    let created = user;
    if (sqliteStore) {
      created = sqliteStore.createUser(user);
    }
    inMemoryUsers.set(created.id, created);
    requestSenderSync();
    return created;
  };

  /** Bare lowercase address from `a@b` or `Name <a@b>`; undefined when there is no '@'. */
  const bareAddress = (value: string | undefined): string | undefined => {
    if (!value) return undefined;
    const angle = /<([^<>]+)>\s*$/.exec(value);
    const address = (angle ? angle[1]! : value).trim().toLowerCase();
    return address.includes('@') ? address : undefined;
  };

  const isLocalMailDomain = (domain: string): boolean => localMailDomains.includes(domain.toLowerCase());

  /**
   * True when ownerId may use `email` as a sender address: a platform-domain address whose
   * local part is the owner's handle, or an address on a domain the owner verified through DNS.
   */
  const ownsSenderAddress = (ownerId: string, email: string): boolean => {
    const address = bareAddress(email);
    if (!address) return false;
    const at = address.lastIndexOf('@');
    const local = address.slice(0, at);
    const domain = address.slice(at + 1);
    if (isLocalMailDomain(domain)) {
      const user = getUserById(ownerId);
      if (user) return user.handle.toLowerCase() === local;
      // Legacy owners without a user row own only the mailbox named after their id, and only
      // while no registered user holds that handle.
      return local === ownerId.toLowerCase() && !getUserByHandle(local);
    }
    return developerApi.isVerifiedDomainOwner(ownerId, domain);
  };

  const resolveOutboundIdentity = (params: {
    ownerId: string;
    accountId?: string;
    from?: string;
    replyToHeaders?: string[];
  }): { accountId: string; from: string } => {
    const ownerAccounts = accountSync.listAccounts(params.ownerId);
    if (ownerAccounts.length > 0) {
      const resolved = accountSync.resolveSenderIdentity({
        ownerId: params.ownerId,
        accountId: params.accountId,
        requestedFrom: params.from,
        replyToHeaders: params.replyToHeaders,
      });
      // Account rows persisted before ownership checks existed may still claim another
      // user's platform mailbox; never send as one.
      const resolvedDomain = resolved.email.slice(resolved.email.lastIndexOf('@') + 1);
      if (authEnforced && isLocalMailDomain(resolvedDomain) && !ownsSenderAddress(params.ownerId, resolved.email)) {
        throw new QuantMailServerError(
          'UNAUTHORIZED_FROM_ALIAS',
          `Sender address '${resolved.email}' is not owned by this account`,
          403,
        );
      }
      return {
        accountId: resolved.accountId,
        from: resolved.formattedFrom,
      };
    }

    if (!params.from?.trim()) {
      throw new QuantMailServerError(
        'MISSING_SENDER',
        'Either connect a mail account for ownerId or provide an explicit "from" address',
        400,
      );
    }

    // No connected account: the platform relay would send as any address given here.
    if (authEnforced && !ownsSenderAddress(params.ownerId, params.from)) {
      throw new QuantMailServerError(
        'UNAUTHORIZED_FROM_ALIAS',
        `Sender address '${params.from.trim()}' is not owned by this account`,
        403,
      );
    }

    return {
      accountId: params.accountId?.trim() || 'default-mox',
      from: params.from.trim(),
    };
  };

  const authSecurity = createAuthSecurity({
    store: authSecurityStore,
    secret: jwtSecret,
    getUserById,
    getUserByEmail,
    getUserByHandle,
    setPassword: async (userId, newPassword) => {
      const newHash = await hashPasswordAsync(newPassword);
      if (sqliteStore) sqliteStore.updateUserPassword(userId, newHash);
      const cached = inMemoryUsers.get(userId);
      if (cached) cached.passwordHash = newHash;
    },
    // getQuantIdHandler is declared below; this only runs while serving a request.
    prepareExternalRevocation: async () => {
      const load = getQuantIdHandler();
      if (!load) return () => {};
      const handler = await load;
      return (userId) => {
        handler.revokeAccount(userId);
      };
    },
    onSignedIn: async (userId, method, req, res) => {
      const load = getQuantIdHandler();
      if (!load) return;
      try {
        const handler = await load;
        // A reset proves the mailbox only; with two-factor on, Quant ID must still ask for it.
        if (method === 'password_reset' && handler.isTotpEnabled(userId)) return;
        await handler.establishSsoSession(userId, req, res);
      } catch (error) {
        console.error('[quant-id] failed to establish SSO cookie', error instanceof Error ? error.name : 'unknown');
      }
    },
    issueLogin: (user) => {
      const token = createSessionToken(user, jwtSecret);
      const full = getUserById(user.id) ?? user;
      return { token, body: { token, user: sanitizeUser(full), accounts: accountSync.listAccounts(user.id) } };
    },
    sendMail: (message) => moxClient.sendMessage(message),
    mailFrom: process.env['QUANTMAIL_OTP_FROM'] ?? 'QuantMail <no-reply@quantmail.in>',
    clientKey: handleCheckClientKey,
    readBody: async (req, maxBytes) => parseJsonBuffer<unknown>(await readRawBody(req, maxBytes)),
    sendJson,
    sendNoContent: (res) => res.writeHead(204, SECURITY_HEADERS).end(),
    webauthn: {
      origins: parseOriginList(process.env['QUANTMAIL_WEBAUTHN_ORIGINS']),
      ...(process.env['QUANTMAIL_WEBAUTHN_RP_ID']?.trim() ? { rpId: process.env['QUANTMAIL_WEBAUTHN_RP_ID'].trim() } : {}),
      allowLocalhost: process.env['NODE_ENV'] !== 'production',
    },
  });

  const mailUiHtml = renderQuantMailHtml();

  // Background Scheduler interval (15s)
  const timer = setInterval(async () => {
    try {
      inbox.processDueSnoozes();
      await inbox.processDueScheduledSends(new Date(), moxClient);
      await developerApi.processWebhookRetries();
    } catch {
      // Non-blocking timer error suppression
    }
  }, 15_000);
  timer.unref();

  const USER_DATA_PATH = /^\/v1\/(labels|views|prefs|blocked-senders|feedback|announcements|push\/devices|referrals|support\/messages|support\/chat)(\/|$)/;
  const isUserDataPath = (p: string): boolean => USER_DATA_PATH.test(p);

  // Domain engines (calendar, people, files). Each owns its SQLite file next to the mail DB.
  const domainDataDir = process.env['QUANTMAIL_DATA_DIR'];
  /** Loads every sqlite-persisted thread of an owner into the inbox, propagating DB errors. */
  const ensureOwnerLoadedStrict = (ownerId: string): void => {
    if (!sqliteStore || !ownerId) return;
    const pageSize = 1_000;
    const maxPages = 50;
    for (let page = 0; page < maxPages; page += 1) {
      const rows = sqliteStore.listThreads({ ownerId, limit: pageSize, offset: page * pageSize });
      for (const row of rows) ensureThreadLoadedStrict(ownerId, row.threadId);
      if (rows.length < pageSize) break;
    }
  };

  /** Loads every sqlite-persisted thread of an owner into the inbox (files listing needs them all). */
  const ensureOwnerLoaded = (ownerId: string): void => {
    if (!sqliteStore || !ownerId) return;
    try {
      ensureOwnerLoadedStrict(ownerId);
    } catch (error) {
      logPersistError(`load threads for ${ownerId}`, error);
    }
  };
  /** Mails a calendar invite, update or cancellation (with the .ics attached) through the normal send queue. */
  const sendCalendarMail = async (...[ownerId, kind, event, ics, recipients]: Parameters<CalendarNotifier>) => {
    const title = event.title || '(No title)';
    const prefix = kind === 'cancel' ? 'Canceled: ' : kind === 'update' ? 'Updated invitation: ' : 'Invitation: ';
    const when = `${new Date(event.start).toUTCString()} - ${new Date(event.end).toUTCString()}`;
    const lines = [
      kind === 'cancel' ? `This event has been canceled: ${title}` : `You are invited to: ${title}`,
      `When: ${when}${event.timeZone ? ` (${event.timeZone})` : ''}`,
      event.location ? `Where: ${event.location}` : '',
      event.onlineMeetingUrl ? `Join QuantMail Meet: ${event.onlineMeetingUrl}` : '',
      event.description ? `\n${event.description}` : '',
    ].filter(Boolean);
    const organizerEmail = event.organizer?.email?.includes('@') ? event.organizer.email : undefined;
    const identity = resolveOutboundIdentity({ ownerId, from: organizerEmail });
    await inbox.queueOrSendEmail(
        {
          ownerId,
          accountId: identity.accountId,
          from: identity.from,
          to: recipients,
          subject: `${prefix}${title}`,
          body: lines.join('\n'),
          attachments: [
            {
              filename: kind === 'cancel' ? 'cancel.ics' : 'invite.ics',
              contentType: `text/calendar; method=${kind === 'cancel' ? 'CANCEL' : 'REQUEST'}; charset=utf-8`,
              contentBase64: Buffer.from(ics, 'utf8').toString('base64'),
            },
          ],
        },
        moxClient,
      );
  };
  const calendarNotifier: CalendarNotifier = (...args) => {
    void sendCalendarMail(...args).catch((error: unknown) => {
      console.error(`[quant-mail] calendar ${args[1]} mail failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  const calendarRoutes = createCalendarRoutes({
    dbPath: domainDbPath('calendar.sqlite', dbPath, domainDataDir, join, dirname),
    notifier: calendarNotifier,
    // iTIP REPLY (accept/decline) mails to the organizer; a throw or rejection means replySent:false.
    sendMail: async (ownerId, message) => {
      const identity = resolveOutboundIdentity({ ownerId, from: message.fromEmail });
      await inbox.queueOrSendEmail(
        {
          ownerId,
          accountId: identity.accountId,
          from: identity.from,
          to: message.to,
          subject: message.subject,
          body: message.body,
          attachments: [
            {
              filename: message.filename,
              contentType: message.contentType,
              contentBase64: Buffer.from(message.ics, 'utf8').toString('base64'),
            },
          ],
        },
        moxClient,
      );
    },
    resolveIdentity: (ownerId) => {
      const user = getUserById(ownerId);
      const emails = new Set<string>();
      if (user?.email) emails.add(user.email.toLowerCase());
      for (const account of accountSync.listAccounts(ownerId)) emails.add(account.email.toLowerCase());
      if (!user && emails.size === 0) return null;
      return { emails: [...emails], handle: user?.handle, displayName: user?.displayName };
    },
  });
  // Inbound invitations, updates, cancellations and replies (text/calendar parts) update the calendar.
  ingestCalendarInvites = (event) => {
    const { message } = event;
    for (const attachment of message.attachments ?? []) {
      const isCalendar =
        /^text\/calendar\b/i.test(attachment.contentType) || /\.ics$/i.test(attachment.filename);
      if (!isCalendar || !attachment.contentBase64) continue;
      const ics = Buffer.from(attachment.contentBase64, 'base64').toString('utf8');
      calendarRoutes.ingestInvite(message.ownerId, ics, {
        fromEmail: message.from.address,
        toEmails: [...message.to, ...message.cc].map((a) => a.address),
      });
    }
  };
  const peopleRoutes = createPeopleRoutes({
    dbPath: domainDbPath('people.sqlite', dbPath, domainDataDir, join, dirname),
    frequentContacts: (ownerId, q, limit) => {
      ensureOwnerLoaded(ownerId);
      const selfAddresses = accountSync.listAccounts(ownerId).map((account) => account.email);
      return inbox
        .listContacts(ownerId, { q, limit, selfAddresses })
        .map((c) => ({ name: c.name ?? '', email: c.email, count: c.count, lastContactedAt: c.lastContactedAt }));
    },
  });
  const filesRoutes = createFilesRoutes({ inbox, ensureOwnerLoaded });
  isSavedContact = (ownerId, email) =>
    peopleRoutes.searchSaved(ownerId, email, 50).some((c) => c.email.toLowerCase() === email);
  const rulesRoutes = createMailRulesRoutes({
    dbPath: domainDbPath('mail-rules.sqlite', dbPath, domainDataDir, join, dirname),
    inbox,
    forward: async (input) => {
      // Counted per recipient. Over quota the forward is dropped (logged); the inbound message is unaffected.
      const quota = reserveSystemSend(input.ownerId, 'rule forward', Math.max(1, input.to.length));
      if (!quota) return;
      try {
        const identity = resolveOutboundIdentity({ ownerId: input.ownerId });
        await inbox.queueOrSendEmail({ ...input, accountId: identity.accountId, from: identity.from }, moxClient);
      } catch (error) {
        quota.refund();
        throw error;
      }
    },
    selfAddresses: (ownerId) => {
      const out = accountSync.listAccounts(ownerId).map((account) => account.email.toLowerCase());
      const user = getUserById(ownerId);
      if (user?.email) out.push(user.email.toLowerCase());
      return out;
    },
    resolveLabelName: (ownerId, labelId) => userDataStore.listLabels(ownerId).find((label) => label.id === labelId)?.name,
    ensureOwnerLoaded,
  });
  applyMailRules = rulesRoutes.applyToIngest;
  const searchRoutes = createSearchRoutes({
    inbox,
    ensureOwnerLoaded,
    calendarDbPath: domainDbPath('calendar.sqlite', dbPath, domainDataDir, join, dirname),
    peopleDbPath: domainDbPath('people.sqlite', dbPath, domainDataDir, join, dirname),
  });
  const driveRoutes = registerDriveRoutes({
    mailDbPath: dbPath,
    dataDir: domainDataDir,
    resolveUserIdByEmail: (email) => getUserByEmail(email)?.id ?? null,
  });
  const davRoutes = createDavRoutes({
    calendarDbPath: domainDbPath('calendar.sqlite', dbPath, domainDataDir, join, dirname),
    peopleDbPath: domainDbPath('people.sqlite', dbPath, domainDataDir, join, dirname),
    davDbPath: domainDbPath('dav.sqlite', dbPath, domainDataDir, join, dirname),
    trustProxy: process.env['QUANTMAIL_TRUST_PROXY'] === 'true',
    requireTls: process.env['NODE_ENV'] === 'production' && process.env['QUANTMAIL_DAV_ALLOW_HTTP'] !== 'true',
    authenticate: createAppPasswordAuthenticator({
      verifyApiKey: (token) => developerApi.verifyApiKey(token),
      resolveOwner: (ownerId) => {
        const user = getUserById(ownerId);
        const aliases = accountSync.listAccounts(ownerId).map((a) => a.email.toLowerCase());
        if (!user && aliases.length === 0) return null;
        return {
          ownerId,
          email: user?.email ?? aliases[0] ?? ownerId,
          ...(user?.handle ? { handle: user.handle } : {}),
          ...(user?.displayName ? { displayName: user.displayName } : {}),
          aliases,
        };
      },
    }),
  });
  /**
   * POST /v1/calendar/events. The signed-in user's own save invites attendees. An agent (API key or
   * x-quant-mcp-caller) cannot add attendees without a calendar_create_event grant for this exact body.
   * Idempotency-Key replays are answered before the grant is checked, because the first call used it.
   */
  const createCalendarEventRoute = async (ctx: RouteContext, isAgentCall: boolean): Promise<void> => {
    const body = await ctx.readJson();
    const ownerId = ctx.ownerId;
    const key = normalizeIdempotencyKey(ctx.req.headers['idempotency-key'], body['idempotencyKey']);
    await runIdempotentSend(ctx.res, { ownerId, route: 'POST /v1/calendar/events', key, body }, async () => {
      const grantId = typeof body['approvalGrantId'] === 'string' ? body['approvalGrantId'] : undefined;
      const attendees = body['attendees'];
      const hasAttendees = Array.isArray(attendees) && attendees.length > 0;
      let approvedGrantId: string | undefined;
      if (body['approvalGrantId'] !== undefined || (isAgentCall && hasAttendees)) {
        const check = approvalGrants.verifyGrant(grantId, 'calendar_create_event', ownerId, body);
        const reason = !check.valid
          ? check.reason
          : approvalGrants.consumeGrant(check.grant.approvalGrantId)
            ? undefined
            : 'GRANT_ALREADY_USED';
        if (reason || !check.valid) {
          return {
            statusCode: 403,
            body: {
              error: {
                code: 'APPROVAL_REQUIRED',
                reason,
                message: `Inviting attendees failed closed (${reason}): the user must approve this exact event.`,
              },
            },
          };
        }
        approvedGrantId = check.grant.approvalGrantId;
      }

      let response: { statusCode: number; body: unknown } = { statusCode: 500, body: null };
      try {
        await calendarRoutes.handle({
          ...ctx,
          readJson: async () => body,
          sendJson: (statusCode, payload) => {
            response = { statusCode, body: payload };
          },
          onEventCreated: async ({ calendarOwnerId, event, ics, recipients }) => {
            if (approvedGrantId) {
              try {
                // As for updates, the calendar's owner is the organizer and sends it.
                await sendCalendarMail(calendarOwnerId, 'request', event, ics, recipients);
                return { invitation: { sent: true, recipients } };
              } catch (error) {
                // The event is saved; report the mail failure so the caller does not create it twice.
                console.error(`[quant-mail] calendar request mail failed: ${error instanceof Error ? error.message : String(error)}`);
                return { invitation: { sent: false, recipients } };
              }
            }
            // The signed-in user's own save invites as before. An agent without a grant mails nobody.
            if (!isAgentCall) calendarNotifier(calendarOwnerId, 'request', event, ics, recipients);
            return {};
          },
        });
      } catch (error) {
        if (approvedGrantId) approvalGrants.releaseGrant(approvedGrantId);
        throw error;
      }
      return response;
    });
  };
  const domainRoutes: DomainRoutes[] = [calendarRoutes, peopleRoutes, filesRoutes, rulesRoutes, searchRoutes, driveRoutes];
  const DOMAIN_PATH = /^\/v1\/(calendar|people|files|search|drive|mail\/rules)(\/|$)/;

  const readJsonObject = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const body = parseJsonBuffer<unknown>(await readRawBody(req));
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new QuantMailServerError('INVALID_BODY', 'Request body must be a JSON object', 400);
    }
    return body as Record<string, unknown>;
  };

  const decodeSegment = (segment: string | undefined): string => {
    try {
      return decodeURIComponent(segment ?? '');
    } catch {
      throw new QuantMailServerError('INVALID_PATH', 'Malformed URL path segment', 400);
    }
  };

  /** Returns true when the request was handled; false falls through to the 404 handler. */
  const handleUserDataRoute = async (
    method: string,
    pathname: string,
    ownerId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> => {
    // Labels
    if (pathname === '/v1/labels') {
      if (method === 'GET') {
        const labels = userDataStore.listLabels(ownerId);
        sendJson(res, 200, { labels, total: labels.length });
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonObject(req);
        const label = userDataStore.createLabel(
          ownerId,
          body as { name: string; color?: string | null; parentId?: string | null; favorite?: boolean },
        );
        sendJson(res, 201, { label });
        return true;
      }
      return false;
    }
    const labelMatch = /^\/v1\/labels\/([^/]+)$/.exec(pathname);
    if (labelMatch) {
      const id = decodeSegment(labelMatch[1]);
      if (method === 'PATCH') {
        const body = await readJsonObject(req);
        const label = userDataStore.updateLabel(
          ownerId,
          id,
          body as { name?: string; color?: string | null; parentId?: string | null; favorite?: boolean },
        );
        sendJson(res, 200, { label });
        return true;
      }
      if (method === 'DELETE') {
        if (!userDataStore.deleteLabel(ownerId, id)) {
          sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'label not found' } });
          return true;
        }
        sendJson(res, 200, { ok: true, id });
        return true;
      }
      return false;
    }

    // Saved views
    if (pathname === '/v1/views') {
      if (method === 'GET') {
        const views = userDataStore.listViews(ownerId);
        sendJson(res, 200, { views, total: views.length });
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonObject(req);
        const view = userDataStore.createView(
          ownerId,
          body as { name: string; icon?: string | null; filters: ViewFilters },
        );
        sendJson(res, 201, { view });
        return true;
      }
      return false;
    }
    const viewMatch = /^\/v1\/views\/([^/]+)$/.exec(pathname);
    if (viewMatch) {
      const id = decodeSegment(viewMatch[1]);
      if (method === 'PATCH') {
        const body = await readJsonObject(req);
        const view = userDataStore.updateView(
          ownerId,
          id,
          body as { name?: string; icon?: string | null; filters?: ViewFilters },
        );
        sendJson(res, 200, { view });
        return true;
      }
      if (method === 'DELETE') {
        if (!userDataStore.deleteView(ownerId, id)) {
          sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'view not found' } });
          return true;
        }
        sendJson(res, 200, { ok: true, id });
        return true;
      }
      return false;
    }

    // Preferences
    if (pathname === '/v1/prefs') {
      if (method === 'GET') {
        sendJson(res, 200, { prefs: userDataStore.getPrefs(ownerId) });
        return true;
      }
      if (method === 'PUT') {
        const body = await readJsonObject(req);
        // Accept either the prefs object itself or { prefs: {...} }.
        const nested = body['prefs'];
        const partial =
          Object.keys(body).length === 1 && nested !== null && typeof nested === 'object' && !Array.isArray(nested)
            ? nested
            : body;
        const prefs = userDataStore.putPrefs(ownerId, partial as Partial<UserPrefs>);
        sendJson(res, 200, { prefs });
        return true;
      }
      return false;
    }

    // Blocked senders
    if (pathname === '/v1/blocked-senders') {
      if (method === 'GET') {
        const blockedSenders = userDataStore.listBlockedSenders(ownerId);
        sendJson(res, 200, { blockedSenders, total: blockedSenders.length });
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonObject(req);
        const blocked = userDataStore.addBlockedSender(ownerId, body['email'] as string);
        sendJson(res, 201, { blockedSender: blocked });
        return true;
      }
      return false;
    }
    const blockedMatch = /^\/v1\/blocked-senders\/([^/]+)$/.exec(pathname);
    if (blockedMatch && method === 'DELETE') {
      const email = decodeSegment(blockedMatch[1]);
      const removed = userDataStore.removeBlockedSender(ownerId, email);
      if (!removed) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'blocked sender not found' } });
        return true;
      }
      sendJson(res, 200, { ok: true, email: email.trim().toLowerCase() });
      return true;
    }

    // Feedback
    if (pathname === '/v1/feedback' && method === 'POST') {
      const body = await readJsonObject(req);
      const feedback = userDataStore.addFeedback(ownerId, {
        kind: (body['kind'] ?? body['category']) as string,
        message: body['message'] as string,
        rating: body['rating'] as number | null | undefined,
      });
      sendJson(res, 201, { feedback });
      return true;
    }

    // Announcements
    if (pathname === '/v1/announcements' && method === 'GET') {
      const announcements = userDataStore.listAnnouncements(ownerId);
      sendJson(res, 200, {
        announcements,
        total: announcements.length,
        unseen: announcements.filter((a) => !a.seen).length,
      });
      return true;
    }
    // `/dismiss` is the name the mobile client uses; it means the same as `/seen`.
    const seenMatch = /^\/v1\/announcements\/([^/]+)\/(?:seen|dismiss)$/.exec(pathname);
    if (seenMatch && method === 'POST') {
      const id = decodeSegment(seenMatch[1]);
      userDataStore.markAnnouncementSeen(ownerId, id);
      sendJson(res, 200, { ok: true, id });
      return true;
    }

    // Push devices
    if (pathname === '/v1/push/devices' && method === 'POST') {
      const body = await readJsonObject(req);
      const device = userDataStore.registerDevice(ownerId, {
        token: body['token'] as string,
        platform: body['platform'] as DevicePlatform,
      });
      sendJson(res, 201, { device });
      return true;
    }
    const deviceMatch = /^\/v1\/push\/devices\/([^/]+)$/.exec(pathname);
    if (deviceMatch && method === 'DELETE') {
      const token = decodeSegment(deviceMatch[1]);
      if (!userDataStore.unregisterDevice(ownerId, token)) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'device not found' } });
        return true;
      }
      sendJson(res, 200, { ok: true });
      return true;
    }

    // Referrals
    if (pathname === '/v1/referrals' && method === 'GET') {
      sendJson(res, 200, { referral: userDataStore.getReferral(ownerId) });
      return true;
    }

    // Support chat (clients can only post as the user)
    if (pathname === '/v1/support/messages') {
      if (method === 'GET') {
        const messages = userDataStore.listSupportMessages(ownerId);
        sendJson(res, 200, { messages, total: messages.length });
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonObject(req);
        const message = userDataStore.addSupportMessage(ownerId, {
          body: (body['body'] ?? body['message']) as string,
          from: 'user',
        });
        sendJson(res, 201, { message });
        return true;
      }
    }
    // Mobile "Ask support": stores the question in the same support thread.
    // There is no live agent behind it, so the reply says so plainly.
    if (pathname === '/v1/support/chat' && method === 'POST') {
      const body = await readJsonObject(req);
      const message = userDataStore.addSupportMessage(ownerId, {
        body: (body['message'] ?? body['body']) as string,
        from: 'user',
      });
      sendJson(res, 201, {
        message,
        reply: 'Thanks, our team got your message and will reply to you by email.',
      });
      return true;
    }

    return false;
  };

  // Quant ID (OIDC at /oidc). Loaded on the first /oidc request so oidc-provider is never
  // imported while the flag is off. A failed load is not cached; the next request retries.
  const toQuantIdAccount = (user: SqliteUserRecord): QuantIdAccount => ({
    id: user.id,
    email: user.email,
    handle: user.handle,
    displayName: user.displayName,
  });
  let quantIdHandlerPromise: Promise<QuantIdHandler> | null = null;
  const getQuantIdHandler = (): Promise<QuantIdHandler> | null => {
    if (!quantIdConfig) return null;
    if (!quantIdHandlerPromise) {
      const config = quantIdConfig;
      quantIdHandlerPromise = import('./quant-id/index.js')
        .then((mod) =>
          mod.createQuantIdHandler(config, {
            async authenticate(identifier, password) {
              const user = findUserByIdentifier(identifier.trim());
              const ok = await verifyPasswordAsync(password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
              return user && ok ? toQuantIdAccount(user) : null;
            },
            accountIdFor(identifier) {
              return findUserByIdentifier(identifier.trim())?.id ?? null;
            },
            findAccount(id) {
              const user = getUserById(id);
              return user ? toQuantIdAccount(user) : null;
            },
            createPasskeyLoginOptions(req, issuerOrigin) {
              const result = authSecurity.createPasskeyLoginOptions(req, issuerOrigin);
              if (!result.ok) {
                return {
                  ok: false,
                  status: result.status,
                  message: result.message,
                  ...(result.retryAfterSeconds !== undefined ? { retryAfterSeconds: result.retryAfterSeconds } : {}),
                };
              }
              return { ok: true, challengeId: result.data.challengeId, publicKey: result.data.publicKey };
            },
            verifyPasskeyLogin(req, challengeId, credential, issuerOrigin) {
              const result = authSecurity.verifyPasskeyLogin(req, challengeId, credential, issuerOrigin);
              if (!result.ok) {
                return {
                  ok: false,
                  status: result.status,
                  message: result.message,
                  ...(result.retryAfterSeconds !== undefined ? { retryAfterSeconds: result.retryAfterSeconds } : {}),
                };
              }
              const user = getUserById(result.user.id);
              if (!user) return { ok: false, status: 401, message: "We couldn't sign you in with that passkey" };
              return { ok: true, account: toQuantIdAccount(user) };
            },
            groupsForAccount(accountId) {
              const user = getUserById(accountId);
              if (!user) return [];
              return quantIdAdminEmails.has(user.email.trim().toLowerCase()) ? ['quant-admins'] : [];
            },
            avatarInfo(accountId) {
              try {
                const stored = readAvatar(config.dataDir, accountId);
                return stored ? { rev: stored.rev, hasAvatar: true } : null;
              } catch {
                return null;
              }
            },
            updatedAtForAccount(accountId) {
              const user = getUserById(accountId);
              if (!user) return undefined;
              const updated = Date.parse(user.updatedAt);
              return Number.isFinite(updated) ? updated : undefined;
            },
            updateDisplayName(accountId, displayName) {
              const name = displayName.trim();
              if (name.length < 1 || name.length > 80) {
                return { ok: false, message: 'Use 1–80 characters for your display name' };
              }
              const user = getUserById(accountId);
              if (!user) return { ok: false, message: 'Account not found' };
              if (sqliteStore && !sqliteStore.updateUserDisplayName(accountId, name)) {
                return { ok: false, message: 'Account not found' };
              }
              const cached = inMemoryUsers.get(accountId);
              if (cached) {
                cached.displayName = name;
                cached.updatedAt = new Date().toISOString();
              }
              return { ok: true };
            },
            async changePassword(accountId, currentPassword, newPassword) {
              if (typeof currentPassword !== 'string' || !currentPassword) {
                return { ok: false, message: 'Current password is required' };
              }
              if (typeof newPassword !== 'string' || newPassword.length < 8) {
                return { ok: false, message: 'Use at least 8 characters for the new password' };
              }
              if (newPassword.length > 1024) {
                return { ok: false, message: 'The new password is too long' };
              }
              const user = getUserById(accountId);
              if (!user) return { ok: false, message: 'Account not found' };
              const ok = await verifyPasswordAsync(currentPassword, user.passwordHash);
              if (!ok) return { ok: false, message: 'Current password is incorrect' };
              const newHash = await hashPasswordAsync(newPassword);
              if (sqliteStore) sqliteStore.updateUserPassword(accountId, newHash);
              const cached = inMemoryUsers.get(accountId);
              if (cached) {
                cached.passwordHash = newHash;
                cached.updatedAt = new Date().toISOString();
              }
              return { ok: true };
            },
            listPasskeys(accountId) {
              try {
                return authSecurityStore.listPasskeys(accountId).map((passkey) => ({
                  id: passkey.id,
                  name: passkey.name,
                  createdAt: unixSecondsToMs(passkey.createdAt),
                  lastUsedAt: passkey.lastUsedAt == null ? null : unixSecondsToMs(passkey.lastUsedAt),
                }));
              } catch {
                return [];
              }
            },
            renamePasskey(accountId, credentialId, name) {
              const clean = name.trim();
              if (!clean || clean.length > 64) return false;
              try {
                return Boolean(authSecurityStore.renamePasskey(accountId, credentialId, clean));
              } catch {
                return false;
              }
            },
            deletePasskey(accountId, credentialId) {
              try {
                return authSecurityStore.deletePasskey(accountId, credentialId);
              } catch {
                return false;
              }
            },
            listPortalActivity(accountId) {
              try {
                return listPortalActivity(config.dataDir, accountId, 20);
              } catch {
                return [];
              }
            },
            listBrowserSessions(accountId) {
              const t = Math.floor(Date.now() / 1000);
              try {
                return authSecurityStore.listActiveSessions(accountId, t).map((session) => ({
                  id: session.id,
                  label: describeUserAgent(session.userAgent) ?? session.clientLabel ?? 'Unknown device',
                  createdAt: unixSecondsToMs(session.createdAt),
                  lastSeenAt: unixSecondsToMs(session.lastSeenAt),
                  kind: 'browser' as const,
                  current: false,
                }));
              } catch {
                return [];
              }
            },
            revokeBrowserSession(accountId, sessionId) {
              try {
                return authSecurityStore.revokeSession(accountId, sessionId, Math.floor(Date.now() / 1000));
              } catch {
                return false;
              }
            },
            revokeAllAuthSessions(accountId) {
              const t = Math.floor(Date.now() / 1000);
              authSecurityStore.setSessionsValidAfter(accountId, t);
              authSecurityStore.revokeAllSessions(accountId, t);
            },
          }),
        )
        .catch((error: unknown) => {
          quantIdHandlerPromise = null;
          throw error;
        });
    }
    return quantIdHandlerPromise;
  };

  /** Fails closed: without Quant ID, or when it cannot be loaded, no access token is accepted. */
  const verifyOAuthToken =
    deps.verifyOAuthToken ??
    (async (token: string): Promise<OAuthApiAccess | null> => {
      const load = getQuantIdHandler();
      if (!load) return null;
      try {
        const handler = (await load) as QuantIdHandler & {
          verifyApiAccessToken?: NonNullable<QuantMailServerDeps['verifyOAuthToken']>;
        };
        return (await handler.verifyApiAccessToken?.(token)) ?? null;
      } catch (error) {
        console.error('[quant-id] access token check failed', error instanceof Error ? error.name : 'unknown');
        return null;
      }
    });

  /** Best-effort: set the signed cross-subdomain `qid_sso` cookie on a successful QuantMail login. */
  const establishQuantIdSso = async (accountId: string, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const load = getQuantIdHandler();
    if (!load) return;
    try {
      const handler = await load;
      await handler.establishSsoSession(accountId, req, res);
    } catch (error) {
      console.error('[quant-id] failed to establish SSO cookie', error instanceof Error ? error.name : 'unknown');
    }
  };

  /** Best-effort: mark the account signed out of this browser when its QuantMail session ends. */
  const clearQuantIdSso = async (accountId: string, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const load = getQuantIdHandler();
    if (!load) return;
    try {
      const handler = await load;
      handler.signOutBrowser(accountId, req, res);
      handler.clearSsoSession(req, res);
    } catch (error) {
      console.error('[quant-id] failed to clear SSO cookie', error instanceof Error ? error.name : 'unknown');
    }
  };

  const aiAssistant = createAiMailAssistant();
  const accountOAuth = new AccountOAuthManager({ fetchImpl: deps.accountFetch });
  const linkMailbox = (request: ConnectAccountRequest): RedactedMailAccount => {
    const account = accountSync.linkAccount(request, localMailDomains);
    accountOAuth.invalidate(account.ownerId, account.provider);
    accountImports.invalidate(account.ownerId, account.accountId);
    return account;
  };
  const addressOf = (entry: { name?: string; address: string }): string => {
    const name = entry.name?.trim();
    return name ? `${name} <${entry.address}>` : entry.address;
  };
  /** Owner-scoped thread loader for /v1/ai/* (null when missing or owned by someone else). */
  const loadAiThread = (ownerId: string, threadId: string) => {
    if (!ownerId || !threadId) return null;
    ensureOwnerLoaded(ownerId);
    ensureThreadLoaded(ownerId, threadId);
    const thread = inbox.getThread(threadId, ownerId);
    if (!thread) return null;
    return {
      subject: thread.subject,
      participants: thread.participants,
      messages: thread.messages.map((message) => ({
        from: addressOf(message.from),
        to: (message.to ?? []).map(addressOf),
        date: message.date,
        subject: message.subject,
        body: message.body,
      })),
    };
  };
  /** Owner-scoped workspace adapter powering deterministic Quanty tools and approval-gated cleanup. */
  const quantyWorkspaceAdapter: QuantyWorkspaceAdapter = {
    listThreads(ownerId, filters) {
      ensureOwnerLoadedStrict(ownerId);
      return inbox.listThreads({ ...filters, ownerId });
    },
    countThreads(ownerId, filters) {
      ensureOwnerLoadedStrict(ownerId);
      return inbox.countThreads(ownerId, filters);
    },
    listEvents(ownerId, range) {
      return calendarRoutes.listEvents(ownerId, { start: range.start, end: range.end }).map((ev) => ({
        id: ev.id,
        calendarId: ev.calendarId,
        title: ev.title,
        start: ev.occurrenceStart,
        end: ev.occurrenceEnd,
        ...(ev.location ? { location: ev.location } : {}),
      }));
    },
    getThreadState(ownerId, threadId) {
      ensureThreadLoadedStrict(ownerId, threadId);
      return inbox.getThread(threadId, ownerId);
    },
    archiveThread(ownerId, threadId) {
      ensureThreadLoadedStrict(ownerId, threadId);
      const updated = inbox.updateThreadState(ownerId, threadId, { folder: 'ARCHIVE' });
      if (!updated || updated.folder !== 'ARCHIVE') return false;
      if (sqliteStore) {
        const persisted = sqliteStore.getThread(threadId);
        if (!persisted || persisted.ownerId !== ownerId || persisted.folder !== 'ARCHIVE') return false;
      }
      return true;
    },
    searchContacts(ownerId, q, limit) {
      return peopleRoutes.listContacts(ownerId, { q, limit }).contacts.map((c) => {
        const primaryEmail = c.emails[0]?.address;
        return {
          id: c.id,
          displayName: c.displayName || primaryEmail || 'Contact',
          ...(primaryEmail ? { email: primaryEmail } : {}),
        };
      });
    },
    searchFiles(ownerId, q, limit) {
      ensureOwnerLoadedStrict(ownerId);
      return filesRoutes.listFiles(ownerId, { q, limit }).files.map((f) => ({
        id: f.id,
        filename: f.filename,
        kind: f.kind,
        contentType: f.contentType,
        sizeBytes: f.sizeBytes,
        threadId: f.threadId,
        hasContent: f.hasContent,
      }));
    },
    getCalendarTimeZone(ownerId) {
      return userDataStore.getPrefs(ownerId).calendar?.timeZone ?? null;
    },
    ownsAccount(ownerId, accountId) {
      return Boolean(accountSync.getAccount(accountId, ownerId));
    },
  };
  const quantyWorkspaceTools = createQuantyWorkspaceTools(quantyWorkspaceAdapter);

  /** Owner-scoped live workspace snapshot for conversational POST /v1/ai/chat. */
  const loadAiWorkspaceContext = (
    ownerId: string,
    activeThreadId?: string,
    module?: string,
    accountId?: string,
  ): QuantyChatWorkspaceContext => {
    ensureOwnerLoaded(ownerId);
    const scopedAccountId =
      accountId && accountSync.getAccount(accountId, ownerId) ? accountId : undefined;
    let loadedActive: ReturnType<typeof loadAiThread> = null;
    if (activeThreadId) {
      ensureThreadLoaded(ownerId, activeThreadId);
      const ownedThread = inbox.getThread(activeThreadId, ownerId);
      if (ownedThread && (!scopedAccountId || ownedThread.accountIds.includes(scopedAccountId))) {
        loadedActive = loadAiThread(ownerId, activeThreadId);
      }
    }
    const recentThreads = inbox
      .listThreads({
        ownerId,
        folder: 'INBOX',
        ...(scopedAccountId ? { accountId: scopedAccountId } : {}),
        limit: 12,
      })
      .map((t) => ({
        threadId: t.threadId,
        subject: t.subject,
        primarySender: t.primarySender,
        unread: t.unread,
        lastMessageAt: t.lastMessageAt,
        snippet: t.snippet,
        hasAttachments: Boolean(t.hasAttachments),
      }));
    const nowMs = Date.now();
    let upcomingEvents: QuantyChatWorkspaceContext['upcomingEvents'] = [];
    try {
      const evs = calendarRoutes.listEvents(ownerId, {
        start: new Date(nowMs).toISOString(),
        end: new Date(nowMs + 7 * 86_400_000).toISOString(),
      });
      upcomingEvents = evs.slice(0, 10).map((ev) => ({
        id: ev.id,
        ...(ev.calendarId ? { calendarId: ev.calendarId } : {}),
        title: ev.title,
        start: ev.occurrenceStart,
        end: ev.occurrenceEnd,
        ...(ev.location ? { location: ev.location } : {}),
      }));
    } catch {
      upcomingEvents = [];
    }
    let recentFiles: QuantyChatWorkspaceContext['recentFiles'] = [];
    try {
      const fileOut = filesRoutes.listFiles(ownerId, { limit: 8 });
      recentFiles = fileOut.files.map((f) => ({
        id: f.id,
        filename: f.filename,
        kind: f.kind,
        contentType: f.contentType,
        hasContent: f.hasContent,
        sizeBytes: f.sizeBytes,
        threadId: f.threadId,
      }));
    } catch {
      recentFiles = [];
    }
    let contactsCount = 0;
    let recentContacts: QuantyChatWorkspaceContext['recentContacts'] = [];
    try {
      const peopleOut = peopleRoutes.listContacts(ownerId, { limit: 10 });
      contactsCount = peopleOut.total;
      recentContacts = peopleOut.contacts.map((c) => {
        const primaryEmail = c.emails[0]?.address;
        return {
          id: c.id,
          displayName: c.displayName || primaryEmail || 'Contact',
          ...(primaryEmail ? { email: primaryEmail } : {}),
        };
      });
    } catch {
      contactsCount = 0;
      recentContacts = [];
    }
    return {
      ...(module ? { module } : {}),
      ...(loadedActive && activeThreadId ? { activeThread: { ...loadedActive, threadId: activeThreadId } } : {}),
      recentThreads,
      upcomingEvents,
      recentFiles,
      contactsCount,
      recentContacts,
    };
  };

  const server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    const rawPath = parsedUrl.pathname;
    // Normalize /api/v1/* alias to /v1/*
    const pathname = rawPath.startsWith('/api/v1/') ? rawPath.replace('/api/v1/', '/v1/') : rawPath;

    try {
      // Quant ID handles its own sessions and client auth, so it runs before the auth gate and
      // before any body is read. With the flag off this falls through to the normal 404.
      const isAccountPortalPath = rawPath === '/account' || rawPath.startsWith('/account/');
      if (isQuantIdPath(rawPath) || isQuantIdAssetPath(rawPath) || isAccountPortalPath) {
        const quantId = getQuantIdHandler();
        if (quantId) {
          let handler: QuantIdHandler;
          try {
            handler = await quantId;
          } catch (error) {
            console.error('[quant-id] failed to start', error);
            sendJson(res, 503, { error: { code: 'QUANT_ID_UNAVAILABLE', message: 'Quant ID is unavailable' } });
            return;
          }
          await handler.handle(req, res, rawPath);
          return;
        }
      }

      // CalDAV / CardDAV (/.well-known/caldav, /.well-known/carddav, /dav/*) uses HTTP Basic app passwords.
      if (isDavPath(rawPath) && (await davRoutes.handle(req, res, rawPath))) {
        return;
      }

      // GET / or /index.html — QuantMail web client
      if ((method === 'GET' || method === 'HEAD') && (pathname === '/' || pathname === '' || pathname === '/index.html')) {
        if (method === 'HEAD') {
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            ...SECURITY_HEADERS,
          });
          res.end();
          return;
        }
        sendHtml(res, 200, mailUiHtml);
        return;
      }

      // Public liveness probe: never expose mailbox totals or outbound queue state.
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          status: 'ok',
          service: 'quant-mail',
          version: '0.1.0',
          timestamp: new Date().toISOString(),
        }, { 'cache-control': 'no-store' });
        return;
      }

      // GET /.well-known/mta-sts.txt (RFC 8461 public standard file)
      if (method === 'GET' && pathname === '/.well-known/mta-sts.txt') {
        const policy = renderMtaStsPolicy(['mail.quantmail.in'], 'enforce');
        res.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'max-age=604800',
          'x-content-type-options': 'nosniff',
        });
        res.write(policy);
        res.end();
        return;
      }

      // RFC 8058 One-Click Unsubscribe (GET & POST)
      const unsubMatch = /^\/v1\/unsubscribe\/([^/]+)$/.exec(pathname);
      if (unsubMatch) {
        let token: string;
        try {
          token = decodeURIComponent(unsubMatch[1] ?? '');
        } catch {
          sendJson(res, 400, {
            error: { code: 'INVALID_TOKEN', message: 'Invalid or expired unsubscribe token' },
          });
          return;
        }
        const verified = developerApi.verifyUnsubscribeToken(token);
        if (!verified.valid || !verified.ownerId || !verified.email) {
          sendJson(res, 400, {
            error: { code: 'INVALID_TOKEN', message: 'Invalid or expired unsubscribe token' },
          });
          return;
        }

        developerApi.addSuppression(
          verified.ownerId,
          verified.email,
          'UNSUBSCRIBE',
          method === 'POST' ? 'rfc8058-one-click' : 'one-click-web',
        );

        await developerApi.dispatchWebhookEvent(verified.ownerId, 'email.unsubscribed', {
          email: verified.email,
          domain: verified.domain,
          method,
        });

        if (method === 'POST') {
          sendJson(res, 200, { ok: true, email: verified.email, status: 'UNSUBSCRIBED' });
          return;
        }

        sendHtml(
          res,
          200,
          `<!DOCTYPE html><html><head><meta charset="utf-8"/><title>Unsubscribed</title><style>body{background:#090A0E;color:#F3F4F6;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;}.box{background:#111318;border:1px solid #1C1F26;padding:32px;border-radius:12px;text-align:center;max-width:400px;}</style></head><body><div class="box"><h2 style="color:#FF7A00;">Unsubscribed</h2><p><b>${escapeHtmlText(verified.email)}</b> has been successfully removed from mailing lists for ${escapeHtmlText(verified.domain ?? 'quantmail.in')}.</p></div></body></html>`,
        );
        return;
      }

      // Public Drive share resolution (capability-token auth, no bearer session required).
      if (pathname.startsWith('/v1/drive/shares/resolve/')) {
        const handled = await driveRoutes.handlePublic({
          method,
          pathname,
          query: parsedUrl.searchParams,
          req,
          res,
          readJson: async (maxBytes?: number) => {
            const body = parseJsonBuffer<unknown>(await readRawBody(req, maxBytes ?? MAX_BODY_BYTES));
            if (body === null || typeof body !== 'object' || Array.isArray(body)) {
              throw new QuantMailServerError('INVALID_BODY', 'Request body must be a JSON object', 400);
            }
            return body as Record<string, unknown>;
          },
          sendJson: (status, payload, extraHeaders) => sendJson(res, status, payload, extraHeaders),
          sendRaw: (status, body, headers) => {
            res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
            res.end(body);
          },
        });
        if (handled) return;
      }

      // Authentication Middleware for protected routes (/v1/*)
      let authenticatedOwnerId: string | undefined = undefined;
      let authenticatedApiKey: ApiKeyRecord | undefined = undefined;
      let authenticatedSessionToken: string | undefined = undefined;
      let oauthAccess: OAuthApiAccess | undefined = undefined;

      const isOAuthCallbackRoute =
        method === 'GET' && /^\/v1\/accounts\/oauth\/(google|microsoft)\/callback$/.test(pathname);
      const isPublicAuthRoute = (pathname.startsWith('/v1/auth/') && pathname !== '/v1/auth/me') || isOAuthCallbackRoute;

      // On the Mox webhook routes the Authorization header carries the webhook secret, which the
      // route handler checks itself. It is not a session or API key, so do not parse it as one.
      const isMoxWebhookRoute = pathname === '/v1/webhooks/mox' || pathname === '/v1/webhooks/mox/outgoing';
      const authHeader = isMoxWebhookRoute
        ? undefined
        : req.headers['authorization'] || (req.headers['x-api-key'] as string | undefined);
      if (authHeader) {
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : authHeader.trim();
        if (token.startsWith('qm_live_') || token.startsWith('qm_test_')) {
          const check = developerApi.verifyApiKey(token);
          if (check.valid && check.key) {
            authenticatedApiKey = check.key;
            authenticatedOwnerId = check.key.ownerId;
          } else if (authSecret && !isPublicAuthRoute) {
            sendJson(res, 401, {
              error: { code: 'INVALID_API_KEY', reason: check.reason, message: 'Invalid or revoked API key' },
            });
            return;
          }
        } else if (!token.includes('.') && (oauthAccess = (await verifyOAuthToken(token)) ?? undefined)) {
          // Quant ID access tokens are opaque; session tokens are JWTs.
          if (!getUserById(oauthAccess.ownerId)) {
            sendJson(res, 401, { error: { code: 'INVALID_TOKEN', message: 'Invalid or expired bearer token' } });
            return;
          }
          authenticatedOwnerId = oauthAccess.ownerId;
        } else if (authSecret) {
          const verified = verifySessionToken(token, authSecret);
          const revoked = verified.valid && isSessionTokenRevoked(token);
          if (verified.valid && !revoked) {
            authenticatedOwnerId = verified.ownerId;
            authenticatedSessionToken = token;
          } else if (!isPublicAuthRoute || pathname === '/v1/auth/logout') {
            sendJson(res, 401, {
              error: revoked
                ? { code: 'TOKEN_REVOKED', message: 'Bearer token has been revoked' }
                : { code: 'INVALID_TOKEN', message: 'Invalid or expired bearer token' },
            });
            return;
          }
        } else {
          const verified = verifySessionToken(token, jwtSecret);
          if (verified.valid) {
            if (isSessionTokenRevoked(token)) {
              if (!isPublicAuthRoute || pathname === '/v1/auth/logout') {
                sendJson(res, 401, {
                  error: { code: 'TOKEN_REVOKED', message: 'Bearer token has been revoked' },
                });
                return;
              }
            } else {
              authenticatedOwnerId = verified.ownerId;
              authenticatedSessionToken = token;
            }
          }
        }
      } else if (authSecret) {
        // Exempt public endpoints (GET /mcp manifest is public; POST /mcp requires auth).
        const isExempt =
          pathname === '/health' ||
          pathname === '/' ||
          pathname === '/index.html' ||
          (pathname === '/mcp' && method === 'GET') ||
          pathname === '/v1/webhooks/mox' ||
          pathname === '/v1/webhooks/mox/outgoing' ||
          pathname.startsWith('/v1/unsubscribe/') ||
          isPublicAuthRoute ||
          pathname === '/.well-known/mta-sts.txt';

        if (!isExempt) {
          sendJson(
            res,
            401,
            { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } },
            pathname === '/mcp' ? { 'www-authenticate': 'Bearer realm="quant-mail-mcp"' } : undefined,
          );
          return;
        }
      }

      // Without QUANTMAIL_AUTH_SECRET the block above lets anonymous callers through.
      // In production that exposed any mailbox via ?ownerId=, so enforce auth here.
      // /mcp/invoke and POST /mcp are not public in this mode.
      if (requireAuth && !authenticatedOwnerId) {
        const isPublic =
          pathname === '/health' ||
          pathname === '/' ||
          pathname === '/index.html' ||
          (pathname === '/mcp' && method === 'GET') ||
          pathname === '/v1/webhooks/mox' ||
          pathname === '/v1/webhooks/mox/outgoing' ||
          pathname.startsWith('/v1/unsubscribe/') ||
          isPublicAuthRoute ||
          pathname === '/.well-known/mta-sts.txt';
        if (!isPublic) {
          sendJson(
            res,
            401,
            { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } },
            pathname === '/mcp' ? { 'www-authenticate': 'Bearer realm="quant-mail-mcp"' } : undefined,
          );
          return;
        }
      }

      // MCP tools act on the caller's mailbox. An anonymous caller has no owner to pin to,
      // so POST /mcp and /mcp/invoke need a session or API key in every mode (GET /mcp stays public).
      if ((pathname === '/mcp/invoke' || (pathname === '/mcp' && method !== 'GET')) && !authenticatedOwnerId) {
        sendJson(
          res,
          401,
          { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } },
          pathname === '/mcp' ? { 'www-authenticate': 'Bearer realm="quant-mail-mcp"' } : undefined,
        );
        return;
      }

      if (oauthAccess) {
        const { scopes } = oauthAccess;
        const allowed = OAUTH_ROUTES.some(
          ([routeMethod, path, anyScope]) =>
            routeMethod === method && path.test(pathname) && anyScope.some((scope) => scopes.includes(scope)),
        );
        if (!allowed) {
          sendJson(res, 403, {
            error: { code: 'INSUFFICIENT_PERMISSION', message: 'This access token does not allow this request' },
          });
          return;
        }
      }

      // A sending_access API key may only send mail. Key, domain, webhook and mailbox
      // management all need a full_access key or a user session.
      if (authenticatedApiKey && authenticatedApiKey.permission === 'sending_access') {
        const isSendRoute = method === 'POST' && (pathname === '/v1/emails' || pathname === '/v1/emails/batch');
        if (!isSendRoute) {
          sendJson(res, 403, {
            error: { code: 'INSUFFICIENT_PERMISSION', message: 'This API key only has sending_access' },
          });
          return;
        }
      }

      // A read_draft key (or any scope this build does not know) reads mail, calendar, people and
      // files and writes drafts. Everything else is refused here; MCP tools are filtered per tool.
      const isDraftOnlyKey =
        authenticatedApiKey !== undefined &&
        authenticatedApiKey.permission !== 'full_access' &&
        authenticatedApiKey.permission !== 'sending_access';
      if (isDraftOnlyKey) {
        const isRead =
          method === 'GET' &&
          (/^\/v1\/(mail|calendar|people|files|search)(\/|$)/.test(pathname) ||
            ['/v1/accounts', '/v1/auth/me', '/v1/health/stats', '/health', '/mcp'].includes(pathname));
        const isDraftWrite =
          method === 'POST' && pathname === '/v1/mail/drafts' ||
          (method === 'PATCH' && /^\/v1\/mail\/drafts\/[^/]+$/.test(pathname));
        const isMcpCall = method === 'POST' && (pathname === '/mcp' || pathname === '/mcp/invoke');
        if (!isRead && !isDraftWrite && !isMcpCall) {
          sendJson(res, 403, {
            error: { code: 'INSUFFICIENT_PERMISSION', message: 'This API key can only read and edit drafts' },
          });
          return;
        }
      }

      // Keep stats separate from the public probe, including in auth-optional development mode.
      if (method === 'GET' && pathname === '/v1/health/stats') {
        if (!authenticatedOwnerId) {
          sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
          return;
        }
        sendJson(res, 200, {
          stats: { accounts: accountSync.listAccounts(authenticatedOwnerId).length, ...inbox.getStats(authenticatedOwnerId) },
        }, { 'cache-control': 'private, no-store' });
        return;
      }

      // An authenticated caller can only act as itself: any client-supplied ownerId
      // (query string or JSON body, including MCP arguments) is replaced by the
      // authenticated owner, so a stale or forged ownerId cannot reach another mailbox.
      if (authenticatedOwnerId && parsedUrl.searchParams.has('ownerId')) {
        parsedUrl.searchParams.set('ownerId', authenticatedOwnerId);
      }
      const parseOwnedBody = <T>(rawBuffer: Buffer): T => {
        const parsed = parseJsonBuffer<T>(rawBuffer);
        if (authenticatedOwnerId && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const record = parsed as Record<string, unknown>;
          if ('ownerId' in record) record['ownerId'] = authenticatedOwnerId;
          for (const key of ['arguments', 'args']) {
            const nested = record[key];
            if (nested && typeof nested === 'object' && !Array.isArray(nested) && 'ownerId' in nested) {
              (nested as Record<string, unknown>)['ownerId'] = authenticatedOwnerId;
            }
          }
        }
        return parsed;
      };

      // =========================================================================
      // Auth REST API (/v1/auth/*)
      // =========================================================================

      // Sessions, password reset and passkeys (src/auth-security.ts)
      if (
        await authSecurity.handle({
          method,
          pathname,
          req,
          res,
          ownerId: authenticatedOwnerId,
          apiKey: Boolean(authenticatedApiKey),
          sessionToken: authenticatedSessionToken,
        })
      ) {
        return;
      }

      // Quanty AI routes: /v1/ai/{summarize-thread,draft-assist,smart-search,chat}.
      if (pathname === '/v1/ai' || pathname.startsWith('/v1/ai/')) {
        const ownerId = authenticatedOwnerId ?? null;
        const handled = await handleAiMailRequest(req, res, pathname, {
          ownerId,
          loadThread: loadAiThread,
          loadWorkspaceContext: loadAiWorkspaceContext,
          workspaceTools: quantyWorkspaceTools,
          assistant: aiAssistant,
        });
        if (handled) return;
      }

      // Push notification device registration: POST/DELETE /v1/push/register.
      if (pathname === '/v1/push/register') {
        if (!authenticatedOwnerId) {
          sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
          return;
        }
        const handled = await handlePushRequest(req, res, pathname, {
          ownerId: authenticatedOwnerId,
          store: getPushTokenStore(),
        });
        if (handled) return;
      }

      // POST /v1/auth/signup/start
      if (method === 'POST' && pathname === '/v1/auth/signup/start') {
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{ email?: string }>(rawBuf);
        const rawEmail = body.email?.trim();
        if (!rawEmail || !/^[^\s@]+@[^\s@]+$/.test(rawEmail)) {
          throw new QuantMailServerError('INVALID_EMAIL', 'A valid email address is required', 400);
        }
        const email = rawEmail.toLowerCase();
        if (!allowSignupStartForClient(handleCheckClientKey(req)) || !allowSignupStartForEmail(email)) {
          sendJson(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many verification requests; try again later' } });
          return;
        }
        const code = randomInt(100000, 1000000).toString();
        const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

        storeVerification(email, code, expiresAt);
        otpFailedAttempts.delete(email);

        const isDevOrTest = process.env['NODE_ENV'] !== 'production';
        if (isDevOrTest) {
          sendJson(res, 200, { ok: true, code, expiresAt });
          return;
        }

        // Deliver the OTP through the in-house engine. Never log the code itself.
        try {
          const otpRender = (templates as any).renderTemplate('otp', {
            code,
            brandName: 'QuantMail',
            expiryMinutes: 15,
          });
          const otpFrom = process.env['QUANTMAIL_OTP_FROM'] ?? 'QuantMail <no-reply@quantmail.in>';
          void moxClient
            .sendMessage({
              from: otpFrom,
              to: [email],
              subject: otpRender?.subject || `Your QuantMail code is ${code}`,
              text: otpRender?.text || `Your QuantMail verification code is ${code}. It expires in 15 minutes.`,
              ...(otpRender?.html ? { html: otpRender.html } : {}),
            })
            .then(() => console.log(`[quant-mail-auth] OTP delivered to ${email}`))
            .catch((sendErr: unknown) =>
              console.error(
                `[quant-mail-auth] OTP delivery to ${email} failed:`,
                sendErr instanceof Error ? sendErr.message : String(sendErr),
              ),
            );
        } catch (templateErr) {
          console.error('[quant-mail-auth] Failed to render OTP template:', templateErr);
        }

        sendJson(res, 200, { ok: true, expiresAt });
        return;
      }

      // POST /v1/auth/signup/verify
      if (method === 'POST' && pathname === '/v1/auth/signup/verify') {
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{ email?: string; code?: string }>(rawBuf);
        const email = body.email?.trim();
        const code = body.code?.trim();
        if (!email || !code) {
          throw new QuantMailServerError('INVALID_INPUT', 'Both email and code are required', 400);
        }
        if (!allowSignupVerifyForClient(handleCheckClientKey(req))) {
          sendJson(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many verification attempts; try again later' } });
          return;
        }
        const attemptKey = email.toLowerCase();
        if ((otpFailedAttempts.get(attemptKey) ?? 0) >= OTP_MAX_FAILED_ATTEMPTS) {
          sendJson(res, 429, {
            error: { code: 'VERIFICATION_LOCKED', message: 'Too many failed attempts; request a new code' },
          });
          return;
        }

        const verificationToken = verifyCode(email, code);
        if (verificationToken) {
          otpFailedAttempts.delete(attemptKey);
        } else {
          // Evict the oldest entry rather than clearing, so flooding other emails cannot reset a target's count.
          if (otpFailedAttempts.size > 10_000) {
            const oldest = otpFailedAttempts.keys().next().value;
            if (oldest !== undefined) otpFailedAttempts.delete(oldest);
          }
          otpFailedAttempts.set(attemptKey, (otpFailedAttempts.get(attemptKey) ?? 0) + 1);
          sendJson(res, 400, {
            error: {
              code: 'INVALID_VERIFICATION_CODE',
              message: 'Invalid or expired verification code',
            },
          });
          return;
        }

        sendJson(res, 200, { ok: true, verificationToken });
        return;
      }

      // GET /v1/auth/check-handle
      if (method === 'GET' && pathname === '/v1/auth/check-handle') {
        if (!allowHandleCheck(handleCheckClientKey(req))) {
          sendJson(res, 429, { error: { code: 'RATE_LIMITED', message: 'Too many handle checks; try again later' } });
          return;
        }
        const handleParam = parsedUrl.searchParams.get('handle') ?? '';
        const available = isHandleAvailable(handleParam);
        sendJson(res, 200, { available, handle: handleParam });
        return;
      }

      // POST /v1/auth/signup/complete
      if (method === 'POST' && pathname === '/v1/auth/signup/complete') {
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{
          verificationToken?: string;
          handle?: string;
          displayName?: string;
          name?: string;
          password?: string;
        }>(rawBuf);

        const token = body.verificationToken?.trim();
        const handle = body.handle?.trim();
        const password = body.password;
        const displayName = body.displayName?.trim() || body.name?.trim();

        if (!token) {
          throw new QuantMailServerError('INVALID_TOKEN', 'verificationToken is required', 400);
        }
        if (!handle) {
          throw new QuantMailServerError('INVALID_HANDLE', 'handle is required', 400);
        }
        if (!password || typeof password !== 'string' || password.length < 6) {
          throw new QuantMailServerError('INVALID_PASSWORD', 'Password must be at least 6 characters', 400);
        }

        if (!isHandleAvailable(handle)) {
          throw new QuantMailServerError('HANDLE_UNAVAILABLE', `Handle '${handle}' is unavailable or reserved`, 400);
        }

        const verifiedEmail = consumeVerificationToken(token);
        if (!verifiedEmail) {
          sendJson(res, 400, {
            error: {
              code: 'INVALID_TOKEN',
              message: 'Invalid or expired verification token',
            },
          });
          return;
        }

        if (getUserByEmail(verifiedEmail)) {
          throw new QuantMailServerError('USER_EXISTS', `User with email '${verifiedEmail}' already exists`, 400);
        }

        const cleanHandle = handle.replace(/^@/, '').toLowerCase();
        const now = new Date().toISOString();
        const userId = `usr_${randomUUID()}`;
        const userRecord: SqliteUserRecord = {
          id: userId,
          email: verifiedEmail,
          handle: cleanHandle,
          passwordHash: await hashPasswordAsync(password),
          displayName: displayName || cleanHandle,
          avatarUrl: null,
          createdAt: now,
          updatedAt: now,
        };

        const user = createUser(userRecord);

        // Auto-connect sovereign account @handle.quantmail.in
        const sovereignEmail = `${cleanHandle}@quantmail.in`;
        const account = accountSync.connectAccount({
          ownerId: user.id,
          provider: 'QUANT_MOX',
          email: sovereignEmail,
          displayName: user.displayName,
          credentials: {
            password,
            moxApiKey: `qm_mox_${randomUUID()}`,
          },
        });

        if (sqliteStore) {
          try {
            sqliteStore.upsertAccount({
              accountId: account.accountId,
              ownerId: account.ownerId,
              provider: account.provider,
              email: account.email,
              displayName: account.displayName,
              encryptedCredentials: account.credentialVault.fingerprint,
              aliases: account.aliases,
              status: account.status,
              createdAt: account.createdAt,
              updatedAt: account.updatedAt,
            });
          } catch {
            // Non-blocking
          }
        }

        // Auto-seed rich personalized Welcome to QuantMail email from founder@quantmail.in
        try {
          const welcomeRender = (templates as any).renderTemplate('welcome', {
            name: user.displayName,
            brandName: 'QuantMail',
            actionUrl: 'https://quantmail.in',
          });

          const ingested = inbox.ingestEmail({
            ownerId: user.id,
            accountId: account.accountId,
            from: 'founder@quantmail.in',
            to: [sovereignEmail],
            subject: welcomeRender.subject || 'Welcome to QuantMail',
            body: welcomeRender.text,
            htmlBody: welcomeRender.html,
            folder: 'INBOX',
          });

          if (sqliteStore && ingested.message) {
            try {
              const nowIso = new Date().toISOString();
              sqliteStore.upsertThread({
                threadId: ingested.thread.threadId,
                ownerId: ingested.thread.ownerId,
                accountIds: ingested.thread.accountIds,
                subject: ingested.thread.subject,
                snippet: ingested.thread.snippet,
                participants: ingested.thread.participants,
                primarySender: ingested.thread.primarySender,
                folder: ingested.thread.folder,
                category: ingested.thread.category,
                focus: ingested.thread.focus,
                unread: ingested.thread.unread,
                flagged: ingested.thread.flagged,
                highestPhishingRisk: ingested.thread.highestPhishingRiskScore,
                phishingVerdict: ingested.thread.phishingVerdict,
                messageCount: ingested.thread.messageCount,
                lastMessageAt: ingested.thread.lastMessageAt,
                createdAt: nowIso,
                updatedAt: nowIso,
              });
              sqliteStore.upsertMessage({
                id: ingested.message.id,
                threadId: ingested.message.threadId,
                ownerId: ingested.message.ownerId,
                accountId: ingested.message.accountId,
                messageId: ingested.message.messageId,
                references: ingested.message.references,
                from: ingested.message.from.address,
                fromName: ingested.message.from.name ?? null,
                to: ingested.message.to.map((a) => a.address),
                cc: ingested.message.cc.map((a) => a.address),
                replyTo: ingested.message.replyTo.map((a) => a.address),
                subject: ingested.message.subject,
                body: ingested.message.body,
                htmlBody: ingested.message.htmlBody ?? null,
                attachments: ingested.message.attachments ?? [],
                phishingSignals: ingested.message.phishing.signals ?? [],
                folder: ingested.message.folder,
                category: ingested.message.category,
                focus: ingested.message.focus,
                unread: ingested.message.unread,
                sentAt: ingested.message.date,
                createdAt: ingested.message.createdAt,
                updatedAt: ingested.message.createdAt,
              });
            } catch {
              // Non-blocking
            }
          }
        } catch (seedErr) {
          console.error('[quant-mail-auth] Failed to seed welcome email:', seedErr);
        }

        const sessionToken = createSessionToken(user, jwtSecret);
        authSecurity.recordSession(sessionToken, req);
        await establishQuantIdSso(user.id, req, res);
        sendJson(res, 200, {
          token: sessionToken,
          user: sanitizeUser(user),
          account,
        });
        return;
      }

      // POST /v1/auth/login
      if (method === 'POST' && pathname === '/v1/auth/login') {
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{
          identifier?: string;
          password?: string;
          totpCode?: string;
          recoveryCode?: string;
        }>(rawBuf);
        const identifier = body.identifier?.trim();
        const password = body.password;

        if (!identifier || !password) {
          throw new QuantMailServerError('INVALID_CREDENTIALS', 'Identifier and password are required', 400);
        }
        if (!authSecurity.guardLogin(identifier, req, res)) return;

        const user: SqliteUserRecord | null = findUserByIdentifier(identifier);
        const passwordOk = await verifyPasswordAsync(password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);

        if (!user || !passwordOk) {
          authSecurity.recordLoginFailure(identifier, req);
          sendJson(res, 401, {
            error: {
              code: 'INVALID_CREDENTIALS',
              message: 'Invalid email/handle or password',
            },
          });
          return;
        }

        // Enforce QuantID TOTP / recovery code before minting session or qid_sso cookie.
        const quantIdLoad = getQuantIdHandler();
        if (quantIdLoad) {
          const qid = await quantIdLoad;
          if (qid.isTotpEnabled(user.id)) {
            const rawCode = (
              typeof body.totpCode === 'string'
                ? body.totpCode
                : typeof body.recoveryCode === 'string'
                  ? body.recoveryCode
                  : ''
            ).trim();
            if (!rawCode) {
              sendJson(res, 401, {
                error: {
                  code: 'TOTP_REQUIRED',
                  message: 'Two-factor authentication code is required',
                },
                totpRequired: true,
              });
              return;
            }
            if (!qid.verifyTotpOrRecovery(user.id, rawCode)) {
              authSecurity.recordLoginFailure(identifier, req);
              sendJson(res, 401, {
                error: {
                  code: 'INVALID_TOTP',
                  message: 'Invalid authenticator or recovery code',
                },
                totpRequired: true,
              });
              return;
            }
          }
        }

        authSecurity.recordLoginSuccess(identifier);
        const accounts = accountSync.listAccounts(user.id);
        const sessionToken = createSessionToken(user, jwtSecret);
        authSecurity.recordSession(sessionToken, req);
        await establishQuantIdSso(user.id, req, res);
        sendJson(res, 200, {
          token: sessionToken,
          user: sanitizeUser(user),
          accounts,
        });
        return;
      }

      // POST /v1/auth/quantid/session — S1-04 native PKCE authorization-code -> QuantMail session exchange.
      if (method === 'POST' && pathname === '/v1/auth/quantid/session') {
        if (!authSecurity.guardQuantIdSession(req, res)) return;

        const quantIdLoad = getQuantIdHandler();
        if (!quantIdLoad) {
          sendJson(res, 503, {
            error: {
              code: 'QUANT_ID_UNAVAILABLE',
              message: 'Quant ID sign-in is not enabled on this server',
            },
          });
          return;
        }

        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{
          code?: unknown;
          codeVerifier?: unknown;
          redirectUri?: unknown;
          nonce?: unknown;
        }>(rawBuf);

        const code = typeof body.code === 'string' ? body.code.trim() : '';
        const codeVerifier = typeof body.codeVerifier === 'string' ? body.codeVerifier.trim() : '';
        const redirectUri = typeof body.redirectUri === 'string' ? body.redirectUri.trim() : '';
        const nonce = typeof body.nonce === 'string' ? body.nonce.trim() : '';

        if (
          !code ||
          code.length > 512 ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier) ||
          !redirectUri ||
          redirectUri.length > 512 ||
          !nonce ||
          nonce.length > 128
        ) {
          authSecurity.recordQuantIdSessionFailure(req);
          sendJson(res, 400, {
            error: {
              code: 'INVALID_REQUEST',
              message: 'Valid code, codeVerifier, redirectUri, and nonce are required',
            },
          });
          return;
        }

        let quantIdHandler: QuantIdHandler;
        try {
          quantIdHandler = await quantIdLoad;
        } catch (error) {
          console.error('[quant-id] failed to start for mobile session exchange', error);
          sendJson(res, 503, {
            error: {
              code: 'QUANT_ID_UNAVAILABLE',
              message: 'Quant ID is unavailable',
            },
          });
          return;
        }

        const exchange = await quantIdHandler.exchangeAuthorizationCode({
          req,
          clientId: 'quantmail-mobile',
          code,
          codeVerifier,
          redirectUri,
          nonce,
        });

        if (!exchange.ok) {
          authSecurity.recordQuantIdSessionFailure(req);
          sendJson(res, exchange.status, {
            error: {
              code: exchange.code,
              message: exchange.message,
            },
          });
          return;
        }

        const user: SqliteUserRecord | null = getUserById(exchange.sub);
        if (!user) {
          authSecurity.recordQuantIdSessionFailure(req);
          sendJson(res, 401, {
            error: {
              code: 'INVALID_GRANT',
              message: 'Account not found for authorization grant',
            },
          });
          return;
        }

        const accounts = accountSync.listAccounts(user.id);
        const sessionToken = createSessionToken(user, jwtSecret);
        authSecurity.recordSession(sessionToken, req);
        try {
          await quantIdHandler.establishSsoSession(user.id, req, res);
        } catch (error) {
          console.error('[quant-id] failed to establish SSO cookie', error instanceof Error ? error.name : 'unknown');
        }
        sendJson(res, 200, {
          token: sessionToken,
          user: sanitizeUser(user),
          accounts,
        });
        return;
      }

      // POST /v1/auth/password {currentPassword, newPassword}: change the signed-in user's password -> 204.
      if (method === 'POST' && pathname === '/v1/auth/password') {
        if (!authenticatedOwnerId || authenticatedApiKey) {
          sendJson(res, 401, {
            error: { code: 'UNAUTHORIZED', message: 'A valid session bearer token is required' },
          });
          return;
        }
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{ currentPassword?: unknown; newPassword?: unknown }>(rawBuf);
        const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
        const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
        if (!currentPassword || !newPassword) {
          throw new QuantMailServerError('INVALID_REQUEST', 'currentPassword and newPassword are required', 400);
        }
        if (newPassword.length < 8) {
          throw new QuantMailServerError('WEAK_PASSWORD', 'newPassword must be at least 8 characters', 400);
        }
        if (newPassword.length > 1024) {
          throw new QuantMailServerError('INVALID_REQUEST', 'newPassword is too long', 400);
        }
        const user = getUserById(authenticatedOwnerId);
        if (!user || !(await verifyPasswordAsync(currentPassword, user.passwordHash))) {
          sendJson(res, 403, {
            error: { code: 'INVALID_CREDENTIALS', message: 'Current password is incorrect' },
          });
          return;
        }
        // A password change ends every Quant ID grant, session and refresh token of the account.
        // Load the handler first (sessions stored before this process started must be covered),
        // so a Quant ID that cannot start leaves the password unchanged instead of half-applied.
        let quantIdHandler: QuantIdHandler | null = null;
        const quantIdLoad = getQuantIdHandler();
        if (quantIdLoad) {
          try {
            quantIdHandler = await quantIdLoad;
          } catch (error) {
            console.error('[quant-id] failed to start', error);
            sendJson(res, 503, { error: { code: 'QUANT_ID_UNAVAILABLE', message: 'Quant ID is unavailable' } });
            return;
          }
        }
        const newHash = await hashPasswordAsync(newPassword);
        if (sqliteStore) {
          sqliteStore.updateUserPassword(user.id, newHash);
        }
        const cached = inMemoryUsers.get(user.id);
        if (cached) cached.passwordHash = newHash;
        if (quantIdHandler) {
          try {
            quantIdHandler.revokeAccount(user.id);
          } catch (error) {
            // The new password is already stored; report success and leave the failure in the log.
            console.error('[quant-id] revoking sign-ins after a password change failed', error);
          }
          try {
            quantIdHandler.clearSsoSession(req, res);
          } catch (error) {
            console.error('[quant-id] clearing SSO cookie after a password change failed', error);
          }
        }
        res.writeHead(204);
        res.end();
        return;
      }

      // POST /v1/auth/logout: revoke the presented session token until it expires.
      if (method === 'POST' && pathname === '/v1/auth/logout') {
        if (!authenticatedSessionToken) {
          sendJson(res, 401, {
            error: { code: 'UNAUTHORIZED', message: 'A valid session bearer token is required' },
          });
          return;
        }
        const { id, expiresAt } = sessionTokenRevocationKey(authenticatedSessionToken);
        userDataStore.revokeToken(id, expiresAt);
        authSecurity.onLogout(authenticatedSessionToken);
        await clearQuantIdSso(authenticatedOwnerId ?? '', req, res);
        sendJson(res, 200, { ok: true });
        return;
      }

      // GET /v1/auth/me
      if (method === 'GET' && pathname === '/v1/auth/me') {
        const header = req.headers['authorization'] || (req.headers['x-api-key'] as string | undefined);
        if (!header) {
          sendJson(res, 401, {
            error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
          });
          return;
        }

        const token = header.startsWith('Bearer ') ? header.slice(7).trim() : header.trim();
        let ownerId: string | undefined = oauthAccess?.ownerId;

        if (token.startsWith('qm_live_') || token.startsWith('qm_test_')) {
          const keyCheck = developerApi.verifyApiKey(token);
          if (keyCheck.valid && keyCheck.key) {
            ownerId = keyCheck.key.ownerId;
          }
        } else if (!oauthAccess) {
          const verified = verifySessionToken(token, jwtSecret);
          if (verified.valid && !isSessionTokenRevoked(token)) {
            ownerId = verified.ownerId;
          }
        }

        if (!ownerId) {
          sendJson(res, 401, {
            error: { code: 'INVALID_TOKEN', message: 'Invalid or expired bearer token' },
          });
          return;
        }

        const user = getUserById(ownerId);
        if (!user) {
          sendJson(res, 404, {
            error: { code: 'USER_NOT_FOUND', message: `User '${ownerId}' not found` },
          });
          return;
        }

        const accounts = accountSync.listAccounts(user.id);
        sendJson(res, 200, {
          user: sanitizeUser(user),
          accounts,
        });
        return;
      }

      const mcpDeps: McpExecutionDeps = {
        draftOnly: isDraftOnlyKey,
        inbox,
        moxClient,
        approvalGrants,
        calendarRoutes,
        peopleRoutes,
        filesRoutes,
        aiAssistant,
        loadAiThread,
        ensureOwnerLoaded,
        ensureThreadLoaded,
        resolveOutboundIdentity,
        reserveSend,
        getProfileSummary: (oid: string) => {
          const user = getUserById(oid);
          const accounts = accountSync.listAccounts(oid).map((a) => ({
            accountId: a.accountId,
            email: a.email,
            displayName: a.displayName,
            provider: a.provider,
          }));
          return {
            id: oid,
            ...(user?.email ? { email: user.email } : {}),
            ...(user?.handle ? { handle: user.handle } : {}),
            ...(user?.displayName ? { displayName: user.displayName } : {}),
            accounts,
          };
        },
      };

      // GET /mcp — public capability manifest
      if (method === 'GET' && pathname === '/mcp') {
        sendJson(res, 200, getQuantMailMcpManifest());
        return;
      }

      // POST /mcp — standard MCP 2025-03-26 Streamable HTTP JSON-RPC 2.0 endpoint
      if (method === 'POST' && pathname === '/mcp') {
        const rawBuf = await readRawBody(req);
        let parsedRpc: unknown;
        try {
          parsedRpc = JSON.parse(rawBuf.toString('utf8') || '{}');
        } catch {
          sendJson(
            res,
            400,
            { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } },
            { 'mcp-protocol-version': QUANTMAIL_MCP_PROTOCOL_VERSION },
          );
          return;
        }
        const rpcRes = await handleMcpJsonRpcRequest(mcpDeps, authenticatedOwnerId ?? '', parsedRpc);
        if (rpcRes.body === null) {
          res.writeHead(rpcRes.status, {
            ...SECURITY_HEADERS,
            'mcp-protocol-version': QUANTMAIL_MCP_PROTOCOL_VERSION,
          });
          res.end();
          return;
        }
        sendJson(res, rpcRes.status, rpcRes.body, {
          'mcp-protocol-version': QUANTMAIL_MCP_PROTOCOL_VERSION,
        });
        return;
      }

      // Approvals are the user's own confirmation: an API key must never read, mint or revoke them.
      if (authenticatedApiKey && /^\/v1\/mcp\/approvals(\/|$)/.test(pathname)) {
        sendJson(res, 403, {
          error: { code: 'SESSION_REQUIRED', message: 'Approvals require a signed-in user session, not an API key' },
        });
        return;
      }

      // GET /v1/mcp/approvals — list pending approval requests and active grants for authenticated owner
      if (method === 'GET' && pathname === '/v1/mcp/approvals') {
        if (!authenticatedOwnerId) {
          sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
          return;
        }
        sendJson(res, 200, {
          pending: approvalGrants.listPendingRequests(authenticatedOwnerId),
          grants: approvalGrants.listGrants(authenticatedOwnerId),
        });
        return;
      }

      // POST /v1/mcp/approvals — approve a pending request or mint a single-use grant for mail_send
      if (method === 'POST' && pathname === '/v1/mcp/approvals') {
        if (!authenticatedOwnerId) {
          sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
          return;
        }
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{ approvalId?: string; toolName?: string; arguments?: unknown; ttlMs?: number }>(rawBuf);
        // An access token approves only a payload it names itself, within its scopes.
        if (oauthAccess) {
          const needed = OAUTH_APPROVAL_SCOPES[String(body.toolName)];
          if (body.approvalId !== undefined || !needed || !oauthAccess.scopes.includes(needed)) {
            sendJson(res, 403, {
              error: { code: 'INSUFFICIENT_PERMISSION', message: 'This access token cannot approve that request' },
            });
            return;
          }
        }
        const ttlMs =
          typeof body.ttlMs === 'number' && Number.isFinite(body.ttlMs)
            ? Math.max(30_000, Math.min(3_600_000, Math.floor(body.ttlMs)))
            : undefined;
        if (body.approvalId?.trim()) {
          const approved = approvalGrants.approvePendingRequest(
            authenticatedOwnerId,
            body.approvalId.trim(),
            authenticatedOwnerId,
            ttlMs,
          );
          if (!approved) {
            sendJson(res, 404, { error: { code: 'APPROVAL_NOT_FOUND', message: 'Pending approval request not found or expired' } });
            return;
          }
          sendJson(res, 201, approved);
          return;
        }
        const requestedTool = (body.toolName ?? 'mail_send').trim();
        if (requestedTool !== 'mail_send' && requestedTool !== 'calendar_create_event') {
          sendJson(res, 400, {
            error: { code: 'INVALID_TOOL_NAME', message: 'Only mail_send and calendar_create_event can be approved here' },
          });
          return;
        }
        const approvedArgs = body.arguments;
        if (!approvedArgs || typeof approvedArgs !== 'object' || Array.isArray(approvedArgs)) {
          sendJson(res, 400, {
            error: { code: 'INVALID_ARGUMENTS', message: 'arguments must be the exact payload being approved' },
          });
          return;
        }
        const grant = approvalGrants.issueGrant({
          toolName: requestedTool,
          ownerId: authenticatedOwnerId,
          approvedBy: authenticatedOwnerId,
          ttlMs,
          singleUse: true,
          arguments: approvedArgs as Record<string, unknown>,
        });
        sendJson(res, 201, { grant });
        return;
      }

      // DELETE /v1/mcp/approvals/:id — deny pending request or revoke owned grant
      const mcpApprovalMatch = /^\/v1\/mcp\/approvals\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && mcpApprovalMatch) {
        if (!authenticatedOwnerId) {
          sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
          return;
        }
        const id = decodeURIComponent(mcpApprovalMatch[1] ?? '').trim();
        const existingGrant = approvalGrants.getGrant(id);
        if (existingGrant && existingGrant.ownerId === authenticatedOwnerId) {
          approvalGrants.revokeGrant(id);
          sendJson(res, 200, { ok: true, id, revoked: true });
          return;
        }
        if (approvalGrants.denyPendingRequest(authenticatedOwnerId, id)) {
          sendJson(res, 200, { ok: true, id, denied: true });
          return;
        }
        sendJson(res, 404, { error: { code: 'APPROVAL_NOT_FOUND', message: 'Approval request or grant not found' } });
        return;
      }

      // POST /mcp/invoke — legacy REST invoke sharing unified execution & fail-closed guard
      if (method === 'POST' && pathname === '/mcp/invoke') {
        const rawBuf = await readRawBody(req);
        const payload = parseOwnedBody<McpInvokeBody>(rawBuf);
        const toolName = (payload.tool ?? payload.toolName ?? '').trim();
        const args = (payload.arguments ?? payload.args ?? {}) as Record<string, unknown>;

        if (!toolName) {
          throw new QuantMailServerError('MISSING_TOOL', 'Field "tool" is required', 400);
        }

        const ownerId = authenticatedOwnerId ?? (typeof args['ownerId'] === 'string' ? args['ownerId'].trim() : '');
        const explicitGrantId =
          payload.approvalGrantId ??
          (typeof args['approvalGrantId'] === 'string' ? args['approvalGrantId'] : undefined);

        try {
          const outcome = await executeQuantMailMcpTool(mcpDeps, ownerId, toolName, args, explicitGrantId);
          sendJson(res, 200, outcome);
        } catch (err) {
          if (err instanceof McpToolError) {
            if (err.code === 'APPROVAL_REQUIRED') {
              sendJson(res, 403, {
                ok: false,
                error: {
                  code: err.code,
                  ...(err.reason ? { reason: err.reason } : {}),
                  message: err.message,
                },
                ...(err.approvalCard ? { approvalCard: err.approvalCard } : {}),
              });
              return;
            }
            sendJson(res, err.statusCode, {
              ok: false,
              error: {
                code: err.code,
                message: err.message,
              },
            });
            return;
          }
          throw err;
        }
        return;
      }

      // GET /v1/accounts/providers
      if (method === 'GET' && pathname === '/v1/accounts/providers') {
        sendJson(res, 200, { providers: accountOAuth.listProviders() });
        return;
      }

      // POST /v1/accounts/oauth/:provider/start
      const oauthStartMatch = /^\/v1\/accounts\/oauth\/([^/]+)\/start$/.exec(pathname);
      if (method === 'POST' && oauthStartMatch) {
        const providerParam = decodeURIComponent(oauthStartMatch[1] ?? '').toLowerCase();
        if (!isOAuthProviderId(providerParam)) {
          throw new QuantMailServerError('INVALID_OAUTH_PROVIDER', 'Supported OAuth providers: google, microsoft', 400);
        }
        if (!authenticatedOwnerId) {
          throw new QuantMailServerError('UNAUTHORIZED', 'Authentication required', 401);
        }
        const body = parseOwnedBody<{ client?: unknown }>(await readRawBody(req));
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
            (body.client !== undefined && body.client !== 'web' && body.client !== 'mobile' && body.client !== 'desktop')) {
          throw new QuantMailServerError('INVALID_OAUTH_CLIENT', 'Expected web or mobile', 400);
        }
        try {
          const started = accountOAuth.startOAuth(providerParam, authenticatedOwnerId, 'https://localhost', body.client);
          sendJson(res, 200, { ok: true, provider: started.provider, authUrl: started.authUrl });
        } catch (err) {
          if (err instanceof AccountOAuthError) {
            sendJson(res, err.statusCode, { error: { code: err.code, message: err.message } });
            return;
          }
          throw err;
        }
        return;
      }

      // GET /v1/accounts/oauth/:provider/callback (browser redirect authenticated by one-time state)
      const oauthCbMatch = /^\/v1\/accounts\/oauth\/([^/]+)\/callback$/.exec(pathname);
      if (method === 'GET' && oauthCbMatch) {
        const providerParam = decodeURIComponent(oauthCbMatch[1] ?? '').toLowerCase();
        if (!isOAuthProviderId(providerParam)) {
          res.writeHead(302, { location: '/?oauthError=INVALID_PROVIDER' });
          res.end();
          return;
        }
        const code = parsedUrl.searchParams.get('code') ?? '';
        const state = parsedUrl.searchParams.get('state') ?? '';
        const mobile = accountOAuth.callbackClient(providerParam, state) !== 'web';
        const deepLink = `quantmail://accounts/oauth?provider=${providerParam}`;
        let location: string;
        try {
          const completed = await accountOAuth.completeOAuth(providerParam, code, state, parsedUrl.searchParams.has('error'));
          const account = linkMailbox(completed);
          const pass = await accountImports.run(account.ownerId, account.accountId, { maxMessages: 50 });
          if (!pass.body.ok) {
            const failure = pass.body.error?.code === 'ACCOUNT_NEEDS_REAUTH' ? 'ACCOUNT_NEEDS_REAUTH' : 'OAUTH_INITIAL_SYNC_FAILED';
            throw new AccountOAuthError(failure, 'Initial mailbox import failed');
          }
          const id = encodeURIComponent(account.accountId);
          location = mobile ? `${deepLink}&status=connected&accountId=${id}` : `/?connected=${providerParam}&accountId=${id}`;
        } catch (err) {
          const failure = err instanceof AccountOAuthError || err instanceof MultiAccountSyncError ? err.code : 'OAUTH_FAILED';
          location = mobile ? `${deepLink}&status=error&code=${failure}` : `/?oauthError=${failure}`;
        }
        res.writeHead(302, { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        res.end();
        return;
      }

      // POST /v1/accounts
      if (method === 'POST' && pathname === '/v1/accounts') {
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<ConnectAccountRequest>(rawBuf);
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.email !== 'string') {
          throw new QuantMailServerError('INVALID_ACCOUNT', 'Mailbox address required', 400);
        }
        if (authenticatedOwnerId) body.ownerId = authenticatedOwnerId;
        if (authEnforced && body.ownerId) {
          const ownerId = body.ownerId.trim();
          const primary = bareAddress(body.email);
          const primaryDomain = primary ? primary.slice(primary.lastIndexOf('@') + 1) : '';
          // A platform mailbox account (or any account claiming a platform-domain address) must
          // be the caller's own address, or local delivery and sending would treat it as theirs.
          if (primary && (body.provider === 'QUANT_MOX' || isLocalMailDomain(primaryDomain))) {
            if (!ownsSenderAddress(ownerId, primary)) {
              sendJson(res, 403, {
                error: {
                  code: isLocalMailDomain(primaryDomain) ? 'LOCAL_DOMAIN_RESERVED' : 'ADDRESS_NOT_OWNED',
                  message: `Address '${primary}' is not owned by this account`,
                },
              });
              return;
            }
          }
          if (Array.isArray(body.aliases)) {
            for (const alias of body.aliases) {
              const aliasAddress = bareAddress(alias?.email);
              if (!aliasAddress || ownsSenderAddress(ownerId, aliasAddress)) continue;
              if (isLocalMailDomain(aliasAddress.slice(aliasAddress.lastIndexOf('@') + 1))) {
                sendJson(res, 403, {
                  error: { code: 'LOCAL_DOMAIN_RESERVED', message: `Alias '${aliasAddress}' is not owned by this account` },
                });
                return;
              }
              // Callers cannot self-certify an alias; unproven aliases are stored unverified, so
              // resolveSenderIdentity refuses to send as them.
              alias.verified = false;
            }
          }
        }
        const account = linkMailbox(body);
        sendJson(res, 201, { account: publicMailAccount(account) });
        return;
      }

      // GET /v1/accounts
      if (method === 'GET' && pathname === '/v1/accounts') {
        const ownerId = authenticatedOwnerId ?? resolveOwnerId(parsedUrl.searchParams.get('ownerId') ?? undefined);
        let accounts = accountSync.listAccounts(ownerId);
        if (accounts.length === 0 && sqliteStore && ownerId) {
          // Persisted accounts missing from memory are re-registered (same accountId), not faked.
          try {
            for (const row of sqliteStore.listAccounts(ownerId)) {
              try {
                restoreAccountFromRecord(row);
              } catch (error) {
                logPersistError(`restore account ${row.accountId}`, error);
              }
            }
            accounts = accountSync.listAccounts(ownerId);
          } catch (error) {
            logPersistError('list accounts', error);
          }
        }
        sendJson(res, 200, { accounts, total: accounts.length });
        return;
      }

      // POST /v1/accounts/:id/{sync,resume} — both share any running first import.
      const accountSyncMatch = /^\/v1\/accounts\/([^/]+)\/(sync|resume)$/.exec(pathname);
      if (method === 'POST' && accountSyncMatch) {
        const accountId = decodeURIComponent(accountSyncMatch[1] ?? '');
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{
          ownerId?: string;
          mailbox?: string;
          maxMessages?: number;
          forceFullResync?: boolean;
        }>(rawBuf);

        const ownerId = authenticatedOwnerId ?? (typeof body?.ownerId === 'string' ? body.ownerId : parsedUrl.searchParams.get('ownerId'))?.trim();
        if (!ownerId) throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        if (!body || typeof body !== 'object' || Array.isArray(body) || (body.mailbox !== undefined &&
            (typeof body.mailbox !== 'string' || body.mailbox.length > 512 || /[\r\n]/.test(body.mailbox)))) {
          throw new QuantMailServerError('INVALID_SYNC_REQUEST', 'Invalid sync options', 400);
        }
        const pass = await accountImports.run(ownerId, accountId, {
          resume: accountSyncMatch[2] === 'resume',
          mailbox: body.mailbox,
          maxMessages: body.maxMessages,
          forceFullResync: body.forceFullResync === true,
        });
        sendJson(res, pass.statusCode, pass.body);
        return;
      }

      // POST /v1/accounts/test  (probe credentials before connecting; nothing is saved)
      if (method === 'POST' && pathname === '/v1/accounts/test') {
        if (!authenticatedOwnerId) {
          throw new QuantMailServerError('UNAUTHORIZED', 'Authentication required', 401);
        }
        const body = parseOwnedBody<{ credentials?: unknown; provider?: string; timeoutMs?: number }>(await readRawBody(req));
        const result = await accountSync.testAccountConnection({
          credentials: body.credentials as Parameters<MultiAccountSyncEngine['testAccountConnection']>[0]['credentials'],
          provider: body.provider as Parameters<MultiAccountSyncEngine['testAccountConnection']>[0]['provider'],
          timeoutMs: body.timeoutMs,
        });
        sendJson(res, 200, { ok: result.imap.ok && result.smtp.ok, ...result });
        return;
      }

      // POST /v1/accounts/:id/test  (probe a connected account with its vaulted credentials)
      const accountTestMatch = /^\/v1\/accounts\/([^/]+)\/test$/.exec(pathname);
      if (method === 'POST' && accountTestMatch) {
        const accountId = decodeURIComponent(accountTestMatch[1] ?? '');
        const ownerId = parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || '';
        if (!ownerId.trim()) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        const result = await accountSync.testStoredAccount(ownerId.trim(), accountId);
        sendJson(res, 200, { ok: result.imap.ok && result.smtp.ok, ...result });
        return;
      }

      // DELETE /v1/accounts/:id
      const singleAccountMatch = /^\/v1\/accounts\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && singleAccountMatch) {
        const accountId = decodeURIComponent(singleAccountMatch[1] ?? '');
        const ownerId = authenticatedOwnerId ?? parsedUrl.searchParams.get('ownerId')?.trim();
        if (!ownerId) throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        const account = accountSync.disconnectAccount(accountId, ownerId);
        accountOAuth.invalidate(ownerId, account.provider);
        accountImports.invalidate(ownerId, accountId);
        persistAccount(account);
        sendJson(res, 200, { ok: true, account: publicMailAccount(account) });
        return;
      }

      // POST /v1/webhooks/mox (HMAC or bearer verified inbound Mox webhook)
      if (method === 'POST' && pathname === '/v1/webhooks/mox') {
        const rawBuf = await readRawBody(req);
        const verification = verifyAndClaimMoxWebhook('inbound', rawBuf, req);
        if (!verification.valid) {
          rejectWebhook(res, verification.reason);
          return;
        }
        if (verification.replayed) {
          sendJson(res, 200, { ok: true, duplicate: true, replayed: true });
          return;
        }
        if (verification.inProgress) {
          sendJson(res, 409, {
            error: { code: 'WEBHOOK_DELIVERY_IN_PROGRESS', message: 'This delivery is still being processed; retry later' },
          });
          return;
        }

        let ingested;
        try {
          const parsed = parseMoxIncomingWebhook(rawBuf);
          // Real Mox deliveries carry no ownerId/accountId. The envelope recipient is the only
          // routing input; any owner/account fields in the JSON body are deliberately ignored.
          const recipient = parsed.Meta.RcptTo;
          const account = findAccountForRecipient(recipient);
          if (!account) {
            verification.release();
            console.error(`[quant-mail] mox inbound: unknown recipient ${recipient.trim().toLowerCase() || '(missing)'}`);
            sendJson(res, 404, {
              error: { code: 'UNKNOWN_RECIPIENT', message: 'No mailbox matches the recipient of this delivery' },
            });
            return;
          }
          const formatAddress = (entry: { Name?: string; Address: string }): string =>
            entry.Name ? `${entry.Name} <${entry.Address}>` : entry.Address;
          ingested = inbox.ingestEmail({
            ownerId: account.ownerId,
            accountId: account.accountId,
            from: parsed.From[0] ? formatAddress(parsed.From[0]) : undefined,
            to: parsed.To.map((entry) => entry.Address),
            cc: parsed.CC.map((entry) => entry.Address),
            replyTo: parsed.ReplyTo.map((entry) => entry.Address),
            subject: parsed.Subject,
            body: parsed.Text,
            htmlBody: parsed.HTML || undefined,
            messageId: parsed.MessageID || undefined,
            inReplyTo: parsed.InReplyTo || undefined,
            references: parsed.References,
            date: parsed.Date,
          });
        } catch (error) {
          verification.release();
          throw error;
        }
        verification.complete();
        // 200 for a Message-ID this owner already has (nothing new stored), 201 for new mail.
        sendJson(res, ingested.duplicate ? 200 : 201, ingested);
        return;
      }

      // POST /v1/webhooks/mox/outgoing (handles mox delivery/bounce/suppressing webhooks)
      if (method === 'POST' && pathname === '/v1/webhooks/mox/outgoing') {
        const rawBuf = await readRawBody(req);
        // Always verified: this route writes suppressions and dispatches customer webhooks
        // for whichever owner the query names, so an unverified request must never reach it.
        const verification = verifyAndClaimMoxWebhook('outgoing', rawBuf, req);
        if (!verification.valid) {
          rejectWebhook(res, verification.reason);
          return;
        }
        if (verification.replayed) {
          sendJson(res, 200, { ok: true, duplicate: true, replayed: true });
          return;
        }
        if (verification.inProgress) {
          sendJson(res, 409, {
            error: { code: 'WEBHOOK_DELIVERY_IN_PROGRESS', message: 'This delivery is still being processed; retry later' },
          });
          return;
        }

        let parsed;
        let ownerId: string;
        try {
          parsed = parseMoxOutgoingWebhook(rawBuf);
          ownerId = parsedUrl.searchParams.get('ownerId') || parsed.Extra['ownerId'] || 'system';

          if (parsed.shouldSuppress && parsed.suppressionEntries.length > 0) {
            for (const entry of parsed.suppressionEntries) {
              developerApi.addSuppression(ownerId, entry.email, 'HARD_BOUNCE', entry.reason);
            }
          }

          const eventName = parsed.delivered ? 'email.delivered' : parsed.failed ? 'email.bounced' : 'email.sent';
          await developerApi.dispatchWebhookEvent(ownerId, eventName, {
            messageId: parsed.messageId,
            queueMsgId: parsed.queueMsgId,
            event: parsed.event,
            error: parsed.error,
            smtpCode: parsed.smtpCode,
          });
        } catch (error) {
          verification.release();
          throw error;
        }
        verification.complete();

        sendJson(res, 200, { ok: true, event: parsed.event, suppressedCount: parsed.suppressionEntries.length });
        return;
      }

      // POST /v1/mail/ingest
      if (method === 'POST' && pathname === '/v1/mail/ingest') {
        const rawBuf = await readRawBody(req);
        const signed = req.headers['x-mox-signature'] !== undefined;

        if (signed) {
          // A signed request is a system ingest: same strict check as /v1/webhooks/mox.
          const verification = moxWebhookVerifier.verify(rawBuf, req.headers);
          if (!verification.valid) {
            rejectWebhook(res, verification.reason);
            return;
          }
        }
        // Unsigned and anonymous is only reachable when requireAuth is off (dev/tests);
        // in production the auth gate above has already rejected it.

        // Raw parse: parseOwnedBody would silently rewrite a foreign ownerId instead of refusing it.
        const parsedBody = parseJsonBuffer<unknown>(rawBuf);
        if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
          sendJson(res, 400, {
            error: { code: 'INVALID_INGEST_BODY', message: 'Ingest body must be a JSON object' },
          });
          return;
        }
        const body = parsedBody as IngestEmailInput;
        if (authenticatedOwnerId) {
          // A session or API-key caller may only ingest into their own mailbox, signed or not.
          const requestedOwner = typeof body?.ownerId === 'string' ? body.ownerId.trim() : '';
          if (requestedOwner && requestedOwner !== authenticatedOwnerId) {
            sendJson(res, 403, {
              error: { code: 'OWNER_MISMATCH', message: 'Cannot ingest mail into another owner mailbox' },
            });
            return;
          }
          body.ownerId = authenticatedOwnerId;
        }
        const ingested = inbox.ingestEmail(body);
        sendJson(res, 201, ingested);
        return;
      }

      // GET /v1/mail/threads
      if (method === 'GET' && pathname === '/v1/mail/threads') {
        const rawOwnerId = parsedUrl.searchParams.get('ownerId') ?? authenticatedOwnerId;
        const ownerId = resolveOwnerId(rawOwnerId);
        const accountId = parsedUrl.searchParams.get('accountId') ?? undefined;
        const categoryParam = parsedUrl.searchParams.get('category') ?? undefined;
        const focusParam = parsedUrl.searchParams.get('focus') ?? undefined;
        const folderParam = parsedUrl.searchParams.get('folder') ?? undefined;
        const q = parsedUrl.searchParams.get('q') ?? undefined;
        const flaggedOnly = parsedUrl.searchParams.get('flaggedOnly') === 'true' ? true : undefined;
        const label = parsedUrl.searchParams.get('label')?.trim() || undefined;
        const boolParam = (name: string): true | undefined =>
          parsedUrl.searchParams.get(name) === 'true' ? true : undefined;
        const unreadFilter = boolParam('unread');
        const hasAttachmentsFilter = boolParam('hasAttachments');
        const pinnedFilter = boolParam('pinned');
        const mentionsFilter = boolParam('mentions');
        const parsePaging = (name: string, max: number): number | undefined => {
          const raw = parsedUrl.searchParams.get(name);
          if (raw === null || raw.trim() === '') return undefined;
          const value = Number(raw);
          if (!Number.isInteger(value) || value < 0 || value > max) {
            throw new QuantMailServerError('INVALID_PAGINATION', `${name} must be an integer between 0 and ${max}`, 400);
          }
          return value;
        };
        const limit = parsePaging('limit', 500);
        const offset = parsePaging('offset', 1_000_000);

        if (categoryParam && !isValidMailCategory(categoryParam)) {
          throw new QuantMailServerError('INVALID_CATEGORY', `Invalid category filter '${categoryParam}'`, 400);
        }
        if (folderParam && !isValidMailFolder(folderParam)) {
          throw new QuantMailServerError('INVALID_FOLDER', `Invalid folder filter '${folderParam}'`, 400);
        }
        // excludeFolders=TRASH,SPAM: all-folder search that leaves deleted/junk mail out.
        const excludeFolders = (parsedUrl.searchParams.get('excludeFolders') ?? '')
          .split(',')
          .map((value) => value.trim().toUpperCase())
          .filter((value) => value.length > 0);
        for (const value of excludeFolders) {
          if (!isValidMailFolder(value)) {
            throw new QuantMailServerError('INVALID_FOLDER', `Invalid excludeFolders entry '${value}'`, 400);
          }
        }
        if (focusParam && focusParam !== 'FOCUSED' && focusParam !== 'OTHER') {
          throw new QuantMailServerError('INVALID_FOCUS', `Invalid focus filter '${focusParam}'`, 400);
        }

        // mentions=true: threads whose bodies mention the owner's handle or address (e.g. "@alice").
        let mentionNeedles: string[] | undefined;
        if (mentionsFilter && ownerId) {
          const me = getUserById(ownerId);
          const needles = new Set<string>();
          if (me?.handle) needles.add(`@${me.handle.toLowerCase()}`);
          if (me?.email) needles.add(me.email.toLowerCase());
          mentionNeedles = needles.size > 0 ? [...needles] : ['@\u0000'];
        } else if (mentionsFilter) {
          mentionNeedles = ['@\u0000'];
        }
        const threadFilters = {
          ownerId,
          accountId,
          category: categoryParam as MailCategory | undefined,
          focus: focusParam as 'FOCUSED' | 'OTHER' | undefined,
          folder: folderParam as MailFolder | undefined,
          ...(excludeFolders.length > 0 ? { excludeFolders: excludeFolders as MailFolder[] } : {}),
          q,
          flaggedOnly,
          label,
          ...(unreadFilter ? { unread: true } : {}),
          ...(hasAttachmentsFilter ? { hasAttachments: true } : {}),
          ...(pinnedFilter ? { pinned: true } : {}),
          ...(mentionNeedles ? { mentions: mentionNeedles } : {}),
        };
        // Opt-in keyset paging (`cursor`, or `paging=keyset` to start a walk). It is served from the
        // sqlite store only, so an offset page and a keyset cursor can never be mixed: the default
        // response (in-memory, offset paging) never carries `nextCursor`, and `offset` is ignored here.
        const cursorParam = parsedUrl.searchParams.get('cursor')?.trim() || undefined;
        if (cursorParam !== undefined || parsedUrl.searchParams.get('paging') === 'keyset') {
          if (!sqliteStore || !ownerId) {
            throw new QuantMailServerError('INVALID_PAGINATION', 'Cursor paging is not available for this request', 400);
          }
          const sqlFilters = {
            ownerId,
            ...(accountId ? { accountId } : {}),
            folder: folderParam,
            ...(excludeFolders.length > 0 ? { excludeFolders } : {}),
            category: categoryParam,
            flaggedOnly,
            q,
            ...(unreadFilter ? { unreadOnly: true } : {}),
            ...(hasAttachmentsFilter ? { hasAttachments: true } : {}),
            ...(label ? { label } : {}),
            ...(pinnedFilter ? { pinned: true } : {}),
            ...(mentionNeedles ? { mentions: mentionNeedles } : {}),
          };
          let page: ReturnType<typeof sqliteStore.listThreadsPage>;
          try {
            page = sqliteStore.listThreadsPage({
              ...sqlFilters,
              focus: focusParam,
              ...(limit !== undefined ? { limit } : {}),
              ...(cursorParam ? { cursor: cursorParam } : {}),
            });
          } catch (error) {
            if (error instanceof SqliteStoreError && error.code === 'INVALID_CURSOR') {
              throw new QuantMailServerError('INVALID_PAGINATION', 'cursor is invalid', 400);
            }
            throw error;
          }
          sendJson(res, 200, {
            threads: page.threads.map(sqlThreadToListItem),
            total: sqliteStore.countThreads({ ...sqlFilters, focus: focusParam }),
            focusCounts:
              typeof sqliteStore.countThreadsByFocus === 'function'
                ? sqliteStore.countThreadsByFocus(sqlFilters)
                : { all: page.threads.length, focused: 0, other: 0 },
            nextCursor: page.nextCursor,
          });
          return;
        }

        let threads = inbox.listThreads({ ...threadFilters, limit, offset });
        let total =
          ownerId && typeof inbox.countThreads === 'function'
            ? inbox.countThreads(ownerId, threadFilters)
            : threads.length;
        const { focus: _focusIgnored, ...focusCountFilters } = threadFilters;
        let focusCounts =
          typeof inbox.countFocusBuckets === 'function'
            ? inbox.countFocusBuckets(ownerId ?? '', focusCountFilters)
            : { all: total, focused: 0, other: 0 };

        if (threads.length === 0 && sqliteStore && ownerId) {
          try {
            const sqlThreads = sqliteStore.listThreads({
              ownerId,
              ...(accountId ? { accountId } : {}),
              folder: folderParam as any,
              ...(excludeFolders.length > 0 ? { excludeFolders } : {}),
              category: categoryParam as any,
              focus: focusParam as any,
              flaggedOnly,
              q,
              ...(unreadFilter ? { unreadOnly: true } : {}),
              ...(hasAttachmentsFilter ? { hasAttachments: true } : {}),
              ...(label ? { label } : {}),
              ...(pinnedFilter ? { pinned: true } : {}),
              ...(mentionNeedles ? { mentions: mentionNeedles } : {}),
              // The client's explicit limit/offset apply to this fallback too (they used to be dropped).
              ...(limit !== undefined ? { limit } : {}),
              ...(offset !== undefined ? { offset } : {}),
            } as any);
            if (sqlThreads.length > 0) {
              threads = sqlThreads.map(sqlThreadToListItem);
              total = threads.length;
              if (typeof sqliteStore.countThreadsByFocus === 'function') {
                focusCounts = sqliteStore.countThreadsByFocus({
                  ownerId,
                  ...(accountId ? { accountId } : {}),
                  folder: folderParam as any,
                  ...(excludeFolders.length > 0 ? { excludeFolders } : {}),
                  category: categoryParam as any,
                  flaggedOnly,
                  q,
                  ...(unreadFilter ? { unreadOnly: true } : {}),
                  ...(hasAttachmentsFilter ? { hasAttachments: true } : {}),
                  ...(label ? { label } : {}),
                  ...(pinnedFilter ? { pinned: true } : {}),
                  ...(mentionNeedles ? { mentions: mentionNeedles } : {}),
                } as any);
              }
            }
          } catch {
            // Ignore SQLite fallback errors
          }
        }

        sendJson(res, 200, { threads, total, focusCounts });
        return;
      }

      // GET /v1/mail/threads/:threadId
      const singleThreadMatch = /^\/v1\/mail\/threads\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && singleThreadMatch) {
        const threadId = decodeURIComponent(singleThreadMatch[1] ?? '');
        const rawOwnerId = parsedUrl.searchParams.get('ownerId') ?? authenticatedOwnerId;
        const ownerId = resolveOwnerId(rawOwnerId);
        if (ownerId) ensureThreadLoaded(ownerId, threadId);
        const thread = inbox.getThread(threadId, ownerId);
        if (!thread) {
          throw new QuantMailServerError('THREAD_NOT_FOUND', `Thread '${threadId}' not found`, 404);
        }

        // Opt-in message paging (`messageLimit` and/or `messageCursor`). Without either, the full
        // thread is returned exactly as before. A page is read from the sqlite store, so a cursor
        // from one store is never applied to another: without a persisted copy it is a 400.
        const rawMessageLimit = parsedUrl.searchParams.get('messageLimit');
        const messageCursor = parsedUrl.searchParams.get('messageCursor')?.trim() || undefined;
        const wantsMessagePaging = (rawMessageLimit !== null && rawMessageLimit.trim() !== '') || messageCursor !== undefined;
        if (wantsMessagePaging) {
          let messageLimit: number | undefined;
          if (rawMessageLimit !== null && rawMessageLimit.trim() !== '') {
            messageLimit = Number(rawMessageLimit);
            if (!Number.isInteger(messageLimit) || messageLimit < 1 || messageLimit > 1000) {
              throw new QuantMailServerError('INVALID_PAGINATION', 'messageLimit must be an integer between 1 and 1000', 400);
            }
          }
          const row = sqliteStore?.getThread(threadId);
          if (!sqliteStore || !row || row.ownerId !== thread.ownerId) {
            if (messageCursor !== undefined) {
              throw new QuantMailServerError('INVALID_PAGINATION', 'messageCursor is not available for this thread', 400);
            }
            // Nothing persisted to page through: the whole thread is already the complete answer.
            sendJson(res, 200, { thread, messagesNextCursor: null });
            return;
          }
          let page: ReturnType<typeof sqliteStore.listMessagesByThreadPage>;
          try {
            page = sqliteStore.listMessagesByThreadPage(threadId, {
              ...(messageLimit !== undefined ? { limit: messageLimit } : {}),
              ...(messageCursor ? { cursor: messageCursor } : {}),
            });
          } catch (error) {
            if (error instanceof SqliteStoreError && error.code === 'INVALID_CURSOR') {
              throw new QuantMailServerError('INVALID_PAGINATION', 'messageCursor is invalid', 400);
            }
            throw error;
          }
          sendJson(res, 200, {
            thread: { ...thread, messages: page.messages.map((m) => recordToMessage(m, row)) },
            messagesNextCursor: page.nextCursor,
          });
          return;
        }
        sendJson(res, 200, { thread });
        return;
      }

      // PATCH /v1/mail/threads/:threadId (unread, flagged, folder moves)
      if (method === 'PATCH' && singleThreadMatch) {
        const threadId = decodeURIComponent(singleThreadMatch[1] ?? '');
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{
          ownerId?: string;
          unread?: boolean;
          flagged?: boolean;
          pinned?: unknown;
          folder?: MailFolder;
        }>(rawBuf);

        // Resolve handle -> user id once so the load and the ownership check use the same owner.
        const ownerId = resolveOwnerId(body.ownerId?.trim() || authenticatedOwnerId || '') ?? '';
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        if (body.pinned !== undefined && typeof body.pinned !== 'boolean') {
          throw new QuantMailServerError('INVALID_PINNED', 'pinned must be a boolean', 400);
        }
        ensureThreadLoaded(ownerId, threadId);
        const thread = inbox.updateThreadState(ownerId, threadId, {
          unread: body.unread,
          flagged: body.flagged,
          pinned: body.pinned,
          folder: body.folder,
        });
        sendJson(res, 200, { thread });
        return;
      }

      // DELETE /v1/mail/threads/:threadId (permanent; only from TRASH or SPAM, else 409 NOT_IN_TRASH)
      if (method === 'DELETE' && singleThreadMatch) {
        const threadId = decodeURIComponent(singleThreadMatch[1] ?? '');
        const ownerId = resolveOwnerId(parsedUrl.searchParams.get('ownerId') ?? authenticatedOwnerId);
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        ensureThreadLoaded(ownerId, threadId);
        inbox.deleteThreadPermanently(ownerId, threadId);
        sendJson(res, 200, { ok: true, threadId });
        return;
      }

      // POST /v1/mail/folders/:folder/empty (TRASH | SPAM) -> { deleted }
      const emptyFolderMatch = /^\/v1\/mail\/folders\/([^/]+)\/empty$/.exec(pathname);
      if (method === 'POST' && emptyFolderMatch) {
        const folderName = decodeURIComponent(emptyFolderMatch[1] ?? '').toUpperCase();
        if (folderName !== 'TRASH' && folderName !== 'SPAM') {
          throw new QuantMailServerError('INVALID_FOLDER', 'Only TRASH and SPAM can be emptied', 400);
        }
        const ownerId = resolveOwnerId(parsedUrl.searchParams.get('ownerId') ?? authenticatedOwnerId);
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        if (sqliteStore) {
          try {
            for (const row of sqliteStore.listThreads({ ownerId, folder: folderName as any } as any)) {
              ensureThreadLoaded(ownerId, row.threadId);
            }
          } catch {
            // Fall back to in-memory state only.
          }
        }
        const deleted = inbox.emptyFolder(ownerId, folderName as MailFolder);
        sendJson(res, 200, { deleted });
        return;
      }

      // POST /v1/mail/threads/:threadId/snooze
      const snoozeMatch = /^\/v1\/mail\/threads\/([^/]+)\/snooze$/.exec(pathname);
      if (method === 'POST' && snoozeMatch) {
        const threadId = decodeURIComponent(snoozeMatch[1] ?? '');
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{ ownerId?: string; snoozeUntil?: string }>(rawBuf);
        const ownerId = body.ownerId?.trim() || authenticatedOwnerId || '';
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        if (!body.snoozeUntil?.trim()) {
          throw new QuantMailServerError('INVALID_SNOOZE_TIME', 'snoozeUntil ISO timestamp is required', 400);
        }
        ensureThreadLoaded(resolveOwnerId(ownerId) ?? ownerId, threadId);
        const thread = inbox.snoozeThread(ownerId, threadId, body.snoozeUntil.trim());
        sendJson(res, 200, { thread });
        return;
      }

      // PATCH /v1/mail/threads/:threadId/category
      const categoryMatch = /^\/v1\/mail\/threads\/([^/]+)\/category$/.exec(pathname);
      if (method === 'PATCH' && categoryMatch) {
        const threadId = decodeURIComponent(categoryMatch[1] ?? '');
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<ReassignCategoryBody>(rawBuf);

        const ownerId = body.ownerId?.trim() || authenticatedOwnerId || '';
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        if (!isValidMailCategory(body.category)) {
          throw new QuantMailServerError('INVALID_CATEGORY', `Invalid category '${String(body.category)}'`, 400);
        }

        ensureThreadLoaded(resolveOwnerId(ownerId) ?? ownerId, threadId);
        const updated = inbox.reassignThreadCategory(ownerId, threadId, body.category, {
          learnSenderOverride: body.learnSenderOverride,
        });
        sendJson(res, 200, updated);
        return;
      }

      // POST /v1/mail/threads/:threadId/labels {add?: string[], remove?: string[]}
      const threadLabelsMatch = /^\/v1\/mail\/threads\/([^/]+)\/labels$/.exec(pathname);
      if (method === 'POST' && threadLabelsMatch) {
        const threadId = decodeURIComponent(threadLabelsMatch[1] ?? '');
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{ ownerId?: string; add?: unknown; remove?: unknown }>(rawBuf);
        const ownerId = body.ownerId?.trim() || authenticatedOwnerId || '';
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        const isStringList = (value: unknown): value is string[] =>
          Array.isArray(value) && value.every((item) => typeof item === 'string');
        if ((body.add !== undefined && !isStringList(body.add)) || (body.remove !== undefined && !isStringList(body.remove))) {
          throw new QuantMailServerError('INVALID_LABELS', 'add and remove must be arrays of strings', 400);
        }
        ensureThreadLoaded(resolveOwnerId(ownerId) ?? ownerId, threadId);
        const thread = inbox.setThreadLabels(ownerId, threadId, { add: body.add, remove: body.remove });
        sendJson(res, 200, { thread });
        return;
      }

      // POST /v1/mail/threads/:threadId/report {reason: SPAM|PHISHING|ABUSE|OTHER, note?}
      const threadReportMatch = /^\/v1\/mail\/threads\/([^/]+)\/report$/.exec(pathname);
      if (method === 'POST' && threadReportMatch) {
        const threadId = decodeURIComponent(threadReportMatch[1] ?? '');
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{ ownerId?: string; reason?: string; note?: string }>(rawBuf);
        const ownerId = body.ownerId?.trim() || authenticatedOwnerId || '';
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        ensureThreadLoaded(resolveOwnerId(ownerId) ?? ownerId, threadId);
        const result = inbox.reportThread(ownerId, threadId, {
          reason: (body.reason ?? 'SPAM') as ThreadReportReason,
          note: typeof body.note === 'string' ? body.note : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      // POST /v1/mail/threads/:threadId/move {folder: INBOX|ARCHIVE|TRASH|SPAM} (web + mobile Archive/Delete/Spam)
      const threadMoveMatch = /^\/v1\/mail\/threads\/([^/]+)\/move$/.exec(pathname);
      if (method === 'POST' && threadMoveMatch) {
        const threadId = decodeURIComponent(threadMoveMatch[1] ?? '');
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{ ownerId?: string; folder?: unknown }>(rawBuf);
        const ownerId = resolveOwnerId(body.ownerId?.trim() || authenticatedOwnerId || '') ?? '';
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        const folder = typeof body.folder === 'string' ? body.folder.trim().toUpperCase() : '';
        if (!(THREAD_MOVE_FOLDERS as readonly string[]).includes(folder)) {
          throw new QuantMailServerError(
            'INVALID_FOLDER',
            `folder must be one of: ${THREAD_MOVE_FOLDERS.join(', ')}`,
            400,
          );
        }
        ensureThreadLoaded(ownerId, threadId);
        const thread = inbox.updateThreadState(ownerId, threadId, { folder: folder as MailFolder });
        sendJson(res, 200, { thread });
        return;
      }

      // GET /v1/contacts?q=&limit= (ranked recipients/senders for compose autocomplete)
      if (method === 'GET' && pathname === '/v1/contacts') {
        const ownerId = (parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || '').trim();
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        const limitRaw = Number(parsedUrl.searchParams.get('limit') ?? '20');
        const selfAddresses = accountSync.listAccounts(ownerId).map((account) => account.email);
        const contactLimit = Math.min(100, Math.max(1, Math.floor(Number.isFinite(limitRaw) ? limitRaw : 20)));
        const contactQuery = parsedUrl.searchParams.get('q') ?? undefined;
        const mailContacts = inbox.listContacts(ownerId, {
          q: contactQuery,
          limit: contactLimit,
          selfAddresses,
        });
        // Saved People contacts rank first; mail-derived stats fill the rest (deduped by address).
        const nowIso = new Date().toISOString();
        const byEmail = new Map(mailContacts.map((c) => [c.email.toLowerCase(), c]));
        const saved = peopleRoutes.searchSaved(ownerId, contactQuery, contactLimit).map((s) => {
          const stats = byEmail.get(s.email.toLowerCase());
          return {
            email: s.email,
            name: s.name || stats?.name,
            count: stats?.count ?? 0,
            lastContactedAt: stats?.lastContactedAt ?? nowIso,
            score: (stats?.score ?? 0) + 1_000,
            saved: true,
          };
        });
        const savedEmails = new Set(saved.map((s) => s.email.toLowerCase()));
        const contacts = [...saved, ...mailContacts.filter((c) => !savedEmails.has(c.email.toLowerCase()))].slice(
          0,
          contactLimit,
        );
        sendJson(res, 200, { contacts, total: contacts.length });
        return;
      }

      // GET /v1/export (GDPR-style JSON export of the caller's mailbox data)
      if (method === 'GET' && pathname === '/v1/export') {
        const ownerId = (authenticatedOwnerId || parsedUrl.searchParams.get('ownerId') || '').trim();
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        const data = inbox.exportUserData(ownerId);
        const accounts = accountSync.listAccounts(ownerId).map((account) => ({
          accountId: account.accountId,
          provider: account.provider,
          email: account.email,
          displayName: account.displayName,
        }));
        res.setHeader('Content-Disposition', `attachment; filename="quantmail-export-${data.exportedAt.slice(0, 10)}.json"`);
        sendJson(res, 200, { ...data, accounts });
        return;
      }

      // POST /v1/mail/drafts
      if (method === 'POST' && pathname === '/v1/mail/drafts') {
        const rawBuf = await readRawBody(req, MAX_MAIL_BODY_BYTES);
        const body = parseOwnedBody<CreateDraftHttpBody>(rawBuf);
        const ownerId = body.ownerId?.trim() || authenticatedOwnerId || '';
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }

        const identity = resolveOutboundIdentity({
          ownerId,
          accountId: body.accountId,
          from: body.from,
          replyToHeaders: body.replyToHeaders,
        });

        if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
          throw new QuantMailServerError('INVALID_ATTACHMENT', 'attachments must be an array', 400);
        }
        if (body.attachments && body.attachments.length > 0) {
          assertAttachmentsWithinLimit(
            body.attachments.map((att) => ({
              filename: typeof att?.filename === 'string' ? att.filename : '',
              contentType: att?.contentType,
              content: typeof att?.contentBase64 === 'string' ? att.contentBase64 : '',
            })),
          );
        }

        const draftInput: CreateDraftInput = {
          ownerId,
          accountId: identity.accountId,
          from: identity.from,
          to: body.to,
          cc: body.cc,
          bcc: body.bcc,
          subject: body.subject,
          body: body.body,
          htmlBody: body.htmlBody,
          attachments: Array.isArray(body.attachments) && body.attachments.length > 0 ? body.attachments : undefined,
          inReplyTo: body.inReplyTo,
          references: body.references,
          threadId: body.threadId,
          importance: parseMailImportance(body.importance),
        };

        const draft = inbox.createDraft(draftInput);
        sendJson(res, 201, { draft });
        return;
      }

      // GET /v1/mail/drafts
      if (method === 'GET' && pathname === '/v1/mail/drafts') {
        const ownerId = parsedUrl.searchParams.get('ownerId') ?? authenticatedOwnerId;
        const drafts = inbox.listDrafts(ownerId);
        sendJson(res, 200, { drafts, total: drafts.length });
        return;
      }

      // GET /v1/mail/drafts/:id
      const singleDraftMatch = /^\/v1\/mail\/drafts\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && singleDraftMatch) {
        const draftId = decodeURIComponent(singleDraftMatch[1] ?? '');
        const ownerId = (parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || '').trim();
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        const draft = inbox.getOwnedDraft(ownerId, draftId);
        if (!draft) {
          throw new QuantMailServerError('DRAFT_NOT_FOUND', `Draft '${draftId}' not found`, 404);
        }
        sendJson(res, 200, { draft });
        return;
      }

      // PATCH /v1/mail/drafts/:id
      if (method === 'PATCH' && singleDraftMatch) {
        const draftId = decodeURIComponent(singleDraftMatch[1] ?? '');
        const rawBuf = await readRawBody(req, MAX_MAIL_BODY_BYTES);
        const body = parseOwnedBody<UpdateDraftInput & { ownerId?: string }>(rawBuf);
        const ownerId = body.ownerId?.trim() || authenticatedOwnerId || '';
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
          throw new QuantMailServerError('INVALID_ATTACHMENT', 'attachments must be an array', 400);
        }
        if (body.attachments && body.attachments.length > 0) {
          assertAttachmentsWithinLimit(
            body.attachments.map((att) => ({
              filename: typeof att?.filename === 'string' ? att.filename : '',
              contentType: att?.contentType,
              content: typeof att?.contentBase64 === 'string' ? att.contentBase64 : '',
            })),
          );
        }
        const draft = inbox.updateDraft(draftId, ownerId, body);
        sendJson(res, 200, { draft });
        return;
      }

      // DELETE /v1/mail/drafts/:id
      if (method === 'DELETE' && singleDraftMatch) {
        const draftId = decodeURIComponent(singleDraftMatch[1] ?? '');
        const ownerId = parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || '';
        if (!ownerId.trim()) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        const deleted = inbox.deleteDraft(draftId, ownerId.trim());
        if (!deleted) {
          throw new QuantMailServerError('DRAFT_NOT_FOUND', `Draft '${draftId}' not found`, 404);
        }
        sendJson(res, 200, { ok: true, draftId });
        return;
      }

      // GET /v1/mail/scheduled
      if (method === 'GET' && pathname === '/v1/mail/scheduled') {
        const ownerId = parsedUrl.searchParams.get('ownerId') ?? authenticatedOwnerId;
        const statusParam = parsedUrl.searchParams.get('status') as ScheduledSendJob['status'] | undefined;
        const jobs = inbox.listScheduledSends(ownerId, statusParam);
        sendJson(res, 200, { jobs, total: jobs.length });
        return;
      }

      // GET /v1/mail/scheduled/:id (slim status; clients poll it after an undo-send window)
      const scheduledMatch = /^\/v1\/mail\/scheduled\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && scheduledMatch) {
        const jobId = decodeURIComponent(scheduledMatch[1] ?? '');
        const ownerId = parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || '';
        if (!ownerId.trim()) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        const job = inbox.getScheduledSendStatus(ownerId.trim(), jobId);
        if (!job) {
          throw new QuantMailServerError('SCHEDULED_SEND_NOT_FOUND', `Scheduled send '${jobId}' not found`, 404);
        }
        sendJson(res, 200, { job });
        return;
      }

      // DELETE /v1/mail/scheduled/:id
      if (method === 'DELETE' && scheduledMatch) {
        const jobId = decodeURIComponent(scheduledMatch[1] ?? '');
        const ownerId = parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || '';
        if (!ownerId.trim()) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        const job = inbox.cancelScheduledSend(jobId, ownerId.trim());
        sendJson(res, 200, { ok: true, job });
        return;
      }

      // POST /v1/mail/send
      if (method === 'POST' && pathname === '/v1/mail/send') {
        const rawBuf = await readRawBody(req, MAX_MAIL_BODY_BYTES);
        const body = parseOwnedBody<SendEmailHttpBody>(rawBuf);
        const ownerId = body.ownerId?.trim() || authenticatedOwnerId || '';
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        if (!Array.isArray(body.to) || body.to.length === 0) {
          throw new QuantMailServerError('INVALID_RECIPIENTS', 'At least one "to" recipient is required', 400);
        }
        // Captured here: the Array.isArray narrowing of body.to does not carry into the closure below.
        const recipients: string[] = body.to;

        // Idempotency-Key: a matching retry replays the stored response before any other step
        // (it only returns this owner's own earlier result and sends nothing). Non-2xx results
        // and thrown errors are not stored, so a failed send can be retried with the same key.
        const idempotencyKey = normalizeIdempotencyKey(req.headers['idempotency-key'], body.idempotencyKey);
        await runIdempotentSend(res, { ownerId, route: 'POST /v1/mail/send', key: idempotencyKey, body }, async () => {
        // Gate POST /v1/mail/send: Fail closed 403 APPROVAL_REQUIRED if x-quant-mcp-caller: true or requireApprovalGrant is enabled
        // An access token always counts as an agent: it cannot send without a grant.
        const isMcpCaller =
          req.headers['x-quant-mcp-caller'] === 'true' || deps.requireApprovalGrant === true || oauthAccess !== undefined;
        if (isMcpCaller || body.approvalGrantId !== undefined) {
          const check = approvalGrants.verifyGrant(
            body.approvalGrantId,
            'mail_send',
            ownerId,
            body as unknown as Record<string, unknown>,
          );
          if (!check.valid) {
            return {
              statusCode: 403,
              body: {
                error: {
                  code: 'APPROVAL_REQUIRED',
                  reason: check.reason,
                  message: `Destructive mail send failed closed (${check.reason}): a verified approvalGrantId is required.`,
                },
              },
            };
          }
        }

        const identity = resolveOutboundIdentity({
          ownerId,
          accountId: body.accountId,
          from: body.from,
          replyToHeaders: body.replyToHeaders,
        });

        if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
          throw new QuantMailServerError('INVALID_ATTACHMENT', 'attachments must be an array', 400);
        }
        // 400 for a missing filename / bad base64, 413 when the decoded total exceeds 20 MiB.
        assertAttachmentsWithinLimit(
          (body.attachments ?? []).map((att) => ({
            filename: typeof att?.filename === 'string' ? att.filename : '',
            contentType: att?.contentType,
            content: typeof att?.contentBase64 === 'string' ? att.contentBase64 : '',
          })),
        );

        // Everything that can still reject the request with a 400 runs before the quota is reserved.
        const importance = parseMailImportance(body.importance);
        let undoDelay: number | undefined;
        if (body.undoSendSeconds !== undefined && body.undoSendSeconds !== null) {
          undoDelay = Number(body.undoSendSeconds);
          if (!Number.isInteger(undoDelay) || undoDelay < 1 || undoDelay > 60) {
            throw new QuantMailServerError('INVALID_UNDO_WINDOW', 'undoSendSeconds must be an integer between 1 and 60', 400);
          }
          if (body.scheduledAt) {
            throw new QuantMailServerError('INVALID_UNDO_WINDOW', 'undoSendSeconds cannot be combined with scheduledAt', 400);
          }
        }

        // Per-owner send quota (429 + Retry-After). Reached only for a request that would send, so
        // approval failures, validation errors and idempotent replays do not use any of it.
        const quota = reserveSend(ownerId);

        const sendInput = {
          ownerId,
          accountId: identity.accountId,
          from: identity.from,
          to: recipients,
          cc: body.cc,
          bcc: body.bcc,
          subject: body.subject ?? '',
          body: body.body ?? '',
          htmlBody: body.htmlBody,
          inReplyTo: body.inReplyTo,
          references: body.references,
          draftId: body.draftId,
          attachments: Array.isArray(body.attachments) && body.attachments.length > 0 ? body.attachments : undefined,
          approvalGrantId: body.approvalGrantId,
          importance,
        };
        // An approved send takes draft files and importance as they were at approval, never later edits.
        const grantId = body.approvalGrantId;
        if (grantId) {
          Object.assign(
            sendInput,
            approvedDraftFields(inbox, approvalGrants.getApprovedDraft(grantId), ownerId, sendInput),
          );
          if (!approvalGrants.consumeGrant(grantId)) {
            quota.refund();
            return {
              statusCode: 403,
              body: {
                error: { code: 'APPROVAL_REQUIRED', reason: 'GRANT_ALREADY_USED', message: 'This approval was already used' },
              },
            };
          }
        }
        const failed = (error: unknown): never => {
          quota.refund();
          if (grantId) approvalGrants.releaseGrant(grantId);
          throw error;
        };

        // Undo send: hold the message for N seconds; the client cancels with
        // POST /v1/mail/send/:jobId/undo. A timer dispatches it as soon as it is due.
        if (undoDelay !== undefined) {
          const delay = undoDelay;
          let pending: Awaited<ReturnType<typeof inbox.createPendingSend>>;
          try {
            pending = await inbox.createPendingSend(ownerId, sendInput, { delaySeconds: delay });
          } catch (error) {
            return failed(error);
          }
          const dispatchTimer = setTimeout(() => {
            inbox.processDueScheduledSends(new Date(), moxClient).catch((error: unknown) => {
              console.error(`[quant-mail] undo-send dispatch failed: ${error instanceof Error ? error.message : String(error)}`);
            });
          }, delay * 1000 + 250);
          dispatchTimer.unref();
          return { statusCode: 202, body: pending };
        }

        const result = await inbox
          .queueOrSendEmail({ ...sendInput, scheduledAt: body.scheduledAt }, moxClient)
          .catch(failed);

        return { statusCode: result.status === 'SCHEDULED' ? 202 : 201, body: result };
        });
        return;
      }

      // POST /v1/mail/send/:jobId/undo (cancel a held undo-send before it goes out)
      const undoSendMatch = /^\/v1\/mail\/send\/([^/]+)\/undo$/.exec(pathname);
      if (method === 'POST' && undoSendMatch) {
        const jobId = decodeURIComponent(undoSendMatch[1] ?? '');
        const rawBuf = await readRawBody(req);
        const body = rawBuf.length > 0 ? parseOwnedBody<{ ownerId?: string }>(rawBuf) : {};
        const ownerId = body.ownerId?.trim() || authenticatedOwnerId || '';
        if (!ownerId) {
          throw new QuantMailServerError('INVALID_OWNER_ID', 'ownerId is required', 400);
        }
        if (!inbox.cancelPendingSend(ownerId, jobId)) {
          throw new QuantMailServerError('UNDO_WINDOW_CLOSED', 'This message has already been sent or cannot be undone', 409);
        }
        sendJson(res, 200, { ok: true, jobId, status: 'CANCELLED' });
        return;
      }

      // POST /v1/mail/ai/assist (smart reply suggestions, thread summary, draft rewrite)
      if (method === 'POST' && pathname === '/v1/mail/ai/assist') {
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<AiAssistHttpBody>(rawBuf);
        const ownerId = body.ownerId?.trim() || authenticatedOwnerId || 'system';

        let subject = body.subject ?? '';
        let content = body.body ?? '';

        if (body.threadId) {
          ensureThreadLoaded(ownerId, body.threadId);
          const thread = inbox.getThread(body.threadId, ownerId);
          if (thread && thread.messages.length > 0) {
            subject = subject || thread.subject;
            content = content || thread.messages.map((m) => `${m.from}: ${m.body}`).join('\n\n');
          }
        }

        if (body.action === 'reply_suggestions') {
          const lower = `${subject} ${content}`.toLowerCase();
          let suggestions = [
            'Thank you for the update!',
            'Received, will review and follow up shortly.',
            'Got it, thanks for letting me know.',
          ];

          if (lower.includes('meet') || lower.includes('coffee') || lower.includes('sync') || lower.includes('call') || lower.includes('time')) {
            suggestions = [
              "Sounds good! What time works best for you?",
              "Thanks for reaching out! Let me check my calendar and get back to you.",
              "I'm booked then, but could we reschedule for later this week?",
            ];
          } else if (lower.includes('review') || lower.includes('pr') || lower.includes('deploy') || lower.includes('code')) {
            suggestions = [
              "Looks solid! Approved.",
              "Thanks for the update. Reviewing the changes right now.",
              "Could you share a bit more context on the rollout plan?",
            ];
          }

          sendJson(res, 200, {
            ok: true,
            action: 'reply_suggestions',
            suggestions,
          });
          return;
        }

        if (body.action === 'summary') {
          const keyPoints = content
            ? content.split('\n').filter((l) => l.trim().length > 15).slice(0, 4)
            : ['No message content provided for summarization.'];
          const summaryText = content
            ? `Summary for "${subject || 'Conversation'}": ${content.slice(0, 150)}...`
            : 'No content to summarize.';

          sendJson(res, 200, {
            ok: true,
            action: 'summary',
            summary: summaryText,
            keyPoints,
            actionItems: ['Follow up with participants', 'Confirm schedule if applicable'],
          });
          return;
        }

        if (body.action === 'rewrite') {
          const style = body.style ?? 'formal';
          const original = body.prompt || content || '';
          let rewritten = original;

          if (style === 'formal') {
            rewritten = `Dear Team,\n\nI hope this message finds you well. ${original}\n\nThank you for your consideration.\n\nBest regards,`;
          } else if (style === 'concise') {
            rewritten = original.replace(/I am writing to let you know that\s*/gi, '').replace(/\b(?:very|really|actually|just)\b\s*/gi, '').trim();
          } else if (style === 'friendly') {
            rewritten = `Hi there!\n\n${original}\n\nCheers!`;
          } else if (style === 'elaborate') {
            rewritten = `Hello,\n\nIn addition to the previous context, ${original}\n\nPlease let me know if any further clarification is required.`;
          }

          sendJson(res, 200, {
            ok: true,
            action: 'rewrite',
            style,
            rewritten,
          });
          return;
        }

        sendJson(res, 400, {
          error: { code: 'INVALID_AI_ACTION', message: `Unknown AI assist action '${String(body.action)}'` },
        });
        return;
      }

      // Suppressions endpoints
      // GET /v1/suppressions
      if (method === 'GET' && pathname === '/v1/suppressions') {
        const ownerId = parsedUrl.searchParams.get('ownerId') ?? authenticatedOwnerId ?? 'developer';
        const suppressions = developerApi.listSuppressions(ownerId);
        sendJson(res, 200, { suppressions, total: suppressions.length });
        return;
      }

      // POST /v1/suppressions
      if (method === 'POST' && pathname === '/v1/suppressions') {
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{ ownerId?: string; email?: string; reason?: string }>(rawBuf);
        const ownerId = body.ownerId?.trim() || authenticatedOwnerId || 'developer';
        if (!body.email?.trim()) {
          throw new QuantMailServerError('INVALID_EMAIL', 'Field "email" is required', 400);
        }
        const suppression = developerApi.addSuppression(ownerId, body.email.trim(), (body.reason as any) ?? 'MANUAL');
        sendJson(res, 201, { suppression });
        return;
      }

      // DELETE /v1/suppressions/:email
      const suppressionEmailMatch = /^\/v1\/suppressions\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && suppressionEmailMatch) {
        const email = decodeURIComponent(suppressionEmailMatch[1] ?? '');
        const ownerId = parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || 'developer';
        const deleted = developerApi.deleteSuppression(ownerId, email);
        sendJson(res, 200, { ok: true, email, deleted });
        return;
      }

      // POST /v1/domains/dns-check (Domain DNS evaluation)
      if (method === 'POST' && pathname === '/v1/domains/dns-check') {
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<DnsCheckBody>(rawBuf);
        if (!body.domain?.trim()) {
          throw new QuantMailServerError('INVALID_DOMAIN', 'Field "domain" is required', 400);
        }
        const report = evaluateDomainDnsRecords(body.domain, body.records ?? {});
        sendJson(res, 200, report);
        return;
      }

      // =========================================================================
      // Full Resend-Compatible Developer API
      // =========================================================================

      // POST /v1/emails (Send Transactional Email)
      if (method === 'POST' && pathname === '/v1/emails') {
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<ResendEmailInput & { ownerId?: string }>(rawBuf);
        const ownerId = body.ownerId?.trim() || authenticatedOwnerId || 'developer';
        if (authEnforced && !ownsSenderAddress(ownerId, body.from)) {
          throw new DeveloperApiError(
            'UNAUTHORIZED_FROM_ALIAS',
            'The "from" address must be your own mailbox or on a domain you verified',
            403,
          );
        }

        const idempotencyKey = normalizeIdempotencyKey(req.headers['idempotency-key'], body.idempotencyKey);
        await runIdempotentSend(res, { ownerId, route: 'POST /v1/emails', key: idempotencyKey, body }, async () => {
          const quota = reserveSend(ownerId);
          try {
            return {
              statusCode: 201,
              body: await developerApi.sendTransactionalEmail(body, moxClient, {
                ownerId,
                apiKey: authenticatedApiKey,
              }),
            };
          } catch (error) {
            quota.refund();
            throw error;
          }
        });
        return;
      }

      // POST /v1/emails/batch (Send Batch Emails)
      if (method === 'POST' && pathname === '/v1/emails/batch') {
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<ResendEmailInput[] | { emails: ResendEmailInput[]; ownerId?: string }>(rawBuf);
        const emailList = Array.isArray(body) ? body : body.emails;
        const ownerId = (!Array.isArray(body) ? body.ownerId?.trim() : undefined) || authenticatedOwnerId || 'developer';

        if (!Array.isArray(emailList) || emailList.length === 0) {
          throw new DeveloperApiError('INVALID_BATCH', 'Payload must contain a non-empty array of emails', 400);
        }
        if (authEnforced && emailList.some((email) => !ownsSenderAddress(ownerId, email?.from))) {
          throw new DeveloperApiError(
            'UNAUTHORIZED_FROM_ALIAS',
            'Every "from" address must be your own mailbox or on a domain you verified',
            403,
          );
        }

        // The batch body may be a bare array, so the key comes from the Idempotency-Key header
        // (or `idempotencyKey` when the object form { emails, idempotencyKey } is used).
        const batchBodyKey = !Array.isArray(body) ? (body as { idempotencyKey?: unknown }).idempotencyKey : undefined;
        const idempotencyKey = normalizeIdempotencyKey(req.headers['idempotency-key'], batchBodyKey);
        await runIdempotentSend(
          res,
          { ownerId, route: 'POST /v1/emails/batch', key: idempotencyKey, body },
          async ({ priorProgress, recordProgress }) => {
            // Items an earlier attempt already sent (priorProgress) were counted then; only the
            // rest is reserved now, and items that were not sent when a failure stops the batch
            // are given back.
            const alreadySent = Math.min(priorProgress.length, emailList.length);
            const pendingItems = emailList.length - alreadySent;
            const quota = reserveSend(ownerId, pendingItems);
            let sentNow = 0;
            try {
              return {
                statusCode: 201,
                body: {
                  // Each sent item is recorded under the key before the next one starts, so a retry
                  // after a failure at item N sends only items N..end.
                  data: await developerApi.sendBatchEmails(emailList, moxClient, {
                    ownerId,
                    apiKey: authenticatedApiKey,
                    startResults: priorProgress as ResendEmailResult[],
                    onResult: (results) => {
                      sentNow = Math.max(0, results.length - alreadySent);
                      recordProgress(results);
                    },
                  }),
                },
              };
            } catch (error) {
              quota.refund(pendingItems - sentNow);
              throw error;
            }
          },
        );
        return;
      }

      // POST /v1/domains (Add Custom Domain)
      if (method === 'POST' && pathname === '/v1/domains') {
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{ name?: string; domain?: string; ownerId?: string }>(rawBuf);
        const domainName = (body.name ?? body.domain ?? '').trim();
        const ownerId = body.ownerId?.trim() || authenticatedOwnerId || 'developer';

        if (!domainName) {
          throw new DeveloperApiError('INVALID_DOMAIN', 'Domain name is required', 400);
        }
        const normalizedDomainName = domainName.toLowerCase();
        if (
          localMailDomains.some((local) => normalizedDomainName === local || normalizedDomainName.endsWith(`.${local}`))
        ) {
          throw new DeveloperApiError('DOMAIN_RESERVED', `'${domainName}' is a platform mail domain`, 403);
        }

        const domain = developerApi.addDomain(ownerId, domainName);
        sendJson(res, 201, {
          id: domain.domainId,
          name: domain.domain,
          status: domain.status,
          records: domain.records,
          createdAt: domain.createdAt,
        });
        return;
      }

      // GET /v1/domains (List Custom Domains)
      if (method === 'GET' && pathname === '/v1/domains') {
        const ownerId = parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || 'developer';
        const domains = developerApi.listDomains(ownerId);
        sendJson(res, 200, { data: domains });
        return;
      }

      // POST /v1/domains/:id/verify
      const domainVerifyMatch = /^\/v1\/domains\/([^/]+)\/verify$/.exec(pathname);
      if (method === 'POST' && domainVerifyMatch) {
        const domainId = decodeURIComponent(domainVerifyMatch[1] ?? '');
        const ownerId = parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || 'developer';
        const domain = await developerApi.verifyDomain(ownerId, domainId);
        sendJson(res, 200, {
          id: domain.domainId,
          name: domain.domain,
          status: domain.status,
          records: domain.records,
        });
        return;
      }

      // GET /v1/domains/:id
      const singleDomainMatch = /^\/v1\/domains\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && singleDomainMatch) {
        const domainId = decodeURIComponent(singleDomainMatch[1] ?? '');
        const ownerId = parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || 'developer';
        const domain = developerApi.getDomain(ownerId, domainId);
        if (!domain) {
          throw new DeveloperApiError('DOMAIN_NOT_FOUND', `Domain '${domainId}' not found`, 404);
        }
        sendJson(res, 200, domain);
        return;
      }

      // DELETE /v1/domains/:id
      if (method === 'DELETE' && singleDomainMatch) {
        const domainId = decodeURIComponent(singleDomainMatch[1] ?? '');
        const ownerId = parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || 'developer';
        const deleted = developerApi.deleteDomain(ownerId, domainId);
        if (!deleted) {
          throw new DeveloperApiError('DOMAIN_NOT_FOUND', `Domain '${domainId}' not found`, 404);
        }
        sendJson(res, 200, { ok: true, id: domainId, deleted: true });
        return;
      }

      // POST /v1/api-keys (Create API Key)
      if (method === 'POST' && pathname === '/v1/api-keys') {
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{
          name?: string;
          permission?: ApiKeyRecord['permission'];
          domain_id?: string;
          domainId?: string;
          isTest?: boolean;
          ownerId?: string;
        }>(rawBuf);

        const ownerId = body.ownerId?.trim() || authenticatedOwnerId || 'developer';
        const created = developerApi.createApiKey(ownerId, {
          name: body.name ?? 'Default API Key',
          // A key made over HTTP without a stated permission must not be able to send.
          permission: body.permission ?? 'read_draft',
          domainId: body.domainId ?? body.domain_id,
          isTest: body.isTest,
        });

        sendJson(res, 201, created);
        return;
      }

      // GET /v1/api-keys (List API Keys)
      if (method === 'GET' && pathname === '/v1/api-keys') {
        const ownerId = parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || 'developer';
        const keys = developerApi.listApiKeys(ownerId);
        sendJson(res, 200, { data: keys });
        return;
      }

      // DELETE /v1/api-keys/:id (Revoke API Key)
      const singleApiKeyMatch = /^\/v1\/api-keys\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && singleApiKeyMatch) {
        const keyId = decodeURIComponent(singleApiKeyMatch[1] ?? '');
        const ownerId = parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || 'developer';
        const revoked = developerApi.revokeApiKey(ownerId, keyId);
        if (!revoked) {
          throw new DeveloperApiError('API_KEY_NOT_FOUND', `API key '${keyId}' not found`, 404);
        }
        sendJson(res, 200, { ok: true, id: keyId, revoked: true });
        return;
      }

      // POST /v1/webhooks (Create Webhook)
      if (method === 'POST' && pathname === '/v1/webhooks') {
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{ url?: string; events?: string[]; secret?: string; ownerId?: string }>(rawBuf);
        const ownerId = body.ownerId?.trim() || authenticatedOwnerId || 'developer';
        if (!body.url?.trim()) {
          throw new DeveloperApiError('INVALID_WEBHOOK_URL', 'URL is required', 400);
        }

        const hook = developerApi.createWebhook(ownerId, {
          url: body.url.trim(),
          events: body.events,
          secret: body.secret,
        });

        sendJson(res, 201, hook);
        return;
      }

      // GET /v1/webhooks (List Webhooks)
      if (method === 'GET' && pathname === '/v1/webhooks') {
        const ownerId = parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || 'developer';
        const hooks = developerApi.listWebhooks(ownerId);
        sendJson(res, 200, { data: hooks });
        return;
      }

      // DELETE /v1/webhooks/:id (Delete Webhook)
      const singleWebhookMatch = /^\/v1\/webhooks\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && singleWebhookMatch) {
        const webhookId = decodeURIComponent(singleWebhookMatch[1] ?? '');
        const ownerId = parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || 'developer';
        const deleted = developerApi.deleteWebhook(ownerId, webhookId);
        if (!deleted) {
          throw new DeveloperApiError('WEBHOOK_NOT_FOUND', `Webhook '${webhookId}' not found`, 404);
        }
        sendJson(res, 200, { ok: true, id: webhookId, deleted: true });
        return;
      }

      // Templates are private per owner; the built-in system templates (otp, welcome, ...)
      // are shared and read-only. A signed-in caller always acts as themselves.
      const templateOwnerId = (): string =>
        authenticatedOwnerId || parsedUrl.searchParams.get('ownerId')?.trim() || 'developer';

      // GET /v1/templates (List Templates)
      if (method === 'GET' && pathname === '/v1/templates') {
        const templates = developerApi.getTemplateEngine().listTemplates(templateOwnerId());
        sendJson(res, 200, { data: templates });
        return;
      }

      // POST /v1/templates (Create or upsert a template)
      if (method === 'POST' && pathname === '/v1/templates') {
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<{ id?: string; name: string; subject?: string; html: string; text?: string; icon?: string }>(rawBuf);
        const template = developerApi.getTemplateEngine().createTemplate(body, templateOwnerId());
        sendJson(res, 201, { template });
        return;
      }

      // GET /v1/templates/:id
      const singleTemplateMatch = /^\/v1\/templates\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && singleTemplateMatch) {
        const templateId = decodeURIComponent(singleTemplateMatch[1] ?? '');
        const template = developerApi.getTemplateEngine().getTemplate(templateId, templateOwnerId());
        if (!template) {
          throw new DeveloperApiError('TEMPLATE_NOT_FOUND', `Template '${templateId}' not found`, 404);
        }
        sendJson(res, 200, { template });
        return;
      }

      // PATCH /v1/templates/:id
      if (method === 'PATCH' && singleTemplateMatch) {
        const templateId = decodeURIComponent(singleTemplateMatch[1] ?? '');
        const rawBuf = await readRawBody(req);
        const body = parseOwnedBody<UpdateTemplateInput>(rawBuf);
        const template = developerApi.getTemplateEngine().updateTemplate(templateId, body, templateOwnerId());
        sendJson(res, 200, { template });
        return;
      }

      // DELETE /v1/templates/:id
      if (method === 'DELETE' && singleTemplateMatch) {
        const templateId = decodeURIComponent(singleTemplateMatch[1] ?? '');
        const deleted = developerApi.getTemplateEngine().deleteTemplate(templateId, templateOwnerId());
        if (!deleted) {
          throw new DeveloperApiError('TEMPLATE_NOT_FOUND', `Template '${templateId}' not found`, 404);
        }
        sendJson(res, 200, { ok: true, id: templateId, deleted: true });
        return;
      }

      // GET /v1/analytics (Analytics summary)
      if (method === 'GET' && pathname === '/v1/analytics') {
        const ownerId = parsedUrl.searchParams.get('ownerId') || authenticatedOwnerId || 'developer';
        const analytics = developerApi.getAnalytics(ownerId);
        sendJson(res, 200, { data: analytics });
        return;
      }

      // =========================================================================
      // User data REST API (labels, views, prefs, blocked senders, feedback,
      // announcements, push devices, referrals, support). Session/API-key auth only.
      // =========================================================================
      if (DOMAIN_PATH.test(pathname)) {
        const ownerId = authenticatedOwnerId;
        if (!ownerId) {
          sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
          return;
        }
        const isAgentCall =
          authenticatedApiKey !== undefined ||
          oauthAccess !== undefined ||
          req.headers['x-quant-mcp-caller'] === 'true' ||
          deps.requireApprovalGrant === true;
        const ctx: RouteContext = {
          method,
          pathname,
          query: parsedUrl.searchParams,
          ownerId,
          suppressInvites: isAgentCall,
          req,
          res,
          readJson: async (maxBytes?: number) => {
            const body = parseJsonBuffer<unknown>(await readRawBody(req, maxBytes ?? MAX_BODY_BYTES));
            if (body === null || typeof body !== 'object' || Array.isArray(body)) {
              throw new QuantMailServerError('INVALID_BODY', 'Request body must be a JSON object', 400);
            }
            return body as Record<string, unknown>;
          },
          sendJson: (status, payload, extraHeaders) => sendJson(res, status, payload, extraHeaders),
          sendRaw: (status, body, headers) => {
            res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
            res.end(body);
          },
        };
        if (method === 'POST' && /^\/v1\/calendar\/events\/?$/.test(pathname)) {
          await createCalendarEventRoute(ctx, isAgentCall);
          return;
        }
        for (const routes of domainRoutes) {
          if (await routes.handle(ctx)) return;
        }
      }

      if (isUserDataPath(pathname)) {
        const ownerId = authenticatedOwnerId;
        if (!ownerId) {
          sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
          return;
        }
        if (await handleUserDataRoute(method, pathname, ownerId, req, res)) {
          return;
        }
      }

      sendJson(res, 404, {
        error: {
          code: 'NOT_FOUND',
          message: `Route ${method} ${pathname} not found`,
        },
      });
    } catch (error) {
      if (error instanceof SendRateLimitError) {
        sendJson(
          res,
          429,
          {
            error: { code: error.code, message: error.message, retryAfterSeconds: error.retryAfterSeconds },
          },
          { 'retry-after': String(error.retryAfterSeconds) },
        );
        return;
      }
      if (error instanceof UserDataError || error instanceof RouteError) {
        sendJson(res, error.status, { error: { code: error.code, message: error.message } });
        return;
      }
      if (
        error instanceof QuantMailServerError ||
        error instanceof MoxAdapterError ||
        error instanceof MultiAccountSyncError ||
        error instanceof SmartInboxError ||
        error instanceof AttachmentLimitError ||
        error instanceof InvalidAttachmentError ||
        error instanceof DeveloperApiError ||
        error instanceof TemplateError ||
        error instanceof SqliteStoreError ||
        error instanceof IdempotencyError ||
        error instanceof WebhookReplayError
      ) {
        sendJson(res, (error as any).statusCode ?? 400, {
          error: {
            code: (error as any).code ?? 'BAD_REQUEST',
            message: error.message,
          },
        });
        return;
      }

      sendJson(res, 500, {
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'An unexpected error occurred in QuantMail server',
        },
      });
    }
  });

  const inboundSmtpEnabled = deps.smtpInbound?.enabled ?? process.env['QUANTMAIL_SMTP_INBOUND_ENABLED'] === 'true';
  let inboundServer: SmtpInboundServer | null = null;

  let submissionServer: SmtpInboundServer | null = null;
  const tlsCertPath = process.env['QUANTMAIL_SMTP_TLS_CERT_PATH']?.trim();
  const tlsKeyPath = process.env['QUANTMAIL_SMTP_TLS_KEY_PATH']?.trim();
  // Shared by ports 25 and 587. Re-read on mtime change so a renewed certificate is used without a restart.
  let tlsCache: { stamp: string; material: { key: Buffer; cert: Buffer } } | null = null;
  const loadTls = (): { key: Buffer; cert: Buffer } | undefined => {
    if (!tlsCertPath || !tlsKeyPath) return undefined;
    const stamp = `${statSync(tlsCertPath).mtimeMs}:${statSync(tlsKeyPath).mtimeMs}`;
    if (tlsCache?.stamp !== stamp) {
      tlsCache = { stamp, material: { cert: readFileSync(tlsCertPath), key: readFileSync(tlsKeyPath) } };
    }
    return tlsCache.material;
  };

  /**
   * Authenticated submission on 587 for one internal service credential (QuantGit). Fails
   * closed: missing TLS, a bad hash, or a non-sovereign mail client means it does not start.
   */
  const startSubmissionSmtp = async (): Promise<{ port: number; host: string } | null> => {
    const config = submissionConfigFromEnv(process.env);
    if (!config) return null;
    if (!tlsCertPath || !tlsKeyPath || !loadTls()) {
      throw new Error('submission requires QUANTMAIL_SMTP_TLS_CERT_PATH and QUANTMAIL_SMTP_TLS_KEY_PATH');
    }
    if (!(moxClient instanceof SovereignMailEngine)) {
      throw new Error('submission requires the sovereign SMTP engine');
    }
    const engine = moxClient;
    const built = createSubmissionServer({
      config,
      tls: loadTls,
      heloName: process.env['QUANTMAIL_SMTP_HELO'] ?? 'mail.quantmail.in',
      send: async (input) => engine.sendRawMessage(input),
      log: (line) => console.log(line),
      onError: (error, context) => console.error(`[quant-mail-submission] ${context}: ${error.message}`),
    });
    submissionServer = built.server;
    const bound = await built.server.listen();
    console.log(`[quant-mail] SMTP submission on ${bound.host}:${bound.port} (STARTTLS required, AUTH after TLS)`);
    return bound;
  };

  const startInboundSmtp = async (): Promise<{ port: number; host: string } | null> => {
    if (!inboundSmtpEnabled) return null;
    const isKnownRecipient = (address: string): boolean => {
      const email = address.trim().toLowerCase();
      const [rawLocal, domain] = email.split('@');
      const localPart = rawLocal ? resolveLocalPart(rawLocal) : rawLocal;
      if (!localPart || !domain || !localMailDomains.includes(domain)) return false;
      if (isRelayFallbackAddress(email)) return true;
      if (getUserByHandle(localPart)) return true;
      if (sqliteStore) return sqliteStore.listAllAccounts().some((r) => r.email.toLowerCase() === `${localPart}@${domain}`);
      return false;
    };
    inboundServer = new SmtpInboundServer({
      port: Number(process.env['QUANTMAIL_SMTP_INBOUND_PORT'] ?? 25),
      host: process.env['QUANTMAIL_SMTP_INBOUND_HOST'] ?? '0.0.0.0',
      heloName: process.env['QUANTMAIL_SMTP_HELO'] ?? 'mail.quantmail.in',
      localDomains: localMailDomains,
      tls: loadTls,
      isKnownRecipient,
      onError: (error, context) => console.error(`[quant-mail-smtp-in] ${context}: ${error.message}`),
      onMessage: async (envelope) => {
        const delivered = deliverToLocalMailboxes(envelope.recipients, envelope.raw);
        console.log(
          `[quant-mail-smtp-in] message from ${envelope.remoteAddress ?? 'unknown'} tls=${envelope.tls} delivered=${delivered.length}/${envelope.recipients.length}`,
        );
        if (delivered.length === 0) throw new Error('no local mailbox accepted the message');
      },
    });
    const bound = await inboundServer.listen();
    console.log(
      `[quant-mail] inbound SMTP on ${bound.host}:${bound.port} (STARTTLS ${tlsCertPath && tlsKeyPath ? 'on' : 'off'})`,
    );
    return bound;
  };

  const listen = async (port = DEFAULT_PORT, host = '127.0.0.1'): Promise<{ port: number; host: string; url: string }> => {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    const boundPort = typeof address === 'object' && address ? address.port : port;
    const boundHost = typeof address === 'object' && address ? address.address : host;
    try {
      await startInboundSmtp();
    } catch (error) {
      // Keep the HTTP API up even if the MX port cannot be bound (EACCES / EADDRINUSE).
      console.error(
        `[quant-mail] inbound SMTP failed to start: ${error instanceof Error ? error.message : String(error)}`,
      );
      inboundServer = null;
    }
    try {
      await startSubmissionSmtp();
    } catch (error) {
      console.error(
        `[quant-mail] SMTP submission not started: ${error instanceof Error ? error.message : String(error)}`,
      );
      submissionServer = null;
    }
    return { port: boundPort, host: boundHost, url: `http://${boundHost}:${boundPort}` };
  };

  const close = async (): Promise<void> => {
    clearInterval(timer);
    if (quantIdHandlerPromise) {
      try {
        await (await quantIdHandlerPromise).close();
      } catch {
        // failed to start or already closed
      }
      quantIdHandlerPromise = null;
    }
    if (inboundServer) {
      await inboundServer.close();
      inboundServer = null;
    }
    if (submissionServer) {
      await submissionServer.close();
      submissionServer = null;
    }
    if (ownsSqliteStore && sqliteStore) {
      sqliteStore.close();
    }
    if (ownsUserData) {
      userDataStore.close();
    }
    if (pushTokenStore) {
      try {
        pushTokenStore.close();
      } catch {
        // already closed
      }
      pushTokenStore = null;
    }
    authSecurityStore.close();
    if (retryStore) {
      // Stop the retry timers first; queued entries stay on disk for the next start.
      if (moxClient instanceof SovereignMailEngine) moxClient.close();
      retryStore.close();
    }
    for (const routes of domainRoutes) {
      try {
        routes.close();
      } catch {
        // already closed
      }
    }
    try {
      davRoutes.close();
    } catch {
      // already closed
    }
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  };

  return {
    server,
    moxClient,
    accountSync,
    inbox,
    approvalGrants,
    developerApi,
    sqliteStore,
    userDataStore,
    issueApprovalGrant: (input: IssueApprovalGrantInput) => approvalGrants.issueGrant(input),
    listen,
    close,
  };
}

// Direct CLI entrypoint (`node dist/src/server.js`)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env['PORT'] ?? DEFAULT_PORT);
  const host = process.env['HOST'] ?? '127.0.0.1';
  const instance = createQuantMailServer({
    moxWebhookSecret: process.env['MOX_WEBHOOK_SECRET'],
    moxWebhookBearerToken: process.env['MOX_WEBHOOK_BEARER_TOKEN'],
    masterKey: process.env['QUANT_MAIL_VAULT_KEY'],
    authSecret: process.env['QUANTMAIL_AUTH_SECRET'],
    dbPath: process.env['QUANTMAIL_DB_PATH'],
  });
  instance
    .listen(port, host)
    .then(({ url }) => {
      console.log(`[quant-mail] QuantMail server listening on ${url}`);
    })
    .catch((err) => {
      console.error('[quant-mail] Failed to start server:', err);
      process.exitCode = 1;
    });
}
