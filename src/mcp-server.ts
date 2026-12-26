/**
 * QuantMail Streamable HTTP MCP Server (protocolVersion 2025-03-26).
 *
 * Exposes all 11 QuantMail suite tools (Mail, Calendar, People, Files), 3 owner-scoped
 * resources, and 3 workflow prompts over standard JSON-RPC 2.0 at POST /mcp while
 * sharing exact execution and fail-closed approval logic with legacy POST /mcp/invoke.
 */
import { randomUUID } from 'node:crypto';
import type { AiMailAssistant, ThreadSummarizeInput } from './ai-mail-assistant.js';
import type { CalendarEvent } from './calendar-engine.js';
import type { CalendarRoutes } from './calendar-routes.js';
import type { FilesRoutes, FileKind } from './files-routes.js';
import { FILE_KINDS } from './files-routes.js';
import type { MoxClientPort } from './mox-adapter.js';
import type { PeopleRoutes } from './people-routes.js';
import { isValidEmail } from './people-engine.js';
import { AttachmentLimitError, InvalidAttachmentError, assertAttachmentsWithinLimit } from './attachment-limits.js';
import {
  isValidMailCategory,
  isValidMailFolder,
  type MailCategory,
  type MailDraft,
  type MailAttachmentInput,
  type MailFolder,
  type SendMailInput,
  type SmartInboxEngine,
} from './smart-inbox.js';

export const QUANTMAIL_MCP_PROTOCOL_VERSION = '2025-03-26';

const NON_DESTRUCTIVE_MOVE_FOLDERS = new Set<MailFolder>(['INBOX', 'ARCHIVE', 'SNOOZED']);
const APPROVAL_TTL_MS = 300_000;
const MAX_THREAD_BODY_CHARS = 4000;

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  category: 'read' | 'write' | 'destructive';
  riskLevel: 'read' | 'write' | 'destructive';
  approvalRequired: boolean;
  requiredScopes: string[];
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
}

export interface McpApprovalCard {
  approvalId: string;
  toolName: string;
  service: 'quant-mail';
  riskLevel: 'destructive';
  summary: string;
  argumentsPreview: Record<string, unknown>;
  issuedAt: string;
  expiresAt: string;
}

export interface McpPendingApprovalRecord extends McpApprovalCard {
  ownerId: string;
  status: 'pending' | 'approved' | 'denied';
  approvalGrantId?: string;
}

/** Draft fields a user approved along with a send. */
export interface ApprovedDraft {
  attachments: MailDraft['attachments'];
  importance: MailDraft['importance'];
}

export function snapshotDraft(inbox: SmartInboxEngine, ownerId: string, draftId: unknown): ApprovedDraft | undefined {
  const draft = typeof draftId === 'string' && draftId ? inbox.getDraft(draftId, ownerId) : null;
  return draft ? { attachments: draft.attachments, importance: draft.importance } : undefined;
}

/**
 * Overrides for an approved send. Files and importance come from the payload, or from the draft as the
 * approval card showed it. The live draft is never read into the message.
 */
export function approvedDraftFields(
  inbox: SmartInboxEngine,
  approved: ApprovedDraft | undefined,
  ownerId: string,
  input: Pick<SendMailInput, 'draftId' | 'attachments' | 'importance'>,
): Pick<SendMailInput, 'draftId' | 'attachments' | 'importance'> {
  const files = snapshotDraft(inbox, ownerId, input.draftId)?.attachments ?? [];
  // Keep the draft when it holds files this send does not carry, so sending never deletes them.
  const keep =
    files.length > 0 &&
    input.attachments === undefined &&
    JSON.stringify(files) !== JSON.stringify(approved?.attachments);
  return {
    draftId: keep ? undefined : input.draftId,
    attachments: input.attachments ?? (approved?.attachments?.length ? approved.attachments : undefined),
    importance: input.importance ?? approved?.importance,
  };
}

export interface McpApprovalPort {
  verifyGrant(
    approvalGrantId: string | null | undefined,
    expectedToolName: string,
    expectedOwnerId?: string,
    payload?: Record<string, unknown>,
  ): { valid: true; grant: { approvalGrantId: string } } | { valid: false; reason: string };
  /** False when the grant was already used. */
  consumeGrant(approvalGrantId: string): boolean | void;
  releaseGrant?(approvalGrantId: string): void;
  getApprovedDraft?(approvalGrantId: string): ApprovedDraft | undefined;
  recordPendingRequest(
    req: Omit<McpPendingApprovalRecord, 'status'>,
    args?: Record<string, unknown>,
    draft?: ApprovedDraft,
  ): McpPendingApprovalRecord;
}

export interface McpExecutionDeps {
  /** The caller holds a read_draft API key: only read tools and mail_create_draft run. */
  draftOnly?: boolean;
  inbox: SmartInboxEngine;
  moxClient: MoxClientPort;
  approvalGrants: McpApprovalPort;
  calendarRoutes: CalendarRoutes;
  peopleRoutes: PeopleRoutes;
  filesRoutes: FilesRoutes;
  aiAssistant: AiMailAssistant;
  loadAiThread: (ownerId: string, threadId: string) => ThreadSummarizeInput | null;
  ensureOwnerLoaded: (ownerId: string) => void;
  ensureThreadLoaded: (ownerId: string, threadId: string) => void;
  resolveOutboundIdentity: (opts: { ownerId: string; accountId?: string; from?: string }) => {
    accountId: string;
    from: string;
  };
  /**
   * Reserves outbound send quota for the owner before mail_send sends. Throws (a 429-style
   * error) when over quota. The returned `refund` gives the unit back if the send fails.
   * Optional so embedders and tests that build McpExecutionDeps by hand are not metered.
   */
  reserveSend?: (ownerId: string, units?: number) => { refund: (units?: number) => void };
  getProfileSummary: (ownerId: string) => {
    id: string;
    email?: string;
    handle?: string;
    displayName?: string;
    accounts: Array<{ accountId: string; email: string; displayName: string; provider: string }>;
  };
}

export class McpToolError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly approvalCard?: McpApprovalCard;
  readonly reason?: string;

  constructor(code: string, message: string, statusCode = 400, approvalCard?: McpApprovalCard, reason?: string) {
    super(message);
    this.name = 'McpToolError';
    this.code = code;
    this.statusCode = statusCode;
    this.approvalCard = approvalCard;
    this.reason = reason;
  }
}

export const QUANTMAIL_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'mail_search',
    category: 'read',
    riskLevel: 'read',
    approvalRequired: false,
    requiredScopes: ['mail:read'],
    description:
      'Search QuantMail conversation threads by query text, connected account, Smart Inbox category, focus, or folder.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        ownerId: { type: 'string', description: 'Quant user ID owning the mailbox (pinned to authenticated caller)' },
        accountId: { type: 'string', description: 'Optional connected account filter' },
        category: { type: 'string', enum: ['PRIMARY', 'SOCIAL', 'PROMOTIONS', 'UPDATES', 'FORUMS'] },
        focus: { type: 'string', enum: ['FOCUSED', 'OTHER'] },
        folder: { type: 'string', enum: ['INBOX', 'SENT', 'DRAFTS', 'SNOOZED', 'ARCHIVE', 'TRASH', 'SPAM', 'SCHEDULED'] },
        q: { type: 'string', description: 'Case-insensitive search text across subject, body, and participants' },
        limit: { type: 'number', description: 'Maximum threads to return (1-100, default 25)' },
      },
    },
  },
  {
    name: 'mail_get_thread',
    category: 'read',
    riskLevel: 'read',
    approvalRequired: false,
    requiredScopes: ['mail:read'],
    description:
      'Fetch a single QuantMail conversation thread with clipped message bodies and attachment metadata (raw base64 stripped).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['threadId'],
      properties: {
        threadId: { type: 'string', description: 'Thread identifier returned by mail_search' },
      },
    },
  },
  {
    name: 'mail_summarize_thread',
    category: 'read',
    riskLevel: 'read',
    approvalRequired: false,
    requiredScopes: ['mail:read'],
    description:
      'Summarize a QuantMail thread using Quanty AI, returning bullets, action items, local OTP detection, and detected calendar events.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['threadId'],
      properties: {
        threadId: { type: 'string', description: 'Thread identifier to summarize' },
      },
    },
  },
  {
    name: 'mail_create_draft',
    category: 'write',
    riskLevel: 'write',
    approvalRequired: false,
    requiredScopes: ['mail:draft:write'],
    description:
      'Create an email draft in QuantMail with dynamic From alias resolution without transmitting externally.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        ownerId: { type: 'string', description: 'Pinned to authenticated caller' },
        accountId: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'array', items: { type: 'string' } },
        cc: { type: 'array', items: { type: 'string' } },
        bcc: { type: 'array', items: { type: 'string' } },
        subject: { type: 'string' },
        body: { type: 'string' },
        htmlBody: { type: 'string' },
        inReplyTo: { type: 'string' },
        references: { type: 'array', items: { type: 'string' } },
        threadId: { type: 'string' },
        attachments: {
          type: 'array',
          description: 'Base64 attachments, at most 20 MiB decoded in total',
          items: {
            type: 'object',
            required: ['filename', 'contentBase64'],
            properties: {
              filename: { type: 'string' },
              contentType: { type: 'string' },
              contentBase64: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'mail_update_thread',
    category: 'write',
    riskLevel: 'write',
    approvalRequired: false,
    requiredScopes: ['mail:write'],
    description:
      'Apply reversible updates to a thread: read/unread, flag, pin, labels, snoozeUntil, or non-destructive folder moves (INBOX, ARCHIVE, SNOOZED).',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['threadId'],
      properties: {
        threadId: { type: 'string' },
        unread: { type: 'boolean' },
        flagged: { type: 'boolean' },
        pinned: { type: 'boolean' },
        folder: { type: 'string', enum: ['INBOX', 'ARCHIVE', 'SNOOZED'] },
        snoozedUntil: { type: 'string', description: 'ISO-8601 wake-up timestamp' },
        labels: {
          type: 'object',
          properties: {
            add: { type: 'array', items: { type: 'string' } },
            remove: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
  },
  {
    name: 'mail_send',
    category: 'destructive',
    riskLevel: 'destructive',
    approvalRequired: true,
    requiredScopes: ['mail:send'],
    description:
      'Transmit an outbound email via Mox WebAPI or schedule delivery. Destructive external action: FAILS CLOSED without a verified user approvalGrantId.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      required: ['to', 'subject', 'body'],
      properties: {
        ownerId: { type: 'string', description: 'Pinned to authenticated caller' },
        accountId: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'array', items: { type: 'string' } },
        cc: { type: 'array', items: { type: 'string' } },
        bcc: { type: 'array', items: { type: 'string' } },
        subject: { type: 'string' },
        body: { type: 'string' },
        htmlBody: { type: 'string' },
        inReplyTo: { type: 'string' },
        references: { type: 'array', items: { type: 'string' } },
        draftId: { type: 'string' },
        scheduledAt: { type: 'string' },
        approvalGrantId: { type: 'string' },
      },
    },
  },
  {
    name: 'calendar_list_events',
    category: 'read',
    riskLevel: 'read',
    approvalRequired: false,
    requiredScopes: ['calendar:read'],
    description:
      'List calendar event occurrences in a date range (defaults to now through the next 7 days).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Start ISO-8601 timestamp (default: now)' },
        to: { type: 'string', description: 'End ISO-8601 timestamp (default: now + 7 days)' },
        start: { type: 'string', description: 'Alias for from' },
        end: { type: 'string', description: 'Alias for to' },
        calendarId: { type: 'string' },
        q: { type: 'string', description: 'Optional text search filter' },
      },
    },
  },
  {
    name: 'calendar_create_event',
    category: 'write',
    riskLevel: 'write',
    approvalRequired: false,
    requiredScopes: ['calendar:write'],
    description:
      'Create a calendar event in the user’s default or specified QuantMail calendar. Attendees are saved but never notified; with attendees, an unsent invitation draft (invite.ics REQUEST) is returned for the user to review.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['title', 'start', 'end'],
      properties: {
        title: { type: 'string' },
        start: { type: 'string', description: 'Start ISO-8601 timestamp' },
        end: { type: 'string', description: 'End ISO-8601 timestamp' },
        calendarId: { type: 'string' },
        location: { type: 'string' },
        description: { type: 'string' },
        timeZone: { type: 'string' },
        isAllDay: { type: 'boolean' },
        onlineMeetingUrl: { type: 'string' },
        attendees: {
          type: 'array',
          description: 'Saved on the event. Nobody is notified: invitations go into an editable draft.',
          items: {
            type: 'object',
            required: ['email'],
            properties: {
              email: { type: 'string' },
              name: { type: 'string' },
              type: { type: 'string', enum: ['required', 'optional'] },
            },
          },
        },
        invitationDraft: {
          type: 'boolean',
          description: 'Create an unsent invitation draft with invite.ics (default true when attendees are given)',
        },
        accountId: { type: 'string', description: 'Account used as From for the invitation draft' },
      },
    },
  },
  {
    name: 'people_search',
    category: 'read',
    riskLevel: 'read',
    approvalRequired: false,
    requiredScopes: ['people:read'],
    description: 'Search saved contacts in QuantMail People by name, company, or email address.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Optional search text' },
        favorite: { type: 'boolean' },
        category: { type: 'string' },
        limit: { type: 'number', description: 'Maximum contacts (1-200, default 25)' },
      },
    },
  },
  {
    name: 'people_create_contact',
    category: 'write',
    riskLevel: 'write',
    approvalRequired: false,
    requiredScopes: ['people:write'],
    description: 'Save a new contact in QuantMail People.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['displayName'],
      properties: {
        displayName: { type: 'string' },
        givenName: { type: 'string' },
        surname: { type: 'string' },
        company: { type: 'string' },
        jobTitle: { type: 'string' },
        emails: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string' },
              address: { type: 'string' },
            },
          },
        },
        phones: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string' },
              number: { type: 'string' },
            },
          },
        },
        favorite: { type: 'boolean' },
        notes: { type: 'string' },
      },
    },
  },
  {
    name: 'files_list',
    category: 'read',
    riskLevel: 'read',
    approvalRequired: false,
    requiredScopes: ['files:read'],
    description: 'List email attachments across the user’s QuantMail Files hub (excluding Trash and Spam).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Filter by filename, subject, or sender' },
        kind: { type: 'string', enum: [...FILE_KINDS] },
        direction: { type: 'string', enum: ['received', 'sent'] },
        limit: { type: 'number', description: 'Maximum files (1-200, default 25)' },
      },
    },
  },
];

export const QUANTMAIL_MCP_RESOURCES = [
  {
    uri: 'quantmail://inbox/summary',
    name: 'Inbox Summary',
    description: 'Live unread count, flagged count, and latest 10 inbox threads for the authenticated mailbox.',
    mimeType: 'application/json',
  },
  {
    uri: 'quantmail://calendar/upcoming',
    name: 'Upcoming Calendar Events',
    description: 'Calendar occurrences scheduled over the next 7 days.',
    mimeType: 'application/json',
  },
  {
    uri: 'quantmail://profile/me',
    name: 'Authenticated Profile',
    description: 'Non-secret user identity and connected mail account summary (no credentials).',
    mimeType: 'application/json',
  },
] as const;

export const QUANTMAIL_MCP_PROMPTS = [
  {
    name: 'morning_briefing',
    description: 'Generate a concise morning briefing from unread inbox mail, upcoming calendar events, and recent files.',
    arguments: [],
  },
  {
    name: 'inbox_triage',
    description: 'Prioritize unread inbox conversations into Urgent, Action Needed, FYI, and Newsletter buckets.',
    arguments: [{ name: 'focus', description: 'Optional focus filter (e.g. billing, launches)', required: false }],
  },
  {
    name: 'schedule_from_email',
    description: 'Extract meeting details from a thread and propose a calendar_create_event payload before saving.',
    arguments: [{ name: 'threadId', description: 'QuantMail threadId to inspect', required: true }],
  },
] as const;

export function getQuantMailMcpManifest() {
  return {
    service: 'quant-mail',
    protocolVersion: QUANTMAIL_MCP_PROTOCOL_VERSION,
    transport: 'streamable-http',
    jsonRpcVersion: '2.0',
    natsPrefix: 'quant.mail',
    endpoint: '/mcp',
    invokeEndpoint: '/mcp/invoke',
    capabilities: {
      tools: true,
      resources: true,
      prompts: true,
    },
    tools: QUANTMAIL_MCP_TOOLS,
    resources: QUANTMAIL_MCP_RESOURCES,
    prompts: QUANTMAIL_MCP_PROMPTS,
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asLimit(value: unknown, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}

function clipBody(text: string): string {
  const clean = text.trim();
  if (clean.length <= MAX_THREAD_BODY_CHARS) return clean;
  return `${clean.slice(0, MAX_THREAD_BODY_CHARS - 1)}…`;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

const MAX_DRAFT_RECIPIENTS = 100;

/** Bare address of `a@b.c` or `Name <a@b.c>`, or null when it is not a valid email address. */
function recipientAddress(value: string): string | null {
  const trimmed = value.trim();
  const angle = /^[^<>]*<([^<>]+)>$/.exec(trimmed);
  const address = (angle ? angle[1]! : trimmed).trim();
  return isValidEmail(address) ? address : null;
}

/** Validated recipient list: absent -> [], anything not a list of real addresses -> INVALID_RECIPIENTS. */
function parseRecipients(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!isStringArray(value) || value.length > MAX_DRAFT_RECIPIENTS) {
    throw new McpToolError('INVALID_RECIPIENTS', `arguments.${field} must be an array of at most ${MAX_DRAFT_RECIPIENTS} email addresses`, 400);
  }
  const out: string[] = [];
  for (const item of value) {
    if (!item.trim()) continue;
    if (!recipientAddress(item)) {
      throw new McpToolError('INVALID_RECIPIENTS', `arguments.${field} contains an invalid email address`, 400);
    }
    out.push(item.trim());
  }
  return out;
}

function parseDraftAttachments(value: unknown): MailAttachmentInput[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new McpToolError('INVALID_ATTACHMENT', 'arguments.attachments must be an array', 400);
  }
  if (value.length === 0) return undefined;
  const attachments: MailAttachmentInput[] = value.map((item, index) => {
    const rec = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : {};
    if (typeof rec['filename'] !== 'string' || typeof rec['contentBase64'] !== 'string') {
      throw new McpToolError('INVALID_ATTACHMENT', `Attachment ${index} needs filename and contentBase64`, 400);
    }
    return {
      filename: rec['filename'],
      ...(typeof rec['contentType'] === 'string' ? { contentType: rec['contentType'] } : {}),
      contentBase64: rec['contentBase64'],
    };
  });
  try {
    assertAttachmentsWithinLimit(attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, content: a.contentBase64 ?? '' })));
  } catch (error) {
    if (error instanceof AttachmentLimitError || error instanceof InvalidAttachmentError) {
      throw new McpToolError(error.code, error.message, error.status);
    }
    throw error;
  }
  return attachments;
}

interface AttendeeArg {
  email: string;
  name?: string;
  type?: 'required' | 'optional';
}

function parseAttendeeArgs(value: unknown): AttendeeArg[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > MAX_DRAFT_RECIPIENTS) {
    throw new McpToolError('INVALID_ATTENDEES', `arguments.attendees must be an array of at most ${MAX_DRAFT_RECIPIENTS} attendees`, 400);
  }
  const seen = new Set<string>();
  const out: AttendeeArg[] = [];
  for (const item of value) {
    const rec: Record<string, unknown> =
      typeof item === 'string' ? { email: item } : item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : {};
    const email = typeof rec['email'] === 'string' ? rec['email'].trim().toLowerCase() : '';
    if (!isValidEmail(email)) {
      throw new McpToolError('INVALID_ATTENDEES', 'Each attendee needs a valid email address', 400);
    }
    const type = rec['type'];
    if (type !== undefined && type !== 'required' && type !== 'optional') {
      throw new McpToolError('INVALID_ATTENDEES', 'attendee type must be required or optional', 400);
    }
    if (seen.has(email)) continue;
    seen.add(email);
    const name = typeof rec['name'] === 'string' ? rec['name'].replace(/[\r\n]+/g, ' ').trim().slice(0, 200) : '';
    out.push({ email, ...(name ? { name } : {}), ...(type ? { type } : {}) });
  }
  return out;
}

function formatEventWindow(start: string, end: string, timeZone: string, isAllDay: boolean): string {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      dateStyle: 'full',
      ...(isAllDay ? {} : { timeStyle: 'short' }),
    });
    return isAllDay
      ? `${fmt.format(new Date(start))} (all day)`
      : `${fmt.format(new Date(start))} - ${fmt.format(new Date(end))} (${timeZone})`;
  } catch {
    return `${start} - ${end}`;
  }
}

/**
 * Saves an editable, unsent invitation draft. A failure is reported rather than thrown: the event is
 * already saved, and the client must not create it again.
 */
export function createInvitationDraft(
  deps: Pick<McpExecutionDeps, 'inbox' | 'resolveOutboundIdentity'>,
  input: {
    ownerId: string;
    event: CalendarEvent;
    ics: string | (() => string);
    recipients: string[];
    accountId?: string;
    /** False for an event on a calendar shared with the user: the draft uses the user's own address. */
    ownCalendar: boolean;
  },
): { invitationDraft: MailDraft } | { invitationDraftError: { code: string; message: string } } {
  const { ownerId, event, accountId } = input;
  try {
    const organizerEmail = event.organizer.email.toLowerCase();
    // When a linked external accountId is chosen, resolve its own From address instead of
    // passing the sovereign organizerEmail (which would fail UNAUTHORIZED_FROM_ALIAS).
    const identity = deps.resolveOutboundIdentity({
      ownerId,
      ...(accountId
        ? { accountId }
        : input.ownCalendar && organizerEmail.includes('@')
          ? { from: organizerEmail }
          : {}),
    });
    const title = event.title || '(No title)';
    const lines = [
      `You are invited to: ${title}`,
      `When: ${formatEventWindow(event.start, event.end, event.timeZone, event.isAllDay)}`,
      event.location ? `Where: ${event.location}` : '',
      event.onlineMeetingUrl ? `Join: ${event.onlineMeetingUrl}` : '',
      event.description ? `\n${event.description}` : '',
    ].filter(Boolean);
    const ics = typeof input.ics === 'string' ? input.ics : input.ics();
    const invitationDraft = deps.inbox.createDraft({
      ownerId,
      accountId: identity.accountId,
      from: identity.from,
      to: input.recipients,
      subject: `Invitation: ${title}`,
      body: lines.join('\n'),
      attachments: [
        {
          filename: 'invite.ics',
          contentType: 'text/calendar; method=REQUEST; charset=utf-8',
          contentBase64: Buffer.from(ics, 'utf8').toString('base64'),
        },
      ],
    });
    return { invitationDraft };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return {
      invitationDraftError: {
        code: typeof code === 'string' ? code : 'DRAFT_FAILED',
        message: error instanceof Error ? error.message : 'Invitation draft could not be saved',
      },
    };
  }
}

export async function executeQuantMailMcpTool(
  deps: McpExecutionDeps,
  ownerId: string,
  toolName: string,
  rawArgs: Record<string, unknown>,
  explicitGrantId?: string,
): Promise<{ ok: true; tool: string; riskLevel: 'read' | 'write' | 'destructive'; approvalGrantId?: string; result: unknown }> {
  const pinnedOwnerId = ownerId.trim();
  if (!pinnedOwnerId) {
    throw new McpToolError('UNAUTHORIZED', 'Authenticated ownerId is required', 401);
  }
  // Never trust a caller-supplied ownerId in tool arguments.
  const args = rawArgs ?? {};

  if (
    deps.draftOnly &&
    toolName !== 'mail_create_draft' &&
    QUANTMAIL_MCP_TOOLS.find((tool) => tool.name === toolName)?.category !== 'read'
  ) {
    throw new McpToolError('INSUFFICIENT_PERMISSION', 'This API key can only read and edit drafts', 403);
  }

  if (toolName === 'mail_search') {
    const categoryArg = args['category'];
    const folderArg = args['folder'];
    const focusArg = args['focus'];

    if (categoryArg !== undefined && !isValidMailCategory(categoryArg)) {
      throw new McpToolError('INVALID_CATEGORY', `Invalid category '${String(categoryArg)}'`, 400);
    }
    if (folderArg !== undefined && !isValidMailFolder(folderArg)) {
      throw new McpToolError('INVALID_FOLDER', `Invalid folder '${String(folderArg)}'`, 400);
    }
    if (focusArg !== undefined && focusArg !== 'FOCUSED' && focusArg !== 'OTHER') {
      throw new McpToolError('INVALID_FOCUS', `Invalid focus '${String(focusArg)}'`, 400);
    }

    deps.ensureOwnerLoaded(pinnedOwnerId);
    const limit = asLimit(args['limit'], 25, 100);
    const allThreads = deps.inbox.listThreads({
      ownerId: pinnedOwnerId,
      accountId: asString(args['accountId']),
      category: categoryArg as MailCategory | undefined,
      focus: focusArg as 'FOCUSED' | 'OTHER' | undefined,
      folder: folderArg as MailFolder | undefined,
      q: typeof args['q'] === 'string' ? args['q'] : undefined,
    });
    const threads = allThreads.slice(0, limit);
    return {
      ok: true,
      tool: 'mail_search',
      riskLevel: 'read',
      result: { threads, total: allThreads.length },
    };
  }

  if (toolName === 'mail_get_thread') {
    const threadId = asString(args['threadId']);
    if (!threadId) {
      throw new McpToolError('INVALID_THREAD_ID', 'arguments.threadId is required', 400);
    }
    deps.ensureOwnerLoaded(pinnedOwnerId);
    deps.ensureThreadLoaded(pinnedOwnerId, threadId);
    const thread = deps.inbox.getThread(threadId, pinnedOwnerId);
    if (!thread) {
      throw new McpToolError('THREAD_NOT_FOUND', `Thread '${threadId}' not found`, 404);
    }
    return {
      ok: true,
      tool: 'mail_get_thread',
      riskLevel: 'read',
      result: {
        thread: {
          ...thread,
          messages: thread.messages.map((m) => ({
            id: m.id,
            messageId: m.messageId,
            from: m.from,
            to: m.to,
            cc: m.cc,
            date: m.date,
            subject: m.subject,
            folder: m.folder,
            unread: m.unread,
            body: clipBody(m.body),
            attachments: (m.attachments ?? []).map((a) => ({
              id: a.id,
              filename: a.filename,
              contentType: a.contentType,
              sizeBytes: a.sizeBytes,
            })),
          })),
        },
      },
    };
  }

  if (toolName === 'mail_summarize_thread') {
    const threadId = asString(args['threadId']);
    if (!threadId) {
      throw new McpToolError('INVALID_THREAD_ID', 'arguments.threadId is required', 400);
    }
    const input = deps.loadAiThread(pinnedOwnerId, threadId);
    if (!input) {
      throw new McpToolError('THREAD_NOT_FOUND', `Thread '${threadId}' not found`, 404);
    }
    const summary = await deps.aiAssistant.summarizeThread(input);
    return {
      ok: true,
      tool: 'mail_summarize_thread',
      riskLevel: 'read',
      result: summary,
    };
  }

  if (toolName === 'mail_create_draft') {
    const identity = deps.resolveOutboundIdentity({
      ownerId: pinnedOwnerId,
      accountId: asString(args['accountId']),
      from: asString(args['from']),
    });
    const to = parseRecipients(args['to'], 'to');
    const cc = parseRecipients(args['cc'], 'cc');
    const bcc = parseRecipients(args['bcc'], 'bcc');
    const attachments = parseDraftAttachments(args['attachments']);
    const draft = deps.inbox.createDraft({
      ownerId: pinnedOwnerId,
      accountId: identity.accountId,
      from: identity.from,
      to,
      cc,
      bcc,
      ...(attachments ? { attachments } : {}),
      subject: typeof args['subject'] === 'string' ? args['subject'] : '',
      body: typeof args['body'] === 'string' ? args['body'] : '',
      htmlBody: typeof args['htmlBody'] === 'string' ? args['htmlBody'] : undefined,
      inReplyTo: asString(args['inReplyTo']),
      references: Array.isArray(args['references']) ? args['references'].map(String) : undefined,
      threadId: asString(args['threadId']),
    });
    return {
      ok: true,
      tool: 'mail_create_draft',
      riskLevel: 'write',
      result: { draft },
    };
  }

  if (toolName === 'mail_update_thread') {
    const threadId = asString(args['threadId']);
    if (!threadId) {
      throw new McpToolError('INVALID_THREAD_ID', 'arguments.threadId is required', 400);
    }
    const folderArg = args['folder'];
    if (folderArg !== undefined) {
      if (typeof folderArg !== 'string' || !NON_DESTRUCTIVE_MOVE_FOLDERS.has(folderArg as MailFolder)) {
        throw new McpToolError(
          'INVALID_FOLDER',
          'mail_update_thread only allows non-destructive folder moves: INBOX, ARCHIVE, or SNOOZED.',
          400,
        );
      }
    }
    if (args['unread'] !== undefined && typeof args['unread'] !== 'boolean') {
      throw new McpToolError('INVALID_UNREAD', 'arguments.unread must be a boolean', 400);
    }
    if (args['flagged'] !== undefined && typeof args['flagged'] !== 'boolean') {
      throw new McpToolError('INVALID_FLAGGED', 'arguments.flagged must be a boolean', 400);
    }
    if (args['pinned'] !== undefined && typeof args['pinned'] !== 'boolean') {
      throw new McpToolError('INVALID_PINNED', 'arguments.pinned must be a boolean', 400);
    }

    deps.ensureOwnerLoaded(pinnedOwnerId);
    deps.ensureThreadLoaded(pinnedOwnerId, threadId);

    const snoozedUntil = asString(args['snoozedUntil']);
    let thread = deps.inbox.updateThreadState(pinnedOwnerId, threadId, {
      unread: args['unread'] as boolean | undefined,
      flagged: args['flagged'] as boolean | undefined,
      pinned: args['pinned'] as boolean | undefined,
      folder: folderArg && folderArg !== 'SNOOZED' ? (folderArg as MailFolder) : undefined,
    });
    if (snoozedUntil) {
      thread = deps.inbox.snoozeThread(pinnedOwnerId, threadId, snoozedUntil);
    }
    const labelsArg = args['labels'];
    if (labelsArg && typeof labelsArg === 'object' && !Array.isArray(labelsArg)) {
      const rec = labelsArg as Record<string, unknown>;
      const add = rec['add'];
      const remove = rec['remove'];
      if ((add !== undefined && !isStringArray(add)) || (remove !== undefined && !isStringArray(remove))) {
        throw new McpToolError('INVALID_LABELS', 'labels.add and labels.remove must be string arrays', 400);
      }
      thread = deps.inbox.setThreadLabels(pinnedOwnerId, threadId, { add, remove });
    }
    return {
      ok: true,
      tool: 'mail_update_thread',
      riskLevel: 'write',
      result: { thread },
    };
  }

  if (toolName === 'mail_send') {
    const grantId =
      explicitGrantId ??
      (typeof args['approvalGrantId'] === 'string' ? args['approvalGrantId'] : undefined);
    const check = deps.approvalGrants.verifyGrant(grantId, 'mail_send', pinnedOwnerId, args);
    if (!check.valid) {
      const nowMs = Date.now();
      const toList = Array.isArray(args['to']) ? args['to'].map(String) : [];
      const subject = typeof args['subject'] === 'string' ? args['subject'] : '';
      // The user approves from the summary, so it names every recipient and file.
      const hiddenRecipients = (['cc', 'bcc'] as const)
        .map((field) => (Array.isArray(args[field]) && args[field].length ? `, ${field}: ${args[field].map(String).join(', ')}` : ''))
        .join('');
      if (asString(args['draftId'])) deps.ensureOwnerLoaded(pinnedOwnerId);
      const draft = snapshotDraft(deps.inbox, pinnedOwnerId, args['draftId']);
      const files = draft?.attachments?.length
        ? `, with draft files: ${draft.attachments.map((file) => file.filename).join(', ')}`
        : '';
      const approvalCard: McpApprovalCard = {
        approvalId: `card_${randomUUID()}`,
        toolName: 'mail_send',
        service: 'quant-mail',
        riskLevel: 'destructive',
        summary: `Send email "${subject || '(no subject)'}" to ${toList.join(', ') || '(unspecified)'}${hiddenRecipients}${files}`,
        argumentsPreview: {
          ownerId: pinnedOwnerId,
          to: toList,
          subject,
          scheduledAt: asString(args['scheduledAt']),
        },
        issuedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + APPROVAL_TTL_MS).toISOString(),
      };
      deps.approvalGrants.recordPendingRequest({ ...approvalCard, ownerId: pinnedOwnerId }, args, draft);
      throw new McpToolError(
        'APPROVAL_REQUIRED',
        `Destructive MCP tool 'mail_send' failed closed (${check.reason}): a valid user approvalGrantId is required.`,
        403,
        approvalCard,
        check.reason,
      );
    }

    const to = Array.isArray(args['to']) ? args['to'].map(String).filter(Boolean) : [];
    if (to.length === 0) {
      throw new McpToolError('INVALID_RECIPIENTS', 'arguments.to must be a non-empty string array', 400);
    }
    const identity = deps.resolveOutboundIdentity({
      ownerId: pinnedOwnerId,
      accountId: asString(args['accountId']),
      from: asString(args['from']),
    });
    // Per-owner send quota, after the approval check so a refused or unapproved call uses none.
    const quota = deps.reserveSend?.(pinnedOwnerId);
    const sendInput: SendMailInput = {
      ownerId: pinnedOwnerId,
      accountId: identity.accountId,
      from: identity.from,
      to,
      cc: Array.isArray(args['cc']) ? args['cc'].map(String) : undefined,
      bcc: Array.isArray(args['bcc']) ? args['bcc'].map(String) : undefined,
      subject: typeof args['subject'] === 'string' ? args['subject'] : '',
      body: typeof args['body'] === 'string' ? args['body'] : '',
      htmlBody: typeof args['htmlBody'] === 'string' ? args['htmlBody'] : undefined,
      inReplyTo: asString(args['inReplyTo']),
      references: Array.isArray(args['references']) ? args['references'].map(String) : undefined,
      draftId: asString(args['draftId']),
      scheduledAt: asString(args['scheduledAt']),
      approvalGrantId: check.grant.approvalGrantId,
    };
    Object.assign(
      sendInput,
      approvedDraftFields(
        deps.inbox,
        deps.approvalGrants.getApprovedDraft?.(check.grant.approvalGrantId),
        pinnedOwnerId,
        sendInput,
      ),
    );
    if (deps.approvalGrants.consumeGrant(check.grant.approvalGrantId) === false) {
      quota?.refund();
      throw new McpToolError('APPROVAL_REQUIRED', 'This approval was already used', 403, undefined, 'GRANT_ALREADY_USED');
    }
    const result = await deps.inbox.queueOrSendEmail(sendInput, deps.moxClient).catch((error: unknown) => {
      quota?.refund();
      deps.approvalGrants.releaseGrant?.(check.grant.approvalGrantId);
      throw error;
    });
    return {
      ok: true,
      tool: 'mail_send',
      riskLevel: 'destructive',
      approvalGrantId: check.grant.approvalGrantId,
      result,
    };
  }

  if (toolName === 'calendar_list_events') {
    const nowMs = Date.now();
    const start = asString(args['from']) ?? asString(args['start']) ?? new Date(nowMs).toISOString();
    const end = asString(args['to']) ?? asString(args['end']) ?? new Date(nowMs + 7 * 86_400_000).toISOString();
    const events = deps.calendarRoutes.listEvents(pinnedOwnerId, {
      start,
      end,
      calendarId: asString(args['calendarId']) ?? null,
      q: asString(args['q']) ?? null,
    });
    return {
      ok: true,
      tool: 'calendar_list_events',
      riskLevel: 'read',
      result: { events, total: events.length, start, end },
    };
  }

  if (toolName === 'calendar_create_event') {
    const title = asString(args['title']);
    const start = asString(args['start']);
    const end = asString(args['end']);
    if (!title || !start || !end) {
      throw new McpToolError('INVALID_EVENT', 'arguments.title, start, and end are required', 400);
    }
    let calendarId = asString(args['calendarId']);
    if (!calendarId) {
      const cals = deps.calendarRoutes.listCalendars(pinnedOwnerId);
      calendarId = cals[0]?.id;
    }
    const body: Record<string, unknown> = {
      title,
      start,
      end,
      ...(calendarId ? { calendarId } : {}),
      ...(asString(args['location']) ? { location: asString(args['location']) } : {}),
      ...(typeof args['description'] === 'string' ? { description: args['description'] } : {}),
      ...(asString(args['timeZone']) ? { timeZone: asString(args['timeZone']) } : {}),
      ...(typeof args['isAllDay'] === 'boolean' ? { isAllDay: args['isAllDay'] } : {}),
      ...(asString(args['onlineMeetingUrl']) ? { onlineMeetingUrl: asString(args['onlineMeetingUrl']) } : {}),
    };
    const attendees = parseAttendeeArgs(args['attendees']);
    if (attendees && attendees.length > 0) body['attendees'] = attendees;
    if (args['invitationDraft'] !== undefined && typeof args['invitationDraft'] !== 'boolean') {
      throw new McpToolError('INVALID_EVENT', 'arguments.invitationDraft must be a boolean', 400);
    }
    // calendarRoutes.createEvent never notifies attendees: the invitation only goes into an editable draft.
    const event = deps.calendarRoutes.createEvent(pinnedOwnerId, body);
    const organizerEmail = event.organizer.email.toLowerCase();
    const invitees = event.attendees.map((a) => a.email).filter((email) => email.toLowerCase() !== organizerEmail);
    if (invitees.length === 0 || args['invitationDraft'] === false) {
      return { ok: true, tool: 'calendar_create_event', riskLevel: 'write', result: { event } };
    }
    const draft = createInvitationDraft(deps, {
      ownerId: pinnedOwnerId,
      event,
      ics: () => deps.calendarRoutes.eventIcs(pinnedOwnerId, event.id, 'REQUEST'),
      recipients: invitees,
      accountId: asString(args['accountId']),
      ownCalendar: true,
    });
    return { ok: true, tool: 'calendar_create_event', riskLevel: 'write', result: { event, ...draft } };
  }

  if (toolName === 'people_search') {
    const limit = asLimit(args['limit'], 25, 200);
    const out = deps.peopleRoutes.listContacts(pinnedOwnerId, {
      ...(asString(args['q']) ? { q: asString(args['q']) } : {}),
      ...(typeof args['favorite'] === 'boolean' ? { favorite: args['favorite'] } : {}),
      ...(asString(args['category']) ? { category: asString(args['category']) } : {}),
      limit,
    });
    return {
      ok: true,
      tool: 'people_search',
      riskLevel: 'read',
      result: out,
    };
  }

  if (toolName === 'people_create_contact') {
    const displayName = asString(args['displayName']);
    if (!displayName) {
      throw new McpToolError('INVALID_CONTACT', 'arguments.displayName is required', 400);
    }
    const contact = deps.peopleRoutes.createContact(pinnedOwnerId, args);
    return {
      ok: true,
      tool: 'people_create_contact',
      riskLevel: 'write',
      result: { contact },
    };
  }

  if (toolName === 'files_list') {
    const kindArg = asString(args['kind']);
    if (kindArg && !(FILE_KINDS as readonly string[]).includes(kindArg)) {
      throw new McpToolError('INVALID_FILE_KIND', `kind must be one of: ${FILE_KINDS.join(', ')}`, 400);
    }
    const directionArg = asString(args['direction']);
    if (directionArg && directionArg !== 'received' && directionArg !== 'sent') {
      throw new McpToolError('INVALID_DIRECTION', 'direction must be received or sent', 400);
    }
    const out = deps.filesRoutes.listFiles(pinnedOwnerId, {
      ...(asString(args['q']) ? { q: asString(args['q']) } : {}),
      ...(kindArg ? { kind: kindArg as FileKind } : {}),
      ...(directionArg ? { direction: directionArg as 'received' | 'sent' } : {}),
      limit: asLimit(args['limit'], 25, 200),
    });
    return {
      ok: true,
      tool: 'files_list',
      riskLevel: 'read',
      result: out,
    };
  }

  throw new McpToolError('UNKNOWN_MCP_TOOL', `Unknown QuantMail MCP tool '${toolName}'`, 404);
}

export interface McpJsonRpcResponse {
  status: number;
  body: Record<string, unknown> | null;
}

function rpcOk(id: unknown, result: unknown): McpJsonRpcResponse {
  return { status: 200, body: { jsonrpc: '2.0', id: id ?? null, result } };
}

function rpcError(id: unknown, code: number, message: string, data?: unknown): McpJsonRpcResponse {
  return {
    status: 200,
    body: {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    },
  };
}

export async function handleMcpJsonRpcRequest(
  deps: McpExecutionDeps,
  ownerId: string,
  payload: unknown,
): Promise<McpJsonRpcResponse> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      status: 400,
      body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } },
    };
  }
  const req = payload as Record<string, unknown>;
  const id = req['id'];
  const method = typeof req['method'] === 'string' ? req['method'].trim() : '';
  const params = req['params'] && typeof req['params'] === 'object' && !Array.isArray(req['params'])
    ? (req['params'] as Record<string, unknown>)
    : {};

  if (req['jsonrpc'] !== '2.0' || !method) {
    return rpcError(id, -32600, 'Expected jsonrpc="2.0" and a non-empty method');
  }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return { status: 202, body: null };
  }

  if (method === 'initialize') {
    return rpcOk(id, {
      protocolVersion: QUANTMAIL_MCP_PROTOCOL_VERSION,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
        prompts: { listChanged: false },
      },
      serverInfo: { name: 'quant-mail', version: '0.1.0' },
      instructions:
        'Use QuantMail suite tools for mail, calendar, people, and files. Outbound mail_send fails closed without an owner approvalGrantId.',
    });
  }

  if (method === 'ping') {
    return rpcOk(id, {});
  }

  if (method === 'tools/list') {
    return rpcOk(id, {
      tools: QUANTMAIL_MCP_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: t.annotations,
      })),
    });
  }

  if (method === 'tools/call') {
    const toolName = asString(params['name']);
    if (!toolName) return rpcError(id, -32602, 'params.name is required');
    const rawArgs =
      params['arguments'] && typeof params['arguments'] === 'object' && !Array.isArray(params['arguments'])
        ? (params['arguments'] as Record<string, unknown>)
        : {};
    try {
      const outcome = await executeQuantMailMcpTool(deps, ownerId, toolName, rawArgs);
      return rpcOk(id, {
        content: [{ type: 'text', text: JSON.stringify(outcome.result, null, 2) }],
        structuredContent: outcome.result,
        isError: false,
      });
    } catch (err) {
      if (err instanceof McpToolError) {
        const structured: Record<string, unknown> = {
          ok: false,
          error: {
            code: err.code,
            ...(err.reason ? { reason: err.reason } : {}),
            message: err.message,
          },
          ...(err.approvalCard ? { approvalCard: err.approvalCard } : {}),
        };
        return rpcOk(id, {
          content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
          structuredContent: structured,
          isError: true,
        });
      }
      const message = err instanceof Error ? err.message : 'Tool execution failed';
      const statusCode = (err as { statusCode?: number }).statusCode;
      const code = (err as { code?: string }).code ?? (statusCode === 404 ? 'NOT_FOUND' : 'TOOL_ERROR');
      const structured = { ok: false, error: { code, message } };
      return rpcOk(id, {
        content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
        structuredContent: structured,
        isError: true,
      });
    }
  }

  if (method === 'resources/list') {
    return rpcOk(id, { resources: QUANTMAIL_MCP_RESOURCES });
  }

  if (method === 'resources/read') {
    const uri = asString(params['uri']);
    if (!uri) return rpcError(id, -32602, 'params.uri is required');
    if (uri === 'quantmail://inbox/summary') {
      deps.ensureOwnerLoaded(ownerId);
      const inboxThreads = deps.inbox.listThreads({ ownerId, folder: 'INBOX' });
      const unreadCount = inboxThreads.filter((t) => t.unread).length;
      const flaggedCount = inboxThreads.filter((t) => t.flagged).length;
      const data = {
        totalInbox: inboxThreads.length,
        unreadCount,
        flaggedCount,
        latest: inboxThreads.slice(0, 10).map((t) => ({
          threadId: t.threadId,
          subject: t.subject,
          primarySender: t.primarySender,
          unread: t.unread,
          flagged: t.flagged,
          lastMessageAt: t.lastMessageAt,
        })),
      };
      return rpcOk(id, { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] });
    }
    if (uri === 'quantmail://calendar/upcoming') {
      const nowMs = Date.now();
      const start = new Date(nowMs).toISOString();
      const end = new Date(nowMs + 7 * 86_400_000).toISOString();
      const events = deps.calendarRoutes.listEvents(ownerId, { start, end });
      return rpcOk(id, {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify({ start, end, total: events.length, events: events.slice(0, 20) }, null, 2),
          },
        ],
      });
    }
    if (uri === 'quantmail://profile/me') {
      const profile = deps.getProfileSummary(ownerId);
      return rpcOk(id, { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(profile, null, 2) }] });
    }
    return rpcError(id, -32002, `Unknown QuantMail MCP resource '${uri}'`);
  }

  if (method === 'prompts/list') {
    return rpcOk(id, { prompts: QUANTMAIL_MCP_PROMPTS });
  }

  if (method === 'prompts/get') {
    const name = asString(params['name']);
    const args =
      params['arguments'] && typeof params['arguments'] === 'object' && !Array.isArray(params['arguments'])
        ? (params['arguments'] as Record<string, unknown>)
        : {};
    if (name === 'morning_briefing') {
      return rpcOk(id, {
        description: 'Morning executive briefing across Mail, Calendar, and Files.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: 'Call mail_search (folder=INBOX), calendar_list_events (next 7 days), and files_list (limit=5) to deliver a crisp morning briefing with priorities, today’s schedule, and new attachments.',
            },
          },
        ],
      });
    }
    if (name === 'inbox_triage') {
      const focus = asString(args['focus']);
      return rpcOk(id, {
        description: 'Triage unread inbox conversations into priority buckets.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Call mail_search (folder=INBOX) and classify unread messages into Urgent, Action Needed, FYI, and Newsletter${focus ? ` with extra focus on "${focus}"` : ''}. Never call mail_send without explicit user approval.`,
            },
          },
        ],
      });
    }
    if (name === 'schedule_from_email') {
      const threadId = asString(args['threadId']) ?? '<threadId>';
      return rpcOk(id, {
        description: 'Extract a meeting invite from an email thread and draft a calendar event.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Call mail_summarize_thread with threadId="${threadId}" and mail_get_thread if details are missing. Present any detected events clearly and propose calling calendar_create_event with exact ISO-8601 start/end times.`,
            },
          },
        ],
      });
    }
    return rpcError(id, -32602, `Unknown QuantMail MCP prompt '${name ?? ''}'`);
  }

  return rpcError(id, -32601, `Method not found: '${method}'`);
}
