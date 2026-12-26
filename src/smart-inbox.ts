import { createHash, randomUUID } from 'node:crypto';
import {
  extractMessageIds,
  parseEmailAddress,
  parseEmailAddressList,
  parseRawEmail,
  type MoxClientPort,
  type MoxSendResult,
  type ParsedEmailAddress,
} from './mox-adapter.js';

export class SmartInboxError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'SmartInboxError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Content hash used in inbound dedupe: sha256 over the subject and the plain-text body, each
 * with CRLF/CR turned into LF and outer whitespace trimmed. For raw RFC 5322 mail the subject and
 * body are the values parseRawEmail returns, so the inbox and the webhook replay key hash the same
 * text. Headers, HTML body and attachments are not part of it.
 */
export function mailContentHash(subject: string, body: string): string {
  const normalize = (text: string): string => text.replace(/\r\n?/g, '\n').trim();
  return createHash('sha256')
    .update(JSON.stringify([normalize(subject), normalize(body)]))
    .digest('hex');
}

export const MAIL_CATEGORIES = ['PRIMARY', 'SOCIAL', 'PROMOTIONS', 'UPDATES', 'FORUMS'] as const;
export type MailCategory = (typeof MAIL_CATEGORIES)[number];

export type InboxFocus = 'FOCUSED' | 'OTHER';

export const MAIL_FOLDERS = [
  'INBOX',
  'SENT',
  'DRAFTS',
  'SNOOZED',
  'ARCHIVE',
  'TRASH',
  'SPAM',
  'SCHEDULED',
] as const;
export type MailFolder = (typeof MAIL_FOLDERS)[number];

export function isValidMailCategory(value: unknown): value is MailCategory {
  return typeof value === 'string' && (MAIL_CATEGORIES as readonly string[]).includes(value);
}

export function isValidMailFolder(value: unknown): value is MailFolder {
  return typeof value === 'string' && (MAIL_FOLDERS as readonly string[]).includes(value);
}

export function focusForCategory(category: MailCategory): InboxFocus {
  return category === 'PRIMARY' ? 'FOCUSED' : 'OTHER';
}

export interface PhishingSignal {
  code: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  description: string;
  evidence?: string;
}

export interface PhishingScanReport {
  riskScore: number;
  verdict: 'SAFE' | 'SUSPICIOUS' | 'PHISHING';
  signals: PhishingSignal[];
  suspiciousLinks: string[];
  scannedAt: string;
}

export interface PhishingScanInput {
  from?: ParsedEmailAddress | null;
  replyTo?: ParsedEmailAddress[];
  subject: string;
  body: string;
  htmlBody?: string;
  attachments?: Array<{ filename: string; contentType?: string }>;
}

const URL_RE = /https?:\/\/[^\s<>"'()]+/gi;
const HTML_ANCHOR_RE = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
const IPV4_HOST_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const SHORTENER_HOSTS = new Set([
  'bit.ly',
  'tinyurl.com',
  't.co',
  'cutt.ly',
  'rb.gy',
  'ow.ly',
  'is.gd',
  'shorturl.at',
  'rebrand.ly',
]);
const HIGH_RISK_TLDS = new Set(['tk', 'ml', 'ga', 'cf', 'gq', 'top', 'xyz', 'click', 'zip', 'mov', 'work', 'ru']);
const AUTH_PATH_RE = /\/(?:login|signin|sign-in|verify|verification|account|password|reset|wallet|billing|kyc|update|secure|auth)\b/i;
const URGENT_LURE_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /verify\s+your\s+account/i, label: 'verify your account' },
  { re: /account\s+(?:has\s+been\s+|will\s+be\s+)?(?:suspended|locked|disabled|terminated)/i, label: 'account suspension threat' },
  { re: /urgent\s+action\s+required/i, label: 'urgent action required' },
  { re: /confirm\s+your\s+(?:password|identity|credentials|pin)/i, label: 'credential confirmation request' },
  { re: /(?:update|verify)\s+your\s+(?:payment|billing|card)\s+(?:immediately|now|within)/i, label: 'urgent payment lure' },
  { re: /wire\s+transfer|gift\s+card\s+codes?/i, label: 'financial transfer lure' },
  { re: /within\s+(?:24|12|48)\s+hours\s+to\s+avoid/i, label: 'countdown threat' },
  { re: /click\s+(?:here|below)\s+(?:immediately|now)\s+to\s+(?:restore|unlock|verify)/i, label: 'urgent click lure' },
];
const BRAND_TYPOSQUAT_RE = /(?:quantmai1|quantma1l|paypa1|payp4l|micros0ft|m1crosoft|g00gle|goog1e|app1e|amaz0n|netf1ix|faceb00k|secure-?login-?verify)/i;
const DANGEROUS_EXT_RE = /\.(?:exe|scr|bat|cmd|ps1|vbs|vbe|js|jse|hta|iso|img|lnk|msi|com|pif)$/i;
const DOUBLE_EXT_RE = /\.(?:pdf|doc|docx|xls|xlsx|jpg|png|txt)\.(?:exe|scr|js|vbs|bat|ps1|hta|zip)$/i;

function extractRegistrableDomain(hostname: string): string {
  const clean = hostname.toLowerCase().replace(/\.$/, '');
  const parts = clean.split('.').filter(Boolean);
  if (parts.length <= 2) return clean;
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (/^(?:co|com|org|net|gov|ac|edu)\.[a-z]{2}$/.test(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

function extractDomainFromEmailAddress(email: string | undefined): string | null {
  if (!email) return null;
  const idx = email.lastIndexOf('@');
  if (idx === -1) return null;
  return email.slice(idx + 1).trim().toLowerCase() || null;
}

/**
 * Deterministic phishing & suspicious-link scanner analyzing links, HTML href/text spoofing,
 * IP literals, punycode homographs, brand typosquats, display-name spoofing, urgent credential lures,
 * Reply-To mismatches, and dangerous attachments.
 */
export function scanEmailForPhishing(input: PhishingScanInput): PhishingScanReport {
  const signals: PhishingSignal[] = [];
  const suspiciousLinks = new Set<string>();
  const addedCodes = new Set<string>();
  let riskScore = 0;

  const addSignal = (signal: PhishingSignal, points: number, allowDuplicate = false): void => {
    if (!allowDuplicate && addedCodes.has(signal.code)) return;
    addedCodes.add(signal.code);
    signals.push(signal);
    riskScore = Math.min(100, riskScore + points);
  };

  const combinedText = `${input.subject}\n${input.body}`;
  let hasUrgentLure = false;
  for (const pattern of URGENT_LURE_PATTERNS) {
    if (pattern.re.test(combinedText)) {
      hasUrgentLure = true;
      addSignal(
        {
          code: 'URGENT_CREDENTIAL_LURE',
          severity: 'medium',
          description: `Message contains social-engineering urgency/credential language (${pattern.label}).`,
          evidence: pattern.label,
        },
        25,
      );
      break;
    }
  }

  // Check display-name email spoofing: e.g. "alerts@quantmail.in" <scammer@evil.com>
  if (input.from?.name && input.from.address) {
    const embeddedEmail = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(input.from.name)?.[1]?.toLowerCase();
    if (embeddedEmail && embeddedEmail !== input.from.address.toLowerCase()) {
      addSignal(
        {
          code: 'DISPLAY_NAME_EMAIL_SPOOF',
          severity: 'high',
          description: `Display name embeds address '${embeddedEmail}' that mismatches actual sender '${input.from.address}'.`,
          evidence: `${embeddedEmail} != ${input.from.address}`,
        },
        35,
      );
    }
  }

  // Check Reply-To domain mismatch
  const fromDomain = extractDomainFromEmailAddress(input.from?.address);
  const firstReplyTo = input.replyTo?.[0];
  const replyToDomain = extractDomainFromEmailAddress(firstReplyTo?.address);
  if (
    fromDomain &&
    replyToDomain &&
    extractRegistrableDomain(fromDomain) !== extractRegistrableDomain(replyToDomain)
  ) {
    addSignal(
      {
        code: 'REPLY_TO_DOMAIN_MISMATCH',
        severity: hasUrgentLure ? 'high' : 'low',
        description: `Reply-To domain '${replyToDomain}' differs from From domain '${fromDomain}'.`,
        evidence: `${fromDomain} -> ${replyToDomain}`,
      },
      hasUrgentLure ? 25 : 10,
    );
  }

  // Collect all URLs from plain text and HTML
  const discoveredUrls = new Set<string>();
  for (const match of input.body.matchAll(URL_RE)) {
    const cleaned = match[0].replace(/[.,;!?\]]+$/, '');
    discoveredUrls.add(cleaned);
  }

  if (input.htmlBody) {
    for (const match of input.htmlBody.matchAll(HTML_ANCHOR_RE)) {
      const href = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      const visibleText = (match[4] ?? '').replace(/<[^>]+>/g, '').trim();
      if (/^https?:\/\//i.test(href)) {
        discoveredUrls.add(href);
      }

      // Detect HTML visible-link domain mismatch
      const visibleUrlMatch = /(?:https?:\/\/)?([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)(?:\/[^\s]*)?/i.exec(visibleText);
      if (visibleUrlMatch?.[1] && /^https?:\/\//i.test(href)) {
        try {
          const hrefHost = new URL(href).hostname.toLowerCase();
          const visibleHost = visibleUrlMatch[1].toLowerCase();
          if (extractRegistrableDomain(hrefHost) !== extractRegistrableDomain(visibleHost)) {
            suspiciousLinks.add(href);
            addSignal(
              {
                code: 'HTML_LINK_TEXT_MISMATCH',
                severity: 'critical',
                description: `Link text advertises '${visibleHost}' but actually navigates to '${hrefHost}'.`,
                evidence: `${visibleHost} -> ${href}`,
              },
              45,
            );
          }
        } catch {
          suspiciousLinks.add(href);
        }
      }
    }
  }

  for (const rawUrl of discoveredUrls) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }

    const hostname = parsed.hostname.toLowerCase();

    if (parsed.username || parsed.password) {
      suspiciousLinks.add(rawUrl);
      addSignal(
        {
          code: 'USERINFO_URL_TRICK',
          severity: 'critical',
          description: 'URL embeds misleading userinfo (@) before the actual destination host.',
          evidence: rawUrl,
        },
        45,
      );
    }

    if (IPV4_HOST_RE.test(hostname)) {
      suspiciousLinks.add(rawUrl);
      addSignal(
        {
          code: 'IP_LITERAL_URL',
          severity: 'high',
          description: `Link points directly to raw IP address '${hostname}' instead of a verifiable domain.`,
          evidence: rawUrl,
        },
        35,
      );
    }

    if (hostname.includes('xn--')) {
      suspiciousLinks.add(rawUrl);
      addSignal(
        {
          code: 'PUNYCODE_HOMOGRAPH',
          severity: 'high',
          description: `Link uses Punycode IDN domain '${hostname}', a common homograph spoofing vector.`,
          evidence: rawUrl,
        },
        35,
      );
    }

    if (BRAND_TYPOSQUAT_RE.test(hostname)) {
      suspiciousLinks.add(rawUrl);
      addSignal(
        {
          code: 'BRAND_TYPOSQUAT',
          severity: 'high',
          description: `Link hostname '${hostname}' resembles a typosquatted brand domain.`,
          evidence: rawUrl,
        },
        35,
      );
    }

    const tld = hostname.split('.').pop() ?? '';
    if (HIGH_RISK_TLDS.has(tld) && (AUTH_PATH_RE.test(parsed.pathname) || hasUrgentLure)) {
      suspiciousLinks.add(rawUrl);
      addSignal(
        {
          code: 'SUSPICIOUS_TLD_AUTH_PATH',
          severity: 'medium',
          description: `Link on high-abuse TLD '.${tld}' targets a credential or urgent action flow.`,
          evidence: rawUrl,
        },
        25,
      );
    }

    if (SHORTENER_HOSTS.has(hostname) && hasUrgentLure) {
      suspiciousLinks.add(rawUrl);
      addSignal(
        {
          code: 'URL_SHORTENER_IN_URGENT_MAIL',
          severity: 'medium',
          description: `Shortened link '${hostname}' obscures final destination inside an urgent email.`,
          evidence: rawUrl,
        },
        20,
      );
    }
  }

  for (const attachment of input.attachments ?? []) {
    const filename = attachment.filename.trim();
    if (DOUBLE_EXT_RE.test(filename) || DANGEROUS_EXT_RE.test(filename)) {
      addSignal(
        {
          code: 'DANGEROUS_ATTACHMENT',
          severity: 'critical',
          description: `Attachment '${filename}' uses a dangerous executable or script extension.`,
          evidence: filename,
        },
        50,
      );
    }
  }

  let verdict: PhishingScanReport['verdict'] = 'SAFE';
  if (riskScore >= 60) {
    verdict = 'PHISHING';
  } else if (riskScore >= 25) {
    verdict = 'SUSPICIOUS';
  }

  return {
    riskScore,
    verdict,
    signals,
    suspiciousLinks: [...suspiciousLinks],
    scannedAt: new Date().toISOString(),
  };
}

export {
  sanitizeMailHtml,
  type SanitizeMailHtmlOptions,
  type SanitizeMailHtmlResult,
} from './html-sanitizer.js';

export interface SenderCategoryOverride {
  ownerId: string;
  senderEmail: string;
  category: MailCategory;
  source: 'USER_MANUAL' | 'THREAD_REASSIGN';
  updatedAt: string;
}

export interface ClassificationResult {
  category: MailCategory;
  focus: InboxFocus;
  source: 'USER_OVERRIDE' | 'HEURISTIC';
  matchedRule: string;
  confidence: number;
}

export interface MailAttachment {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  contentBase64?: string;
  /** Content-ID (without angle brackets) for parts referenced from HTML via cid:. */
  contentId?: string;
  /** True for Content-Disposition: inline parts. */
  inline?: boolean;
}

export interface MailAttachmentInput {
  id?: string;
  filename: string;
  contentType?: string;
  sizeBytes?: number;
  contentBase64?: string;
}

function normalizeAttachments(inputs: MailAttachmentInput[] | undefined): MailAttachment[] | undefined {
  if (!inputs || inputs.length === 0) {
    return undefined;
  }
  return inputs.map((item) => {
    const filename = item.filename?.trim();
    if (!filename) {
      throw new SmartInboxError('INVALID_ATTACHMENT', 'Attachment filename is required', 400);
    }
    const contentBase64 = item.contentBase64?.replace(/\s+/g, '');
    const declaredSize = typeof item.sizeBytes === 'number' && Number.isFinite(item.sizeBytes) && item.sizeBytes >= 0
      ? Math.floor(item.sizeBytes)
      : undefined;
    const sizeBytes = declaredSize ?? (contentBase64 ? Buffer.from(contentBase64, 'base64').length : 0);
    return {
      id: item.id?.trim() || `att_${randomUUID()}`,
      filename,
      contentType: item.contentType?.trim() || 'application/octet-stream',
      sizeBytes,
      ...(contentBase64 ? { contentBase64 } : {}),
    };
  });
}

function cloneAttachments(attachments: MailAttachment[] | undefined): MailAttachment[] | undefined {
  if (!attachments || attachments.length === 0) {
    return undefined;
  }
  return attachments.map((item) => ({ ...item }));
}

export interface StoredMailMessage {
  id: string;
  threadId: string;
  ownerId: string;
  accountId: string;
  messageId: string;
  inReplyTo: string | null;
  references: string[];
  from: ParsedEmailAddress;
  to: ParsedEmailAddress[];
  cc: ParsedEmailAddress[];
  replyTo: ParsedEmailAddress[];
  subject: string;
  body: string;
  htmlBody?: string;
  attachments?: MailAttachment[];
  date: string;
  folder: MailFolder;
  category: MailCategory;
  focus: InboxFocus;
  classification: ClassificationResult;
  phishing: PhishingScanReport;
  unread: boolean;
  /** Sender-declared importance; absent means normal. */
  importance?: MailImportance;
  /** Provider's id for this copy (linked-account sync). Absent for mail from other paths. */
  providerMessageId?: string;
  /** Set when the provider removed the message. Hidden from listings, never hard-deleted. */
  removedAt?: string;
  createdAt: string;
}

export type MailImportance = 'low' | 'normal' | 'high';

const MAIL_IMPORTANCE_VALUES: readonly MailImportance[] = ['low', 'normal', 'high'];

/** Validates an optional importance value; throws INVALID_IMPORTANCE (400) on anything else. */
export function parseMailImportance(value: unknown): MailImportance | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && (MAIL_IMPORTANCE_VALUES as readonly string[]).includes(value)) {
    return value as MailImportance;
  }
  throw new SmartInboxError('INVALID_IMPORTANCE', "importance must be 'low', 'normal' or 'high'", 400);
}

/** Outbound headers for a non-normal importance. */
export function importanceHeaders(importance: MailImportance | undefined): Record<string, string> {
  if (importance === 'high') return { 'X-Priority': '1', Importance: 'high' };
  if (importance === 'low') return { 'X-Priority': '5', Importance: 'low' };
  return {};
}

export interface MailThreadSummary {
  threadId: string;
  ownerId: string;
  accountIds: string[];
  subject: string;
  snippet: string;
  participants: string[];
  primarySender: string;
  folder: MailFolder;
  previousFolder?: MailFolder;
  category: MailCategory;
  focus: InboxFocus;
  unread: boolean;
  flagged: boolean;
  /** Pinned threads sort first in listings. */
  pinned?: boolean;
  /** Highest importance seen on any message in the thread (absent = normal). */
  importance?: MailImportance;
  messageCount: number;
  lastMessageAt: string;
  snoozedUntil?: string | null;
  highestPhishingRiskScore: number;
  phishingVerdict: PhishingScanReport['verdict'];
  /** User labels (trimmed, case-insensitively unique, max 64 chars each). Always populated by the engine. */
  labels?: string[];
  /** True when any message in the thread carries attachment metadata. Set by the engine on every read. */
  hasAttachments?: boolean;
  messages: StoredMailMessage[];
}

export interface IngestEmailInput {
  ownerId: string;
  accountId: string;
  /** The provider's own id for this message (Gmail/Graph). Scopes later provider-side removals. */
  providerMessageId?: string;
  /** Raw RFC 5322 email string; if provided, headers/body are parsed automatically */
  rawEmail?: string;
  from?: string;
  to?: string | string[];
  cc?: string | string[];
  replyTo?: string | string[];
  subject?: string;
  body?: string;
  htmlBody?: string;
  messageId?: string;
  inReplyTo?: string | null;
  references?: string[];
  date?: string;
  folder?: MailFolder;
  unread?: boolean;
  listUnsubscribe?: string;
  listId?: string;
  precedence?: string;
  autoSubmitted?: string;
  /** Sender-declared importance. When omitted and rawEmail is given, derived from X-Priority/Importance headers. */
  importance?: MailImportance;
  attachments?: MailAttachmentInput[];
  /** Override the phishing auto-spam threshold (default 60) */
  phishingSpamThreshold?: number;
  /** Keep PHISHING verdicts in INBOX instead of auto-moving to SPAM */
  disablePhishingAutoSpam?: boolean;
}

export interface IngestEmailResult {
  message: StoredMailMessage;
  thread: MailThreadSummary;
  classification: ClassificationResult;
  phishing: PhishingScanReport;
  /** True when the ingest policy blocked the sender and the mail was routed to SPAM. */
  blockedBySender?: boolean;
  /**
   * True when this owner already had a message with the same RFC 5322 Message-ID in the same
   * direction (sent vs received). Nothing was stored; `message`/`thread` are the existing copy.
   */
  duplicate?: boolean;
}

export interface ThreadQueryFilters {
  ownerId?: string;
  accountId?: string;
  category?: MailCategory;
  focus?: InboxFocus;
  folder?: MailFolder;
  /** Threads in any of these folders are left out (e.g. TRASH and SPAM for all-folder search). */
  excludeFolders?: MailFolder[];
  q?: string;
  unreadOnly?: boolean;
  flaggedOnly?: boolean;
  /** Case-insensitive exact label match. */
  label?: string;
  unread?: boolean;
  flagged?: boolean;
  hasAttachments?: boolean;
  pinned?: boolean;
  /** Lowercased addresses/handles; matches threads whose message bodies mention any of them (e.g. "@alice"). */
  mentions?: string[];
  /** Case-insensitive substring of any message sender address or name. */
  from?: string;
  /** ISO date; thread lastMessageAt >= since. */
  since?: string;
  /** ISO date; thread lastMessageAt < before. */
  before?: string;
  limit?: number;
  offset?: number;
}

/** Observer fired after an inbound (non-SENT/DRAFTS) message is ingested; carries header facts not stored on the message. */
export interface IngestObserverEvent {
  message: StoredMailMessage;
  thread: MailThreadSummary;
  headers: {
    listId?: string;
    listUnsubscribe?: string;
    precedence?: string;
    autoSubmitted?: string;
    /** True when the raw message carried X-QuantMail-Forwarded (a rule forward). */
    quantmailForwarded?: boolean;
  };
  blockedBySender: boolean;
}
export type IngestObserver = (event: IngestObserverEvent) => void;

/** Decides whether an inbound sender is blocked. UserDataStore satisfies this shape. */
export interface IngestPolicy {
  isBlocked(ownerId: string, fromEmail: string): boolean;
}

/** Resolves a per-account sender (e.g. MultiAccountSyncEngine.resolveAccountSender); null = default sender. */
export type AccountSenderResolver = (accountId: string, ownerId: string) => MoxClientPort | null;

export type ThreadReportReason = 'SPAM' | 'PHISHING' | 'ABUSE' | 'OTHER';

export interface ThreadReport {
  reportId: string;
  ownerId: string;
  threadId: string;
  reason: ThreadReportReason;
  note?: string;
  senderEmail?: string;
  previousFolder?: MailFolder;
  createdAt: string;
}

export interface ReportThreadResult {
  ok: true;
  threadId: string;
  folder: MailFolder;
  reportId: string;
  thread: MailThreadSummary;
}

export interface MailContact {
  email: string;
  name?: string;
  count: number;
  lastContactedAt: string;
  score: number;
}

export interface PendingSendResult {
  status: 'pending';
  jobId: string;
  sendAt: string;
  job: ScheduledSendJob;
}

export interface UserDataExport {
  exportedAt: string;
  ownerId: string;
  threads: Omit<MailThreadSummary, 'messages'>[];
  messages: StoredMailMessage[];
  drafts: MailDraft[];
  labels: string[];
  scheduledSends: Omit<ScheduledSendJob, 'approvalGrantId'>[];
  senderOverrides: SenderCategoryOverride[];
  reports: ThreadReport[];
}

export interface MailDraft {
  draftId: string;
  ownerId: string;
  accountId: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  htmlBody?: string;
  attachments?: MailAttachment[];
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
  importance?: MailImportance;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateDraftInput {
  importance?: MailImportance | null;
  from?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  htmlBody?: string;
  attachments?: MailAttachmentInput[];
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
}

export interface CreateDraftInput {
  importance?: MailImportance;
  ownerId: string;
  accountId: string;
  from: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  htmlBody?: string;
  attachments?: MailAttachmentInput[];
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
}

export interface ScheduledSendJob {
  jobId: string;
  ownerId: string;
  accountId: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  htmlBody?: string;
  attachments?: MailAttachment[];
  inReplyTo?: string;
  references?: string[];
  draftId?: string;
  approvalGrantId?: string;
  importance?: MailImportance;
  scheduledAt: string;
  status: 'SCHEDULED' | 'SENT' | 'CANCELLED' | 'FAILED';
  createdAt: string;
  executedAt?: string;
  messageId?: string;
  error?: string;
}

export interface SendMailInput {
  ownerId: string;
  accountId: string;
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  htmlBody?: string;
  attachments?: MailAttachmentInput[];
  inReplyTo?: string;
  references?: string[];
  draftId?: string;
  scheduledAt?: string;
  approvalGrantId?: string;
  importance?: MailImportance;
  /** Extra outbound headers for immediate sends. Only `X-` prefixed names are passed through. */
  extraHeaders?: Record<string, string>;
}

/** Backwards-compatible alias requested by external callers. */
export type SendEmailInput = SendMailInput;

export type SendMailResult =
  | {
      status: 'SCHEDULED';
      job: ScheduledSendJob;
    }
  | {
      status: 'SENT';
      message: StoredMailMessage;
      thread: MailThreadSummary;
      delivery?: MoxSendResult;
    };

const SOCIAL_DOMAINS = new Set([
  'linkedin.com',
  'x.com',
  'twitter.com',
  'facebookmail.com',
  'facebook.com',
  'instagram.com',
  'reddit.com',
  'redditmail.com',
  'discord.com',
  'youtube.com',
  'bsky.app',
  'tiktok.com',
  'quantwave.quantrinity.in',
  'quantgram.quantrinity.in',
]);

const FORUM_DOMAIN_HINTS = ['googlegroups.com', 'groups.io', 'discourse', 'mailman', 'lists.'];
const PROMO_LOCAL_PARTS = /^(?:promo|promotions|offers|deals|marketing|newsletter|sales|shop|store|campaign|discounts?)$/i;
const UPDATE_LOCAL_PARTS = /^(?:noreply|no-reply|donotreply|notifications?|alerts?|billing|receipts?|invoices?|security|updates?|shipping|orders?|calendar|ci|builds?|status)$/i;

const PROMO_KEYWORDS_RE =
  /(?:\b\d{1,2}%\s*off\b|flash\s+sale|limited[- ]time\s+offer|discount\s+code|coupon|exclusive\s+(?:offer|deal)|black\s+friday|cyber\s+monday|shop\s+now|free\s+shipping|deal\s+of\s+the\s+day|save\s+big)/i;
const SOCIAL_KEYWORDS_RE =
  /(?:mentioned\s+you|followed\s+you|tagged\s+you|connection\s+request|friend\s+request|commented\s+on\s+your|liked\s+your\s+post|new\s+follower|invited\s+you\s+to\s+connect)/i;
const UPDATE_KEYWORDS_RE =
  /(?:receipt|invoice|order\s*(?:#|confirmation)|tracking\s+number|has\s+shipped|payment\s+received|monthly\s+statement|verification\s+code|one-time\s+password|\botp\b|password\s+reset|security\s+alert|new\s+sign-?in|deployment\s+succeeded|pipeline\s+failed|flight\s+confirmation)/i;

function normalizeSubjectForThread(subject: string): string {
  return subject.replace(/^(?:\s*(?:re|fwd|fw)\s*:\s*)+/i, '').trim().toLowerCase();
}

function isReplyOrForwardSubject(subject: string): boolean {
  return /^\s*(?:re|fwd|fw)\s*:/i.test(subject);
}

function buildSnippet(body: string, maxLength = 160): string {
  const collapsed = body.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength - 1).trimEnd()}…`;
}

const MAX_LABEL_LENGTH = 64;
const MAX_LABELS_PER_THREAD = 50;
const MAX_REPORT_NOTE_LENGTH = 1000;
const THREAD_REPORT_REASONS: readonly ThreadReportReason[] = ['SPAM', 'PHISHING', 'ABUSE', 'OTHER'];

/** Reads Importance / X-Priority / Priority from a raw RFC 5322 header block. */
function importanceFromRawHeaders(rawEmail: string): MailImportance | undefined {
  const split = rawEmail.search(/\r?\n\r?\n/);
  const head = split === -1 ? rawEmail : rawEmail.slice(0, split);
  const read = (name: string): string | undefined => {
    const m = new RegExp(`^${name}[ \\t]*:[ \\t]*([^\\r\\n]*)`, 'im').exec(head);
    return m?.[1]?.trim().toLowerCase();
  };
  const importance = read('importance');
  if (importance === 'high' || importance === 'low' || importance === 'normal') return importance;
  const xPriority = read('x-priority');
  if (xPriority) {
    const n = Number.parseInt(xPriority, 10);
    if (n === 1 || n === 2) return 'high';
    if (n === 4 || n === 5) return 'low';
  }
  const priority = read('priority');
  if (priority === 'urgent') return 'high';
  if (priority === 'non-urgent') return 'low';
  return undefined;
}

/** Returns epoch ms, null when absent; throws INVALID_DATE_FILTER on an unparseable value. */
function parseFilterDate(value: string | undefined, field: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new SmartInboxError('INVALID_DATE_FILTER', `"${field}" must be an ISO-8601 date`, 400);
  }
  return ms;
}

/** Trims, drops empties and over-long labels, dedupes case-insensitively, caps the count. */
function normalizeThreadLabels(labels: unknown): string[] {
  if (!Array.isArray(labels)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of labels) {
    if (typeof raw !== 'string') continue;
    const label = raw.trim();
    if (!label || label.length > MAX_LABEL_LENGTH) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= MAX_LABELS_PER_THREAD) break;
  }
  return out;
}

function normalizeAddressListInput(value: string | string[] | undefined): ParsedEmailAddress[] {
  if (!value) return [];
  if (Array.isArray(value)) {
    const out: ParsedEmailAddress[] = [];
    for (const item of value) {
      out.push(...parseEmailAddressList(item));
    }
    return out;
  }
  return parseEmailAddressList(value);
}

export interface SmartInboxEngineOptions {
  /** Initial persisted per-user learned sender overrides */
  initialOverrides?: SenderCategoryOverride[];
  /** Callback fired whenever a learned sender override changes, enabling durable storage */
  onOverridesChanged?: (overrides: SenderCategoryOverride[]) => void;
  /** Optional clock provider for deterministic tests */
  now?: () => Date;
  /** Optional blocked-sender policy applied in ingestEmail */
  ingestPolicy?: IngestPolicy | null;
  /** Optional per-account sender resolver used by immediate and scheduled sends */
  accountSenderResolver?: AccountSenderResolver | null;
  /**
   * Write-through hook fired after any thread mutation (ingest, state, snooze, category, labels,
   * report). `messages` carries the messages whose stored fields changed; omitted when only
   * thread-level fields changed. Receives deep copies. Errors are logged, never rethrown.
   */
  onThreadChanged?: (thread: MailThreadSummary, messages?: StoredMailMessage[]) => void;
  /** Write-through hook fired after a thread is permanently deleted. Errors are logged, never rethrown. */
  onThreadDeleted?: (threadId: string, ownerId: string) => void;
  /** Write-through hook fired after a draft is created or updated. Errors are logged, never rethrown. */
  onDraftChanged?: (draft: MailDraft) => void;
  /** Write-through hook fired after a draft is deleted (explicitly or consumed by a send). */
  onDraftDeleted?: (draftId: string, ownerId: string) => void;
  /** Write-through hook fired after a scheduled-send job is created or changes status. */
  onScheduledSendChanged?: (job: ScheduledSendJob) => void;
}

/**
 * QuantMail Smart Inbox Engine:
 * - RFC 5322 `References` / `In-Reply-To` conversation threading (including out-of-order delivery)
 * - Focused/Other + 5 categories (`PRIMARY`, `SOCIAL`, `PROMOTIONS`, `UPDATES`, `FORUMS`)
 * - Durable per-user learned sender -> category overrides that beat deterministic heuristics
 * - Snooze queue, Drafts store, Scheduled-Send queue, and Phishing/Suspicious-Link scanner
 */
export class SmartInboxEngine {
  private readonly threads = new Map<string, MailThreadSummary>();
  /** Threads whose every copy was provider-removed. Kept for tombstones, hidden from lists. */
  private readonly removedOnlyThreadIds = new Set<string>();
  private readonly ownerMessageIdToThreadId = new Map<string, Map<string, string>>();
  private readonly senderOverrides = new Map<string, Map<string, SenderCategoryOverride>>();
  private readonly drafts = new Map<string, MailDraft>();
  private readonly scheduledSends = new Map<string, ScheduledSendJob>();
  private readonly onOverridesChanged?: (overrides: SenderCategoryOverride[]) => void;
  private readonly now: () => Date;
  private readonly threadReports: ThreadReport[] = [];
  private ingestPolicy: IngestPolicy | null = null;
  private accountSenderResolver: AccountSenderResolver | null = null;
  private ingestObserver: IngestObserver | null = null;
  private onThreadChanged?: (thread: MailThreadSummary, messages?: StoredMailMessage[]) => void;
  private onThreadDeleted?: (threadId: string, ownerId: string) => void;
  private onDraftChanged?: (draft: MailDraft) => void;
  private onDraftDeleted?: (draftId: string, ownerId: string) => void;
  private onScheduledSendChanged?: (job: ScheduledSendJob) => void;

  constructor(options: SmartInboxEngineOptions = {}) {
    this.onOverridesChanged = options.onOverridesChanged;
    this.onThreadChanged = options.onThreadChanged;
    this.onThreadDeleted = options.onThreadDeleted;
    this.onDraftChanged = options.onDraftChanged;
    this.onDraftDeleted = options.onDraftDeleted;
    this.onScheduledSendChanged = options.onScheduledSendChanged;
    this.now = options.now ?? (() => new Date());
    this.ingestPolicy = options.ingestPolicy ?? null;
    this.accountSenderResolver = options.accountSenderResolver ?? null;
    if (options.initialOverrides) {
      this.importSenderOverrides(options.initialOverrides);
    }
  }

  /**
   * Records a durable per-user learned sender -> category override.
   * Learned overrides ALWAYS win over deterministic heuristics for future emails from that sender.
   */
  setSenderCategoryOverride(
    ownerId: string,
    senderEmail: string,
    category: MailCategory,
    source: SenderCategoryOverride['source'] = 'USER_MANUAL',
  ): SenderCategoryOverride {
    const cleanOwner = ownerId.trim();
    if (!cleanOwner) {
      throw new SmartInboxError('INVALID_OWNER_ID', 'ownerId is required', 400);
    }
    if (!isValidMailCategory(category)) {
      throw new SmartInboxError('INVALID_CATEGORY', `Invalid category '${String(category)}'`, 400);
    }
    const parsedSender = parseEmailAddress(senderEmail);
    const normalizedSender = (parsedSender?.address ?? senderEmail).trim().toLowerCase();
    if (!normalizedSender.includes('@')) {
      throw new SmartInboxError('INVALID_SENDER_EMAIL', `Invalid sender email '${senderEmail}'`, 400);
    }

    let ownerMap = this.senderOverrides.get(cleanOwner);
    if (!ownerMap) {
      ownerMap = new Map<string, SenderCategoryOverride>();
      this.senderOverrides.set(cleanOwner, ownerMap);
    }

    const record: SenderCategoryOverride = {
      ownerId: cleanOwner,
      senderEmail: normalizedSender,
      category,
      source,
      updatedAt: this.now().toISOString(),
    };
    ownerMap.set(normalizedSender, record);
    this.onOverridesChanged?.(this.exportSenderOverrides());
    return { ...record };
  }

  getSenderCategoryOverride(ownerId: string, senderEmail: string): SenderCategoryOverride | null {
    const parsed = parseEmailAddress(senderEmail);
    const normalized = (parsed?.address ?? senderEmail).trim().toLowerCase();
    const record = this.senderOverrides.get(ownerId)?.get(normalized);
    return record ? { ...record } : null;
  }

  listSenderCategoryOverrides(ownerId?: string): SenderCategoryOverride[] {
    const out: SenderCategoryOverride[] = [];
    if (ownerId) {
      const ownerMap = this.senderOverrides.get(ownerId);
      if (ownerMap) {
        for (const rec of ownerMap.values()) {
          out.push({ ...rec });
        }
      }
      return out;
    }
    for (const ownerMap of this.senderOverrides.values()) {
      for (const rec of ownerMap.values()) {
        out.push({ ...rec });
      }
    }
    return out;
  }

  deleteSenderCategoryOverride(ownerId: string, senderEmail: string): boolean {
    const normalized = (parseEmailAddress(senderEmail)?.address ?? senderEmail).trim().toLowerCase();
    const deleted = this.senderOverrides.get(ownerId)?.delete(normalized) ?? false;
    if (deleted) {
      this.onOverridesChanged?.(this.exportSenderOverrides());
    }
    return deleted;
  }

  exportSenderOverrides(): SenderCategoryOverride[] {
    return this.listSenderCategoryOverrides();
  }

  importSenderOverrides(overrides: SenderCategoryOverride[]): void {
    for (const item of overrides) {
      if (!item.ownerId || !item.senderEmail || !isValidMailCategory(item.category)) {
        continue;
      }
      let ownerMap = this.senderOverrides.get(item.ownerId);
      if (!ownerMap) {
        ownerMap = new Map<string, SenderCategoryOverride>();
        this.senderOverrides.set(item.ownerId, ownerMap);
      }
      ownerMap.set(item.senderEmail.toLowerCase(), {
        ownerId: item.ownerId,
        senderEmail: item.senderEmail.toLowerCase(),
        category: item.category,
        source: item.source ?? 'USER_MANUAL',
        updatedAt: item.updatedAt ?? this.now().toISOString(),
      });
    }
  }

  /**
   * Classifies an email into Focused/Other + one of 5 categories.
   * Per-user learned sender overrides ALWAYS take precedence over deterministic heuristics.
   */
  classifyEmail(params: {
    ownerId: string;
    fromEmail: string;
    subject: string;
    body: string;
    listUnsubscribe?: string;
    listId?: string;
    precedence?: string;
    autoSubmitted?: string;
  }): ClassificationResult {
    const normalizedSender = (parseEmailAddress(params.fromEmail)?.address ?? params.fromEmail)
      .trim()
      .toLowerCase();

    // 1. Per-user learned override ALWAYS wins over heuristics
    const override = this.senderOverrides.get(params.ownerId)?.get(normalizedSender);
    if (override) {
      return {
        category: override.category,
        focus: focusForCategory(override.category),
        source: 'USER_OVERRIDE',
        matchedRule: `learned-sender-override:${normalizedSender}`,
        confidence: 1.0,
      };
    }

    const atIndex = normalizedSender.lastIndexOf('@');
    const localPart = atIndex >= 0 ? normalizedSender.slice(0, atIndex) : normalizedSender;
    const domain = atIndex >= 0 ? normalizedSender.slice(atIndex + 1) : '';
    const registrable = domain ? extractRegistrableDomain(domain) : '';
    const precedence = (params.precedence ?? '').trim().toLowerCase();
    const combined = `${params.subject}\n${params.body}`;

    // 2. FORUMS (mailing lists, List-Id, Precedence: list, community digests)
    if (
      Boolean(params.listId?.trim()) ||
      precedence === 'list' ||
      FORUM_DOMAIN_HINTS.some((hint) => domain.includes(hint)) ||
      /\[(?:dev|discuss|mailing-?list|forum|rfc)\]/i.test(params.subject)
    ) {
      return {
        category: 'FORUMS',
        focus: 'OTHER',
        source: 'HEURISTIC',
        matchedRule: 'forum-mailing-list',
        confidence: 0.92,
      };
    }

    // 3. SOCIAL (social networks, mentions, follows, GitHub notifications)
    if (
      SOCIAL_DOMAINS.has(domain) ||
      SOCIAL_DOMAINS.has(registrable) ||
      normalizedSender === 'notifications@github.com' ||
      SOCIAL_KEYWORDS_RE.test(combined)
    ) {
      return {
        category: 'SOCIAL',
        focus: 'OTHER',
        source: 'HEURISTIC',
        matchedRule: 'social-network-activity',
        confidence: 0.9,
      };
    }

    // 4. PROMOTIONS (marketing senders, List-Unsubscribe + promo offers, strong promo copy)
    const hasUnsubscribe = Boolean(params.listUnsubscribe?.trim()) || /unsubscribe/i.test(params.body);
    if (
      PROMO_LOCAL_PARTS.test(localPart) ||
      PROMO_KEYWORDS_RE.test(combined) ||
      (hasUnsubscribe && precedence === 'bulk')
    ) {
      return {
        category: 'PROMOTIONS',
        focus: 'OTHER',
        source: 'HEURISTIC',
        matchedRule: 'promotional-marketing',
        confidence: 0.89,
      };
    }

    // 5. UPDATES (transactional receipts, OTPs, shipping, security alerts, automated senders)
    const autoSubmitted = (params.autoSubmitted ?? '').trim().toLowerCase();
    if (
      UPDATE_LOCAL_PARTS.test(localPart) ||
      UPDATE_KEYWORDS_RE.test(combined) ||
      (autoSubmitted !== '' && autoSubmitted !== 'no')
    ) {
      return {
        category: 'UPDATES',
        focus: 'OTHER',
        source: 'HEURISTIC',
        matchedRule: 'transactional-update',
        confidence: 0.87,
      };
    }

    // 6. PRIMARY (default human correspondence -> FOCUSED)
    return {
      category: 'PRIMARY',
      focus: 'FOCUSED',
      source: 'HEURISTIC',
      matchedRule: 'primary-correspondence',
      confidence: 0.85,
    };
  }

  /**
   * Ingests an inbound (or sent) email, parses RFC 5322 if raw, threads by References/In-Reply-To,
   * categorizes with learned overrides + heuristics, and scans for phishing/suspicious links.
   */
  // Import controls are deliberately separate from the HTTP-supplied message input.
  ingestEmail(input: IngestEmailInput, internal?: { suppressObserver?: boolean }): IngestEmailResult {
    const ownerId = input.ownerId?.trim();
    const accountId = input.accountId?.trim();
    if (!ownerId) {
      throw new SmartInboxError('INVALID_OWNER_ID', 'ownerId is required', 400);
    }
    if (!accountId) {
      throw new SmartInboxError('INVALID_ACCOUNT_ID', 'accountId is required', 400);
    }

    let from: ParsedEmailAddress | null = null;
    let to: ParsedEmailAddress[] = [];
    let cc: ParsedEmailAddress[] = [];
    let replyTo: ParsedEmailAddress[] = [];
    let subject = '';
    let body = '';
    let htmlBody: string | undefined;
    let messageId = '';
    let inReplyTo: string | null = null;
    let references: string[] = [];
    let date = this.now().toISOString();
    let listUnsubscribe = input.listUnsubscribe;
    let listId = input.listId;
    let precedence = input.precedence;
    let autoSubmitted = input.autoSubmitted;
    let parsedAttachments: MailAttachment[] | undefined;
    let forwardedByRule = false;
    // Only a Message-ID the sender supplied can identify a duplicate; a generated one never repeats.
    let messageIdFromSource = false;

    if (input.rawEmail) {
      const parsed = parseRawEmail(input.rawEmail);
      forwardedByRule = (parsed.headers['x-quantmail-forwarded']?.length ?? 0) > 0;
      messageIdFromSource = extractMessageIds((parsed.headers['message-id'] ?? []).join(' ')).length > 0;
      if (parsed.attachments.length > 0) {
        parsedAttachments = parsed.attachments.map((att) => ({
          id: `att_${randomUUID()}`,
          filename: att.filename,
          contentType: att.contentType,
          sizeBytes: att.sizeBytes,
          ...(att.contentBase64 ? { contentBase64: att.contentBase64 } : {}),
          ...(att.contentId ? { contentId: att.contentId } : {}),
          ...(att.disposition === 'inline' ? { inline: true } : {}),
        }));
      }
      from = parsed.from;
      to = parsed.to;
      cc = parsed.cc;
      replyTo = parsed.replyTo;
      subject = parsed.subject;
      body = parsed.body;
      htmlBody = parsed.htmlBody;
      messageId = parsed.messageId;
      inReplyTo = parsed.inReplyTo;
      references = parsed.references;
      date = parsed.date;
      listUnsubscribe = listUnsubscribe ?? parsed.listUnsubscribe;
      listId = listId ?? parsed.listId;
      precedence = precedence ?? parsed.precedence;
      autoSubmitted = autoSubmitted ?? parsed.autoSubmitted;
    } else {
      from = input.from ? parseEmailAddress(input.from) : null;
      to = normalizeAddressListInput(input.to);
      cc = normalizeAddressListInput(input.cc);
      replyTo = normalizeAddressListInput(input.replyTo);
      subject = (input.subject ?? '').trim();
      body = input.body ?? '';
      htmlBody = input.htmlBody;
      const extractedMid = extractMessageIds(input.messageId)[0];
      messageIdFromSource = extractedMid !== undefined;
      messageId = extractedMid ?? `<msg-${randomUUID()}@quantmail.in>`;
      inReplyTo = input.inReplyTo ? (extractMessageIds(input.inReplyTo)[0] ?? null) : null;
      references = input.references ? extractMessageIds(input.references.join(' ')) : [];
      if (input.date) {
        const parsedDate = new Date(input.date);
        date = Number.isNaN(parsedDate.getTime()) ? this.now().toISOString() : parsedDate.toISOString();
      }
    }

    if (!from) {
      throw new SmartInboxError('INVALID_FROM', 'Valid "from" email address is required', 400);
    }

    const explicitFolder: MailFolder | undefined =
      input.folder && isValidMailFolder(input.folder) ? input.folder : undefined;
    const providerMessageId = input.providerMessageId?.trim() || undefined;

    // Inbound dedupe: a webhook retry, an IMAP re-sync, or the same mail arriving over two paths
    // carries the same Message-ID. Keep one copy per owner and direction, so a message the owner
    // sent to themself still gets both its SENT and its INBOX copy. Drafts are never deduped.
    // The sender address is part of the match, so a third party who reuses (or guesses) a real
    // Message-ID cannot suppress delivery of a different sender's mail. The content hash
    // (mailContentHash: subject + plain-text body) is part of it too, so a reused Message-ID with
    // different content is stored as new mail instead of being dropped.
    if (messageIdFromSource && explicitFolder !== 'DRAFTS') {
      const existing = this.findMessageByRfcId(
        ownerId,
        accountId,
        messageId,
        from.address,
        mailContentHash(subject, body),
        explicitFolder === 'SENT',
      );
      if (existing) {
        // Same copy, new provider state: reconcile read/unread and the provider id, then persist.
        // Only this owner's and this account's copy is touched; a duplicate never creates mail.
        const copy = existing.message;
        const unreadChanged = input.unread !== undefined && copy.unread !== input.unread;
        const idChanged = providerMessageId !== undefined && copy.providerMessageId !== providerMessageId;
        if (unreadChanged || idChanged) {
          const owning = this.threads.get(existing.thread.threadId);
          const live = owning?.messages.find((m) => m.id === copy.id);
          if (owning && live) {
            if (unreadChanged) live.unread = input.unread!;
            if (idChanged) live.providerMessageId = providerMessageId;
            // The thread stays unread only while one of its visible copies is unread.
            if (unreadChanged) owning.unread = owning.messages.some((m) => m.unread);
            this.emitThreadChanged(owning, [live]);
          }
        }
        const current = this.threads.get(existing.thread.threadId)!;
        return {
          message: { ...(current.messages.find((m) => m.id === copy.id) ?? copy) },
          thread: this.cloneThread(current),
          classification: copy.classification,
          phishing: copy.phishing,
          duplicate: true,
        };
      }
    }
    // Explicit attachments from the caller win; otherwise use what the raw MIME carried.
    const attachments = normalizeAttachments(input.attachments) ?? parsedAttachments;
    const importance: MailImportance | undefined =
      parseMailImportance(input.importance) ?? (input.rawEmail ? importanceFromRawHeaders(input.rawEmail) : undefined);

    const classification = this.classifyEmail({
      ownerId,
      fromEmail: from.address,
      subject,
      body,
      listUnsubscribe,
      listId,
      precedence,
      autoSubmitted,
    });

    const phishing = scanEmailForPhishing({
      from,
      replyTo,
      subject,
      body,
      htmlBody,
      attachments,
    });

    // Phishing consistency: a PHISHING verdict at/above the threshold is quarantined into
    // SPAM unless the caller pinned an explicit folder. SUSPICIOUS stays in INBOX.
    const phishingSpamThreshold = input.phishingSpamThreshold ?? 60;
    const autoQuarantined =
      !explicitFolder &&
      input.disablePhishingAutoSpam !== true &&
      phishing.verdict === 'PHISHING' &&
      phishing.riskScore >= phishingSpamThreshold;
    // Blocked-sender policy: route to SPAM unless this is the owner's own SENT/DRAFTS copy.
    // Policy failures fail open (mail is delivered normally).
    let blockedBySender = false;
    if (this.ingestPolicy && explicitFolder !== 'SENT' && explicitFolder !== 'DRAFTS') {
      try {
        blockedBySender = this.ingestPolicy.isBlocked(ownerId, from.address) === true;
      } catch {
        blockedBySender = false;
      }
    }
    const quarantined = autoQuarantined || blockedBySender;
    const folder: MailFolder = blockedBySender
      ? 'SPAM'
      : (explicitFolder ?? (autoQuarantined ? 'SPAM' : 'INBOX'));

    const threadId = this.resolveOrCreateThreadId({
      ownerId,
      messageId,
      inReplyTo,
      references,
      subject,
      fromAddress: from.address,
      toAddresses: to.map((addr) => addr.address),
    });

    const nowIso = this.now().toISOString();
    const storedMessage: StoredMailMessage = {
      id: `msg_${randomUUID()}`,
      threadId,
      ownerId,
      accountId,
      messageId,
      inReplyTo,
      references,
      from,
      to,
      cc,
      replyTo,
      subject,
      body,
      htmlBody,
      attachments,
      date,
      folder,
      category: classification.category,
      focus: phishing.verdict === 'PHISHING' ? 'OTHER' : classification.focus,
      classification,
      phishing,
      unread: input.unread ?? folder !== 'SENT',
      ...(importance ? { importance } : {}),
      ...(providerMessageId ? { providerMessageId } : {}),
      createdAt: nowIso,
    };

    const existingThread = this.threads.get(threadId);
    if (!existingThread) {
      const participants = new Set<string>([from.address]);
      for (const recipient of [...to, ...cc]) {
        participants.add(recipient.address);
      }

      const newThread: MailThreadSummary = {
        threadId,
        ownerId,
        accountIds: [accountId],
        subject: subject || '(no subject)',
        snippet: buildSnippet(body),
        participants: [...participants],
        primarySender: from.address,
        folder,
        previousFolder: quarantined ? (explicitFolder && explicitFolder !== 'SPAM' ? explicitFolder : 'INBOX') : undefined,
        category: storedMessage.category,
        focus: storedMessage.focus,
        unread: storedMessage.unread,
        flagged: false,
        pinned: false,
        ...(importance ? { importance } : {}),
        messageCount: 1,
        lastMessageAt: date,
        snoozedUntil: null,
        highestPhishingRiskScore: phishing.riskScore,
        phishingVerdict: phishing.verdict,
        labels: [],
        messages: [storedMessage],
      };
      this.threads.set(threadId, newThread);
    } else {
      this.removedOnlyThreadIds.delete(threadId);
      existingThread.messages.push(storedMessage);
      existingThread.messages.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));

      if (!existingThread.accountIds.includes(accountId)) {
        existingThread.accountIds.push(accountId);
      }
      const participantSet = new Set(existingThread.participants);
      participantSet.add(from.address);
      for (const recipient of [...to, ...cc]) {
        participantSet.add(recipient.address);
      }
      existingThread.participants = [...participantSet];
      existingThread.messageCount = existingThread.messages.length;

      const latest = existingThread.messages[existingThread.messages.length - 1] ?? storedMessage;
      existingThread.lastMessageAt = latest.date;
      existingThread.snippet = buildSnippet(latest.body);
      if (folder !== 'SENT') {
        existingThread.primarySender = from.address;
        existingThread.category = storedMessage.category;
        existingThread.focus = storedMessage.focus;
        // A reply to something the owner sent (thread only in SENT) or archived/snoozed comes back to INBOX.
        if (
          existingThread.folder === 'ARCHIVE' ||
          existingThread.folder === 'SNOOZED' ||
          existingThread.folder === 'SENT'
        ) {
          existingThread.folder = 'INBOX';
          existingThread.snoozedUntil = null;
        }
        if (quarantined && existingThread.folder === 'INBOX') {
          existingThread.previousFolder = 'INBOX';
          existingThread.folder = 'SPAM';
          existingThread.snoozedUntil = null;
        }
      }
      if (storedMessage.unread) {
        existingThread.unread = true;
      }
      if (importance && importance !== 'normal') {
        existingThread.importance = importance;
      }
      if (phishing.riskScore >= existingThread.highestPhishingRiskScore) {
        existingThread.highestPhishingRiskScore = phishing.riskScore;
        existingThread.phishingVerdict = phishing.verdict;
      }
    }

    const thread = this.threads.get(threadId)!;
    this.emitThreadChanged(thread, [storedMessage]);
    if (!internal?.suppressObserver && this.ingestObserver && explicitFolder !== 'SENT' && explicitFolder !== 'DRAFTS') {
      try {
        this.ingestObserver({
          message: { ...storedMessage },
          thread: this.cloneThread(thread),
          headers: { listId, listUnsubscribe, precedence, autoSubmitted, ...(forwardedByRule ? { quantmailForwarded: true } : {}) },
          blockedBySender,
        });
      } catch (err) {
        console.error('[smart-inbox] ingestObserver failed', {
          threadId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return {
      message: { ...storedMessage },
      thread: this.cloneThread(thread),
      classification,
      phishing,
      ...(blockedBySender ? { blockedBySender: true } : {}),
    };
  }

  /**
   * Provider-side removal (Gmail messageDeleted, Graph @removed). Matches only this owner's and
   * this account's copy with the given provider id, marks it removed and hides it from the thread.
   * Never hard-deletes: the copy stays in storage with removedAt set. Other owners' and accounts'
   * copies with the same provider id are untouched. Returns the number of copies hidden.
   */
  removeByProviderId(ownerId: string, accountId: string, providerMessageId: string, removedAt = this.now().toISOString()): number {
    const cleanId = providerMessageId.trim();
    if (!ownerId.trim() || !accountId.trim() || !cleanId) return 0;
    let hidden = 0;
    for (const thread of this.threads.values()) {
      if (thread.ownerId !== ownerId) continue;
      const matches = thread.messages.filter(
        (m) => m.accountId === accountId && m.providerMessageId === cleanId && !m.removedAt,
      );
      if (matches.length === 0) continue;
      for (const m of matches) m.removedAt = removedAt;
      thread.messages = thread.messages.filter((m) => !m.removedAt);
      hidden += matches.length;
      // Recompute the thread's unread flag from the copies still visible, so a removed unread
      // copy does not leave the thread marked unread.
      thread.unread = thread.messages.some((m) => m.unread);
      // An empty thread keeps its stored rows (messageCount 0); only the removed copies are tombstoned.
      thread.messageCount = thread.messages.length;
      // The list preview must not keep the removed text or time.
      const latest = thread.messages[thread.messages.length - 1];
      thread.snippet = latest ? buildSnippet(latest.body) : '';
      if (latest) thread.lastMessageAt = latest.date;
      if (thread.messages.length === 0) this.removedOnlyThreadIds.add(thread.threadId);
      // Emit the removed copies themselves so the write-through hook persists removed_at.
      this.emitThreadChanged(thread, matches);
    }
    return hidden;
  }

  getThread(threadId: string, ownerId?: string): MailThreadSummary | null {
    const thread = this.threads.get(threadId);
    if (!thread) return null;
    if (ownerId && thread.ownerId !== ownerId) return null;
    return this.cloneThread(thread);
  }

  /**
   * Lists threads newest first. Accepts `(filters)` or `(ownerId, filters)`; the
   * positional ownerId wins over `filters.ownerId`. `limit`/`offset` are optional.
   */
  listThreads(filters?: ThreadQueryFilters): MailThreadSummary[];
  listThreads(ownerId: string, filters?: ThreadQueryFilters): MailThreadSummary[];
  listThreads(a: string | ThreadQueryFilters = {}, b: ThreadQueryFilters = {}): MailThreadSummary[] {
    const filters = typeof a === 'string' ? { ...b, ownerId: a } : a;
    const matched = this.matchThreads(filters);
    const offset = Math.max(0, Math.floor(filters.offset ?? 0));
    const end = filters.limit === undefined ? undefined : offset + Math.max(0, Math.floor(filters.limit));
    return matched.slice(offset, end).map((thread) => this.cloneThread(thread));
  }

  /** Counts threads matching the same filters as listThreads (limit/offset ignored). */
  countThreads(ownerId: string, filters: ThreadQueryFilters = {}): number {
    return this.matchThreads({ ...filters, ownerId }).length;
  }

  /**
   * Focus-tab counts for the current list filters. Any `focus` filter is ignored so
   * the badge totals stay stable while the user switches between All / Focused / Other.
   */
  countFocusBuckets(
    ownerId: string,
    filters: ThreadQueryFilters = {},
  ): { all: number; focused: number; other: number } {
    const matched = this.matchThreads({
      ...filters,
      ownerId,
      focus: undefined,
      limit: undefined,
      offset: undefined,
    });
    let focused = 0;
    for (const thread of matched) {
      if (thread.focus === 'FOCUSED') focused += 1;
    }
    return { all: matched.length, focused, other: matched.length - focused };
  }

  private matchThreads(filters: ThreadQueryFilters): MailThreadSummary[] {
    const query = filters.q?.trim().toLowerCase() ?? '';
    const label = filters.label?.trim().toLowerCase() ?? '';
    const from = filters.from?.trim().toLowerCase() ?? '';
    const since = parseFilterDate(filters.since, 'since');
    const before = parseFilterDate(filters.before, 'before');
    const mentions = (filters.mentions ?? []).map((m) => m.trim().toLowerCase()).filter((m) => m.length > 0);
    const results: MailThreadSummary[] = [];

    for (const thread of this.threads.values()) {
      if (this.removedOnlyThreadIds.has(thread.threadId)) continue;
      if (filters.ownerId && thread.ownerId !== filters.ownerId) continue;
      if (filters.accountId && !thread.accountIds.includes(filters.accountId)) continue;
      if (filters.category && thread.category !== filters.category) continue;
      if (filters.focus && thread.focus !== filters.focus) continue;
      if (filters.folder && thread.folder !== filters.folder) continue;
      if (filters.excludeFolders && filters.excludeFolders.includes(thread.folder)) continue;
      if (filters.unreadOnly && !thread.unread) continue;
      if (filters.flaggedOnly && !thread.flagged) continue;
      if (typeof filters.unread === 'boolean' && thread.unread !== filters.unread) continue;
      if (typeof filters.flagged === 'boolean' && thread.flagged !== filters.flagged) continue;
      if (label && !(thread.labels ?? []).some((l) => l.toLowerCase() === label)) continue;
      if (typeof filters.hasAttachments === 'boolean') {
        const has = thread.messages.some((m) => (m.attachments?.length ?? 0) > 0);
        if (has !== filters.hasAttachments) continue;
      }
      if (typeof filters.pinned === 'boolean' && (thread.pinned === true) !== filters.pinned) continue;
      if (mentions.length > 0) {
        const mentioned = thread.messages.some((m) => {
          const text = m.body.toLowerCase();
          return mentions.some((needle) => text.includes(needle));
        });
        if (!mentioned) continue;
      }
      if (from) {
        const matchesFrom = thread.messages.some(
          (m) =>
            m.from.address.toLowerCase().includes(from) || (m.from.name?.toLowerCase().includes(from) ?? false),
        );
        if (!matchesFrom) continue;
      }
      const lastAt = Date.parse(thread.lastMessageAt);
      if (since !== null && !(lastAt >= since)) continue;
      if (before !== null && !(lastAt < before)) continue;

      if (query) {
        const matchesThread =
          thread.subject.toLowerCase().includes(query) ||
          thread.snippet.toLowerCase().includes(query) ||
          thread.participants.some((p) => p.toLowerCase().includes(query)) ||
          thread.messages.some(
            (m) =>
              m.subject.toLowerCase().includes(query) ||
              m.body.toLowerCase().includes(query) ||
              m.from.address.toLowerCase().includes(query) ||
              (m.from.name?.toLowerCase().includes(query) ?? false) ||
              m.to.some((t) => t.address.toLowerCase().includes(query)),
          );
        if (!matchesThread) continue;
      }

      results.push(thread);
    }

    // Same order as the sqlite keyset (pinned DESC, last_message_at DESC, thread_id DESC), so the
    // in-memory list is deterministic for same-second mail and agrees with sqlite paging.
    results.sort((x, y) => {
      const pin = (y.pinned === true ? 1 : 0) - (x.pinned === true ? 1 : 0);
      if (pin !== 0) return pin;
      const time = Date.parse(y.lastMessageAt) - Date.parse(x.lastMessageAt);
      if (time !== 0) return time;
      return x.threadId < y.threadId ? 1 : x.threadId > y.threadId ? -1 : 0;
    });
    return results;
  }

  /**
   * Reassigns a thread's Smart Inbox category and (by default) records a durable
   * per-user learned sender override so future mail from that sender routes there automatically.
   */
  reassignThreadCategory(
    ownerId: string,
    threadId: string,
    category: MailCategory,
    options: { learnSenderOverride?: boolean } = {},
  ): { thread: MailThreadSummary; learnedOverride: SenderCategoryOverride | null } {
    if (!isValidMailCategory(category)) {
      throw new SmartInboxError('INVALID_CATEGORY', `Invalid category '${String(category)}'`, 400);
    }

    const thread = this.threads.get(threadId);
    if (!thread) {
      throw new SmartInboxError('THREAD_NOT_FOUND', `Thread '${threadId}' not found`, 404);
    }
    if (thread.ownerId !== ownerId) {
      throw new SmartInboxError('OWNER_MISMATCH', `Thread '${threadId}' does not belong to owner '${ownerId}'`, 403);
    }

    const newFocus = focusForCategory(category);
    thread.category = category;
    thread.focus = newFocus;
    for (const msg of thread.messages) {
      msg.category = category;
      msg.focus = newFocus;
    }

    let learnedOverride: SenderCategoryOverride | null = null;
    if (options.learnSenderOverride !== false && thread.primarySender) {
      learnedOverride = this.setSenderCategoryOverride(
        ownerId,
        thread.primarySender,
        category,
        'THREAD_REASSIGN',
      );
    }

    this.emitThreadChanged(thread, thread.messages);
    return {
      thread: this.cloneThread(thread),
      learnedOverride,
    };
  }

  /**
   * Snoozes a thread out of INBOX until `snoozeUntilIso`.
   */
  snoozeThread(ownerId: string, threadId: string, snoozeUntilIso: string): MailThreadSummary {
    const thread = this.threads.get(threadId);
    if (!thread) {
      throw new SmartInboxError('THREAD_NOT_FOUND', `Thread '${threadId}' not found`, 404);
    }
    if (thread.ownerId !== ownerId) {
      throw new SmartInboxError('OWNER_MISMATCH', `Thread '${threadId}' does not belong to owner '${ownerId}'`, 403);
    }

    const targetMs = Date.parse(snoozeUntilIso);
    if (Number.isNaN(targetMs)) {
      throw new SmartInboxError('INVALID_SNOOZE_TIME', `Invalid snoozeUntil timestamp '${snoozeUntilIso}'`, 400);
    }

    thread.previousFolder = thread.folder === 'SNOOZED' ? (thread.previousFolder ?? 'INBOX') : thread.folder;
    thread.folder = 'SNOOZED';
    thread.snoozedUntil = new Date(targetMs).toISOString();
    thread.unread = false;
    this.emitThreadChanged(thread);
    return this.cloneThread(thread);
  }

  /**
   * Mutates live thread state (unread, flagged/starred, folder moves like ARCHIVE/TRASH/INBOX).
   * Enforces strict owner isolation (403 OWNER_MISMATCH).
   */
  updateThreadState(
    ownerId: string,
    threadId: string,
    patch: { unread?: boolean; flagged?: boolean; pinned?: boolean; folder?: MailFolder; importance?: MailImportance },
  ): MailThreadSummary {
    const thread = this.threads.get(threadId);
    if (!thread) {
      throw new SmartInboxError('THREAD_NOT_FOUND', `Thread '${threadId}' not found`, 404);
    }
    if (thread.ownerId !== ownerId) {
      throw new SmartInboxError('OWNER_MISMATCH', `Thread '${threadId}' does not belong to owner '${ownerId}'`, 403);
    }

    if (patch.folder !== undefined) {
      if (!isValidMailFolder(patch.folder)) {
        throw new SmartInboxError('INVALID_FOLDER', `Invalid folder '${String(patch.folder)}'`, 400);
      }
      thread.previousFolder = thread.folder;
      thread.folder = patch.folder;
      if (patch.folder !== 'SNOOZED') {
        thread.snoozedUntil = null;
      }
      for (const msg of thread.messages) {
        msg.folder = patch.folder;
      }
    }

    if (typeof patch.unread === 'boolean') {
      thread.unread = patch.unread;
      for (const msg of thread.messages) {
        msg.unread = patch.unread;
      }
    }

    if (typeof patch.flagged === 'boolean') {
      thread.flagged = patch.flagged;
    }
    if (typeof patch.pinned === 'boolean') {
      thread.pinned = patch.pinned;
    }
    if (patch.importance !== undefined) {
      const importance = parseMailImportance(patch.importance);
      if (importance === 'normal' || importance === undefined) delete thread.importance;
      else thread.importance = importance;
    }

    const messagesChanged = patch.folder !== undefined || typeof patch.unread === 'boolean';
    this.emitThreadChanged(thread, messagesChanged ? thread.messages : undefined);
    return this.cloneThread(thread);
  }

  /**
   * Wakes up all snoozed threads whose `snoozedUntil <= now` back to INBOX.
   */
  processDueSnoozes(now: Date = this.now()): MailThreadSummary[] {
    const nowMs = now.getTime();
    const awakened: MailThreadSummary[] = [];

    for (const thread of this.threads.values()) {
      if (thread.folder !== 'SNOOZED' || !thread.snoozedUntil) continue;
      if (Date.parse(thread.snoozedUntil) <= nowMs) {
        thread.folder = 'INBOX';
        thread.snoozedUntil = null;
        thread.unread = true;
        thread.lastMessageAt = now.toISOString();
        this.emitThreadChanged(thread);
        awakened.push(this.cloneThread(thread));
      }
    }

    return awakened;
  }

  // ---- Drafts Store ----

  createDraft(input: CreateDraftInput): MailDraft {
    if (!input.ownerId?.trim()) {
      throw new SmartInboxError('INVALID_OWNER_ID', 'ownerId is required', 400);
    }
    if (!input.accountId?.trim()) {
      throw new SmartInboxError('INVALID_ACCOUNT_ID', 'accountId is required', 400);
    }
    if (!input.from?.trim()) {
      throw new SmartInboxError('INVALID_FROM', 'from address is required', 400);
    }

    const nowIso = this.now().toISOString();
    const draft: MailDraft = {
      draftId: `dft_${randomUUID()}`,
      ownerId: input.ownerId.trim(),
      accountId: input.accountId.trim(),
      from: input.from.trim(),
      to: [...(input.to ?? [])],
      cc: [...(input.cc ?? [])],
      bcc: [...(input.bcc ?? [])],
      subject: input.subject ?? '',
      body: input.body ?? '',
      htmlBody: input.htmlBody,
      attachments: normalizeAttachments(input.attachments),
      inReplyTo: input.inReplyTo,
      references: input.references ? [...input.references] : undefined,
      threadId: input.threadId,
      importance: parseMailImportance(input.importance),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.drafts.set(draft.draftId, draft);
    this.emitDraftChanged(draft);
    return this.cloneDraft(draft);
  }

  getDraft(draftId: string, ownerId?: string): MailDraft | null {
    const draft = this.drafts.get(draftId);
    if (!draft) return null;
    if (ownerId && draft.ownerId !== ownerId) return null;
    return this.cloneDraft(draft);
  }

  listDrafts(ownerId?: string): MailDraft[] {
    const out: MailDraft[] = [];
    for (const draft of this.drafts.values()) {
      if (ownerId && draft.ownerId !== ownerId) continue;
      out.push(this.cloneDraft(draft));
    }
    out.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return out;
  }

  deleteDraft(draftId: string, ownerId: string): boolean {
    const draft = this.drafts.get(draftId);
    if (!draft) return false;
    if (draft.ownerId !== ownerId) {
      throw new SmartInboxError('OWNER_MISMATCH', `Draft '${draftId}' does not belong to owner '${ownerId}'`, 403);
    }
    return this.removeDraft(draftId);
  }

  /**
   * Patches an existing draft in place, preserving immutable ownership fields and
   * refreshing `updatedAt`. Enforces strict owner isolation.
   */
  updateDraft(draftId: string, ownerId: string, patch: UpdateDraftInput): MailDraft {
    const draft = this.drafts.get(draftId);
    if (!draft) {
      throw new SmartInboxError('DRAFT_NOT_FOUND', `Draft '${draftId}' not found`, 404);
    }
    if (draft.ownerId !== ownerId) {
      throw new SmartInboxError('OWNER_MISMATCH', `Draft '${draftId}' does not belong to owner '${ownerId}'`, 403);
    }

    if (patch.from !== undefined) {
      const from = patch.from.trim();
      if (!from) {
        throw new SmartInboxError('INVALID_FROM', 'from address is required', 400);
      }
      draft.from = from;
    }
    if (patch.to !== undefined) draft.to = [...patch.to];
    if (patch.cc !== undefined) draft.cc = [...patch.cc];
    if (patch.bcc !== undefined) draft.bcc = [...patch.bcc];
    if (patch.subject !== undefined) draft.subject = patch.subject;
    if (patch.body !== undefined) draft.body = patch.body;
    if (patch.htmlBody !== undefined) {
      draft.htmlBody = patch.htmlBody;
    }
    if (patch.attachments !== undefined) {
      draft.attachments = normalizeAttachments(patch.attachments);
    }
    if (patch.inReplyTo !== undefined) draft.inReplyTo = patch.inReplyTo;
    if (patch.references !== undefined) draft.references = [...patch.references];
    if (patch.threadId !== undefined) draft.threadId = patch.threadId;
    if (patch.importance !== undefined) {
      draft.importance = parseMailImportance(patch.importance);
    }

    draft.updatedAt = this.now().toISOString();
    this.emitDraftChanged(draft);
    return this.cloneDraft(draft);
  }

  // ---- Scheduled-Send Queue & Immediate Outbound Dispatch ----

  async queueOrSendEmail(input: SendMailInput, sender?: MoxClientPort): Promise<SendMailResult> {
    if (!input.ownerId?.trim()) {
      throw new SmartInboxError('INVALID_OWNER_ID', 'ownerId is required', 400);
    }
    if (!input.accountId?.trim()) {
      throw new SmartInboxError('INVALID_ACCOUNT_ID', 'accountId is required', 400);
    }
    if (!input.from?.trim()) {
      throw new SmartInboxError('INVALID_FROM', 'from address is required', 400);
    }
    if (!Array.isArray(input.to) || input.to.length === 0) {
      throw new SmartInboxError('INVALID_RECIPIENTS', 'At least one "to" recipient is required', 400);
    }

    // An approved send never reads the live draft: files and importance may have changed after approval.
    const draft = !input.approvalGrantId && input.draftId ? this.drafts.get(input.draftId) : undefined;
    const inheritedAttachments =
      input.attachments === undefined && !input.approvalGrantId && draft && draft.ownerId === input.ownerId.trim()
        ? draft.attachments
        : undefined;
    const effectiveAttachments = input.attachments ?? inheritedAttachments;

    const nowDate = this.now();
    if (input.scheduledAt) {
      const scheduledMs = Date.parse(input.scheduledAt);
      if (Number.isNaN(scheduledMs)) {
        throw new SmartInboxError('INVALID_SCHEDULED_AT', `Invalid scheduledAt timestamp '${input.scheduledAt}'`, 400);
      }

      if (scheduledMs > nowDate.getTime()) {
        const job: ScheduledSendJob = {
          jobId: `sched_${randomUUID()}`,
          ownerId: input.ownerId.trim(),
          accountId: input.accountId.trim(),
          from: input.from.trim(),
          to: [...input.to],
          cc: [...(input.cc ?? [])],
          bcc: [...(input.bcc ?? [])],
          subject: input.subject,
          body: input.body,
          htmlBody: input.htmlBody,
          attachments: normalizeAttachments(effectiveAttachments),
          inReplyTo: input.inReplyTo,
          references: input.references ? [...input.references] : undefined,
          draftId: input.draftId,
          approvalGrantId: input.approvalGrantId,
          importance: parseMailImportance(input.importance ?? draft?.importance),
          scheduledAt: new Date(scheduledMs).toISOString(),
          status: 'SCHEDULED',
          createdAt: nowDate.toISOString(),
        };
        this.scheduledSends.set(job.jobId, job);
        this.emitScheduledSendChanged(job);
        if (input.draftId) {
          this.removeDraft(input.draftId);
        }
        return {
          status: 'SCHEDULED',
          job: { ...job, to: [...job.to], cc: [...job.cc], bcc: [...job.bcc] },
        };
      }
    }

    return this.executeImmediateSend({ ...input, attachments: effectiveAttachments }, sender);
  }

  cancelScheduledSend(jobId: string, ownerId: string): ScheduledSendJob {
    const job = this.scheduledSends.get(jobId);
    if (!job) {
      throw new SmartInboxError('SCHEDULED_SEND_NOT_FOUND', `Scheduled send '${jobId}' not found`, 404);
    }
    if (job.ownerId !== ownerId) {
      throw new SmartInboxError('OWNER_MISMATCH', `Scheduled send '${jobId}' does not belong to owner '${ownerId}'`, 403);
    }
    if (job.status !== 'SCHEDULED') {
      throw new SmartInboxError('INVALID_JOB_STATE', `Scheduled send '${jobId}' is already '${job.status}'`, 409);
    }
    job.status = 'CANCELLED';
    this.emitScheduledSendChanged(job);
    return { ...job, to: [...job.to], cc: [...job.cc], bcc: [...job.bcc] };
  }

  /** Status of one owned scheduled/undo-send job, without its content. Null when missing or not owned. */
  getScheduledSendStatus(
    ownerId: string,
    jobId: string,
  ): Pick<ScheduledSendJob, 'jobId' | 'status' | 'scheduledAt' | 'executedAt' | 'messageId' | 'error'> | null {
    const job = this.scheduledSends.get(jobId);
    if (!job || !ownerId?.trim() || job.ownerId !== ownerId.trim()) return null;
    return {
      jobId: job.jobId,
      status: job.status,
      scheduledAt: job.scheduledAt,
      ...(job.executedAt ? { executedAt: job.executedAt } : {}),
      ...(job.messageId ? { messageId: job.messageId } : {}),
      ...(job.error ? { error: job.error } : {}),
    };
  }

  listScheduledSends(ownerId?: string, status?: ScheduledSendJob['status']): ScheduledSendJob[] {
    const out: ScheduledSendJob[] = [];
    for (const job of this.scheduledSends.values()) {
      if (ownerId && job.ownerId !== ownerId) continue;
      if (status && job.status !== status) continue;
      out.push({ ...job, to: [...job.to], cc: [...job.cc], bcc: [...job.bcc] });
    }
    out.sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));
    return out;
  }

  async processDueScheduledSends(
    now: Date = this.now(),
    sender?: MoxClientPort,
  ): Promise<ScheduledSendJob[]> {
    const nowMs = now.getTime();
    const processed: ScheduledSendJob[] = [];

    for (const job of this.scheduledSends.values()) {
      if (job.status !== 'SCHEDULED') continue;
      if (Date.parse(job.scheduledAt) > nowMs) continue;

      try {
        const result = await this.executeImmediateSend(
          {
            ownerId: job.ownerId,
            accountId: job.accountId,
            from: job.from,
            to: job.to,
            cc: job.cc,
            bcc: job.bcc,
            subject: job.subject,
            body: job.body,
            htmlBody: job.htmlBody,
            attachments: job.attachments,
            inReplyTo: job.inReplyTo,
            references: job.references,
            approvalGrantId: job.approvalGrantId,
            importance: job.importance,
          },
          sender,
        );
        job.status = 'SENT';
        job.executedAt = now.toISOString();
        job.messageId = result.message.messageId;
      } catch (err) {
        job.status = 'FAILED';
        job.executedAt = now.toISOString();
        job.error = err instanceof Error ? err.message : String(err);
      }
      this.emitScheduledSendChanged(job);
      processed.push({ ...job, to: [...job.to], cc: [...job.cc], bcc: [...job.bcc] });
    }

    return processed;
  }

  // ---- Owner-scoped gap features (labels, report, contacts, policy, pending send, export) ----

  /** Installs (or clears with null) the blocked-sender policy used by ingestEmail. */
  setIngestPolicy(policy: IngestPolicy | null): void {
    this.ingestPolicy = policy;
  }

  /** Installs (or clears with null) the per-account sender resolver used by all send paths. */
  setAccountSenderResolver(resolver: AccountSenderResolver | null): void {
    this.accountSenderResolver = resolver;
  }

  /** Owner-first alias of getDraft(draftId, ownerId). Returns null when missing or not owned. */
  getOwnedDraft(ownerId: string, draftId: string): MailDraft | null {
    if (!ownerId?.trim()) return null;
    return this.getDraft(draftId, ownerId.trim());
  }

  /** Adds/removes labels on an owned thread. Remove wins over add for the same label. */
  setThreadLabels(
    ownerId: string,
    threadId: string,
    change: { add?: string[]; remove?: string[] },
  ): MailThreadSummary {
    const thread = this.requireOwnedThread(ownerId, threadId);
    const removeKeys = new Set(normalizeThreadLabels(change.remove ?? []).map((l) => l.toLowerCase()));
    const kept = (thread.labels ?? []).filter((l) => !removeKeys.has(l.toLowerCase()));
    const added = normalizeThreadLabels(change.add ?? []).filter((l) => !removeKeys.has(l.toLowerCase()));
    thread.labels = normalizeThreadLabels([...kept, ...added]);
    this.emitThreadChanged(thread);
    return this.cloneThread(thread);
  }

  /** Distinct labels across an owner's threads, sorted case-insensitively. */
  listLabels(ownerId: string): string[] {
    const byKey = new Map<string, string>();
    for (const thread of this.threads.values()) {
      if (thread.ownerId !== ownerId) continue;
      for (const label of thread.labels ?? []) {
        const key = label.toLowerCase();
        if (!byKey.has(key)) byKey.set(key, label);
      }
    }
    return [...byKey.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  }

  /** Reports an owned thread and moves it (and its messages) to SPAM. */
  reportThread(
    ownerId: string,
    threadId: string,
    input: { reason: ThreadReportReason | Lowercase<ThreadReportReason>; note?: string },
  ): ReportThreadResult {
    const reason = String(input?.reason ?? '').toUpperCase() as ThreadReportReason;
    if (!THREAD_REPORT_REASONS.includes(reason)) {
      throw new SmartInboxError('INVALID_REPORT_REASON', `reason must be one of ${THREAD_REPORT_REASONS.join(', ')}`, 400);
    }
    const note = input.note?.trim();
    if (note && note.length > MAX_REPORT_NOTE_LENGTH) {
      throw new SmartInboxError('INVALID_REPORT_NOTE', `note must be at most ${MAX_REPORT_NOTE_LENGTH} characters`, 400);
    }
    const thread = this.requireOwnedThread(ownerId, threadId);
    const previousFolder = thread.folder;
    if (thread.folder !== 'SPAM') {
      thread.previousFolder = thread.folder;
      thread.folder = 'SPAM';
    }
    thread.snoozedUntil = null;
    for (const message of thread.messages) {
      if (message.folder !== 'SENT') message.folder = 'SPAM';
    }
    const report: ThreadReport = {
      reportId: `rpt_${randomUUID()}`,
      ownerId: thread.ownerId,
      threadId,
      reason,
      ...(note ? { note } : {}),
      senderEmail: thread.primarySender || undefined,
      previousFolder,
      createdAt: this.now().toISOString(),
    };
    this.threadReports.push(report);
    this.emitThreadChanged(thread, thread.messages);
    return { ok: true, threadId, folder: thread.folder, reportId: report.reportId, thread: this.cloneThread(thread) };
  }

  /** Reports filed by an owner, newest first. */
  listThreadReports(ownerId: string): ThreadReport[] {
    return this.threadReports
      .filter((r) => r.ownerId === ownerId)
      .map((r) => ({ ...r }))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  /**
   * Contacts ranked by frequency + recency (score = count + exp(-ageDays/30) * 5).
   * Counts recipients of SENT mail and senders of received mail; excludes the owner's own addresses.
   */
  listContacts(
    ownerId: string,
    options: { q?: string; limit?: number; selfAddresses?: string[] } = {},
  ): MailContact[] {
    const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 20)));
    const q = options.q?.trim().toLowerCase() ?? '';
    const self = new Set((options.selfAddresses ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean));
    const owned = [...this.threads.values()].filter((t) => t.ownerId === ownerId);
    for (const thread of owned) {
      for (const m of thread.messages) {
        if (m.folder === 'SENT' && m.from.address) self.add(m.from.address.toLowerCase());
      }
    }

    const stats = new Map<string, { email: string; name?: string; nameAt: number; count: number; lastMs: number }>();
    const record = (addr: ParsedEmailAddress, atMs: number) => {
      const email = addr.address?.trim().toLowerCase();
      if (!email || self.has(email)) return;
      const entry = stats.get(email) ?? { email, nameAt: -Infinity, count: 0, lastMs: -Infinity };
      entry.count += 1;
      entry.lastMs = Math.max(entry.lastMs, atMs);
      const name = addr.name?.trim();
      if (name && atMs >= entry.nameAt) {
        entry.name = name;
        entry.nameAt = atMs;
      }
      stats.set(email, entry);
    };
    for (const thread of owned) {
      for (const m of thread.messages) {
        const atMs = Number.isNaN(Date.parse(m.date)) ? 0 : Date.parse(m.date);
        if (m.folder === 'SENT') {
          for (const r of [...m.to, ...m.cc]) record(r, atMs);
        } else {
          record(m.from, atMs);
        }
      }
    }

    const nowMs = this.now().getTime();
    const contacts: MailContact[] = [];
    for (const s of stats.values()) {
      if (q && !s.email.includes(q) && !(s.name?.toLowerCase().includes(q) ?? false)) continue;
      const ageDays = Math.max(0, (nowMs - s.lastMs) / 86_400_000);
      const score = Math.round((s.count + Math.exp(-ageDays / 30) * 5) * 1000) / 1000;
      contacts.push({
        email: s.email,
        ...(s.name ? { name: s.name } : {}),
        count: s.count,
        lastContactedAt: new Date(s.lastMs).toISOString(),
        score,
      });
    }
    contacts.sort((a, b) => b.score - a.score || Date.parse(b.lastContactedAt) - Date.parse(a.lastContactedAt));
    return contacts.slice(0, limit);
  }

  /**
   * Schedules an undo-able send. Exactly one of delaySeconds / sendAt is required and
   * it must resolve to at least 1s in the future. Cancel with cancelPendingSend.
   */
  async createPendingSend(
    ownerId: string,
    input: Omit<SendMailInput, 'ownerId' | 'scheduledAt'> & { ownerId?: string },
    timing: { delaySeconds?: number; sendAt?: string | Date },
  ): Promise<PendingSendResult> {
    const owner = ownerId?.trim();
    if (!owner) throw new SmartInboxError('INVALID_OWNER_ID', 'ownerId is required', 400);
    if (input.ownerId && input.ownerId.trim() !== owner) {
      throw new SmartInboxError('OWNER_MISMATCH', 'input.ownerId does not match ownerId', 403);
    }
    const hasDelay = timing?.delaySeconds !== undefined && timing?.delaySeconds !== null;
    const hasAt = timing?.sendAt !== undefined && timing?.sendAt !== null && timing?.sendAt !== '';
    if (hasDelay === hasAt) {
      throw new SmartInboxError('INVALID_SEND_DELAY', 'Provide exactly one of delaySeconds or sendAt', 400);
    }
    const nowMs = this.now().getTime();
    let sendMs: number;
    if (hasDelay) {
      const delay = Number(timing.delaySeconds);
      if (!Number.isFinite(delay) || delay < 1) {
        throw new SmartInboxError('INVALID_SEND_DELAY', 'delaySeconds must be a number >= 1', 400);
      }
      sendMs = nowMs + Math.round(delay * 1000);
    } else {
      sendMs = timing.sendAt instanceof Date ? timing.sendAt.getTime() : Date.parse(String(timing.sendAt));
      if (Number.isNaN(sendMs) || sendMs - nowMs < 1000) {
        throw new SmartInboxError('INVALID_SEND_DELAY', 'sendAt must be a valid date at least 1s in the future', 400);
      }
    }
    const result = await this.queueOrSendEmail({
      ...input,
      ownerId: owner,
      scheduledAt: new Date(sendMs).toISOString(),
    } as SendMailInput);
    if (result.status !== 'SCHEDULED') {
      throw new SmartInboxError('INVALID_SEND_DELAY', 'Pending send was not scheduled', 500);
    }
    return { status: 'pending', jobId: result.job.jobId, sendAt: result.job.scheduledAt, job: result.job };
  }

  /** Cancels a pending/scheduled send. False when missing, not owned, or no longer SCHEDULED. */
  cancelPendingSend(ownerId: string, jobId: string): boolean {
    const job = this.scheduledSends.get(jobId);
    if (!job || job.ownerId !== ownerId || job.status !== 'SCHEDULED') return false;
    job.status = 'CANCELLED';
    this.emitScheduledSendChanged(job);
    return true;
  }

  /** JSON-safe export of everything the engine holds for one owner. */
  exportUserData(ownerId: string): UserDataExport {
    const owned = [...this.threads.values()]
      .filter((t) => t.ownerId === ownerId)
      .sort((a, b) => Date.parse(b.lastMessageAt) - Date.parse(a.lastMessageAt))
      .map((t) => this.cloneThread(t));
    const data: UserDataExport = {
      exportedAt: this.now().toISOString(),
      ownerId,
      threads: owned.map(({ messages: _messages, ...rest }) => rest),
      messages: owned.flatMap((t) => t.messages),
      drafts: this.listDrafts(ownerId),
      labels: this.listLabels(ownerId),
      scheduledSends: this.listScheduledSends(ownerId).map(({ approvalGrantId: _grant, ...rest }) => rest),
      senderOverrides: this.listSenderCategoryOverrides(ownerId),
      reports: this.listThreadReports(ownerId),
    };
    return JSON.parse(JSON.stringify(data)) as UserDataExport;
  }

  private requireOwnedThread(ownerId: string, threadId: string): MailThreadSummary {
    const owner = ownerId?.trim();
    if (!owner) throw new SmartInboxError('INVALID_OWNER_ID', 'ownerId is required', 400);
    const thread = this.threads.get(threadId);
    if (!thread || thread.ownerId !== owner) {
      throw new SmartInboxError('THREAD_NOT_FOUND', `Thread '${threadId}' not found`, 404);
    }
    if (!thread.labels) thread.labels = [];
    return thread;
  }

  getStats(ownerId?: string) {
    const owned = (item: { ownerId: string }) => ownerId === undefined || item.ownerId === ownerId;
    let threads = 0;
    let messages = 0;
    for (const thread of this.threads.values()) {
      if (!owned(thread) || this.removedOnlyThreadIds.has(thread.threadId)) continue;
      threads++;
      messages += thread.messageCount;
    }
    return {
      threads,
      messages,
      drafts: [...this.drafts.values()].filter(owned).length,
      scheduledSends: [...this.scheduledSends.values()].filter((j) => owned(j) && j.status === 'SCHEDULED').length,
      learnedOverrides: this.listSenderCategoryOverrides(ownerId).length,
    };
  }

  private async executeImmediateSend(
    input: SendMailInput,
    sender?: MoxClientPort,
  ): Promise<{
    status: 'SENT';
    message: StoredMailMessage;
    thread: MailThreadSummary;
    delivery?: MoxSendResult;
  }> {
    // Per-account sender wins when the resolver returns one; resolver errors propagate.
    const accountId = input.accountId?.trim();
    if (accountId && this.accountSenderResolver) {
      const resolved = this.accountSenderResolver(accountId, input.ownerId.trim());
      if (resolved) sender = resolved;
    }
    const importance = parseMailImportance(input.importance);
    const extra: Record<string, string> = {};
    for (const [name, value] of Object.entries(input.extraHeaders ?? {})) {
      if (/^X-[A-Za-z0-9-]{1,64}$/.test(name) && typeof value === 'string' && !/[\r\n]/.test(value)) {
        extra[name] = value.slice(0, 998);
      }
    }
    const sendHeaders: Record<string, string> = {
      ...extra,
      ...importanceHeaders(importance),
      ...(input.approvalGrantId ? { 'X-Quant-Approval-Grant': input.approvalGrantId } : {}),
    };
    // Attachments without content (metadata-only) cannot be transmitted and are skipped.
    const attachedFiles = (input.attachments ?? [])
      .map((item) => ({ item, data: item.contentBase64?.replace(/\s+/g, '') }))
      .filter((entry): entry is { item: MailAttachmentInput; data: string } => Boolean(entry.data))
      .map(({ item, data }) => ({
        Name: item.filename?.trim() || 'attachment.bin',
        ContentType: item.contentType?.trim() || 'application/octet-stream',
        Data: data,
      }));
    let delivery: MoxSendResult | undefined;
    if (sender) {
      delivery = await sender.sendMessage({
        ...(attachedFiles.length > 0 ? { attachedFiles } : {}),
        from: input.from,
        to: input.to,
        cc: input.cc,
        bcc: input.bcc,
        subject: input.subject,
        text: input.body,
        html: input.htmlBody,
        inReplyTo: input.inReplyTo,
        references: input.references,
        headers: Object.keys(sendHeaders).length > 0 ? sendHeaders : undefined,
      });
    }

    if (input.draftId) {
      this.removeDraft(input.draftId);
    }

    const ingested = this.ingestEmail({
      ownerId: input.ownerId,
      accountId: input.accountId,
      from: input.from,
      to: input.to,
      cc: input.cc,
      subject: input.subject,
      body: input.body,
      htmlBody: input.htmlBody,
      attachments: input.attachments,
      messageId: delivery?.messageId,
      inReplyTo: input.inReplyTo,
      references: input.references,
      folder: 'SENT',
      unread: false,
      importance,
      date: this.now().toISOString(),
    });

    return {
      status: 'SENT',
      message: ingested.message,
      thread: ingested.thread,
      delivery,
    };
  }

  /**
   * Finds this owner's stored message with the given RFC 5322 Message-ID, sender and content hash
   * in one direction (sent = SENT folder, received = any other folder). A permanently deleted
   * thread is gone from `threads`, so a stale index entry never blocks a re-delivery of mail the
   * owner deleted.
   */
  private findMessageByRfcId(
    ownerId: string,
    accountId: string,
    messageId: string,
    fromAddress: string,
    contentHash: string,
    sent: boolean,
  ): { message: StoredMailMessage; thread: MailThreadSummary } | undefined {
    const threadId = this.ownerMessageIdToThreadId.get(ownerId)?.get(messageId);
    if (!threadId) return undefined;
    const thread = this.threads.get(threadId);
    if (!thread || thread.ownerId !== ownerId) return undefined;
    const sender = fromAddress.trim().toLowerCase();
    // The index also maps In-Reply-To/References ids, so confirm an actual stored copy.
    const message = thread.messages.find(
      (m) =>
        m.messageId === messageId &&
        m.accountId === accountId &&
        (m.from?.address ?? '').trim().toLowerCase() === sender &&
        m.folder !== 'DRAFTS' &&
        (m.folder === 'SENT') === sent &&
        mailContentHash(m.subject, m.body) === contentHash,
    );
    return message ? { message, thread } : undefined;
  }

  private resolveOrCreateThreadId(params: {
    ownerId: string;
    messageId: string;
    inReplyTo: string | null;
    references: string[];
    subject: string;
    fromAddress: string;
    toAddresses: string[];
  }): string {
    let ownerIndex = this.ownerMessageIdToThreadId.get(params.ownerId);
    if (!ownerIndex) {
      ownerIndex = new Map<string, string>();
      this.ownerMessageIdToThreadId.set(params.ownerId, ownerIndex);
    }

    // 1. Check RFC 5322 References, In-Reply-To, and Message-ID (handles out-of-order arrivals!)
    const candidateIds: string[] = [];
    if (params.inReplyTo) candidateIds.push(params.inReplyTo);
    for (let i = params.references.length - 1; i >= 0; i -= 1) {
      const ref = params.references[i];
      if (ref) candidateIds.push(ref);
    }
    candidateIds.push(params.messageId);

    let resolvedThreadId: string | undefined;
    for (const id of candidateIds) {
      const existing = ownerIndex.get(id);
      if (existing) {
        resolvedThreadId = existing;
        break;
      }
    }

    // 2. Fallback: reply/forward normalized subject + participant overlap when headers were stripped
    if (!resolvedThreadId && isReplyOrForwardSubject(params.subject)) {
      const normalizedSubject = normalizeSubjectForThread(params.subject);
      if (normalizedSubject) {
        const msgParticipants = new Set<string>([params.fromAddress, ...params.toAddresses]);
        for (const thread of this.threads.values()) {
          if (thread.ownerId !== params.ownerId) continue;
          if (normalizeSubjectForThread(thread.subject) !== normalizedSubject) continue;
          const overlaps = thread.participants.some((p) => msgParticipants.has(p));
          if (overlaps) {
            resolvedThreadId = thread.threadId;
            break;
          }
        }
      }
    }

    if (!resolvedThreadId) {
      resolvedThreadId = `thr_${randomUUID()}`;
    }

    // Register current Message-ID and all referenced parent IDs so out-of-order parents/siblings group together
    ownerIndex.set(params.messageId, resolvedThreadId);
    if (params.inReplyTo) {
      ownerIndex.set(params.inReplyTo, resolvedThreadId);
    }
    for (const ref of params.references) {
      ownerIndex.set(ref, resolvedThreadId);
    }

    return resolvedThreadId;
  }

  /**
   * Re-installs a persisted thread after a restart without re-ingesting it: thread id, folder,
   * unread/flagged, snooze, category, and labels are kept exactly as stored, and the RFC 5322
   * Message-ID index is rebuilt so later replies thread correctly. Does not fire write-through
   * hooks. Replaces any in-memory copy with the same id.
   */
  restoreThread(
    thread: MailThreadSummary,
    messages: StoredMailMessage[] = thread.messages ?? [],
    options: { removedOnly?: boolean } = {},
  ): MailThreadSummary {
    const ownerId = thread.ownerId?.trim();
    if (!ownerId || !thread.threadId?.trim()) {
      throw new SmartInboxError('INVALID_THREAD', 'restoreThread requires threadId and ownerId', 400);
    }
    const sorted = messages
      .filter((m) => m && m.ownerId === ownerId)
      .map((m) => ({ ...m, threadId: thread.threadId }))
      .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));

    const restored: MailThreadSummary = {
      ...thread,
      ownerId,
      accountIds: [...(thread.accountIds ?? [])],
      participants: [...(thread.participants ?? [])],
      labels: normalizeThreadLabels(thread.labels ?? []),
      snoozedUntil: thread.snoozedUntil ?? null,
      messageCount: sorted.length > 0 ? sorted.length : thread.messageCount,
      messages: sorted,
    };
    // A row counting more copies than are visible missed a removal: its preview and unread flag are stale.
    const latest = sorted[sorted.length - 1];
    if (latest && thread.messageCount > sorted.length) {
      restored.unread = restored.unread && sorted.some((m) => m.unread);
      restored.snippet = buildSnippet(latest.body);
      restored.lastMessageAt = latest.date;
    } else if (!latest && options.removedOnly) {
      restored.unread = false;
      restored.snippet = '';
    }
    this.threads.set(restored.threadId, restored);
    if (options.removedOnly && sorted.length === 0) this.removedOnlyThreadIds.add(restored.threadId);
    else this.removedOnlyThreadIds.delete(restored.threadId);

    let ownerIndex = this.ownerMessageIdToThreadId.get(ownerId);
    if (!ownerIndex) {
      ownerIndex = new Map<string, string>();
      this.ownerMessageIdToThreadId.set(ownerId, ownerIndex);
    }
    for (const msg of sorted) {
      if (msg.messageId) ownerIndex.set(msg.messageId, restored.threadId);
      if (msg.inReplyTo) ownerIndex.set(msg.inReplyTo, restored.threadId);
      for (const ref of msg.references ?? []) {
        if (ref) ownerIndex.set(ref, restored.threadId);
      }
    }
    return this.cloneThread(restored);
  }

  /** Re-installs a persisted draft after a restart. Does not fire write-through hooks. */
  restoreDraft(draft: MailDraft): MailDraft {
    if (!draft.draftId?.trim() || !draft.ownerId?.trim()) {
      throw new SmartInboxError('INVALID_DRAFT', 'restoreDraft requires draftId and ownerId', 400);
    }
    const restored: MailDraft = {
      ...draft,
      to: [...(draft.to ?? [])],
      cc: [...(draft.cc ?? [])],
      bcc: [...(draft.bcc ?? [])],
      references: draft.references ? [...draft.references] : undefined,
      attachments: cloneAttachments(draft.attachments),
    };
    this.drafts.set(restored.draftId, restored);
    return this.cloneDraft(restored);
  }

  /** Re-installs a persisted scheduled-send job after a restart. Does not fire write-through hooks. */
  restoreScheduledSend(job: ScheduledSendJob): ScheduledSendJob {
    if (!job.jobId?.trim() || !job.ownerId?.trim()) {
      throw new SmartInboxError('INVALID_JOB', 'restoreScheduledSend requires jobId and ownerId', 400);
    }
    const restored: ScheduledSendJob = {
      ...job,
      to: [...(job.to ?? [])],
      cc: [...(job.cc ?? [])],
      bcc: [...(job.bcc ?? [])],
      references: job.references ? [...job.references] : undefined,
    };
    this.scheduledSends.set(restored.jobId, restored);
    return { ...restored, to: [...restored.to], cc: [...restored.cc], bcc: [...restored.bcc] };
  }

  /** Installs or replaces the write-through persistence hooks after construction. */
  setThreadPersistenceHooks(hooks: {
    onThreadChanged?: (thread: MailThreadSummary, messages?: StoredMailMessage[]) => void;
    onThreadDeleted?: (threadId: string, ownerId: string) => void;
    onDraftChanged?: (draft: MailDraft) => void;
    onDraftDeleted?: (draftId: string, ownerId: string) => void;
    onScheduledSendChanged?: (job: ScheduledSendJob) => void;
  }): void {
    this.onThreadChanged = hooks.onThreadChanged;
    this.onThreadDeleted = hooks.onThreadDeleted;
    this.onDraftChanged = hooks.onDraftChanged;
    this.onDraftDeleted = hooks.onDraftDeleted;
    this.onScheduledSendChanged = hooks.onScheduledSendChanged;
  }

  /**
   * Permanently deletes an owned thread, but only from TRASH or SPAM.
   * Throws 409 NOT_IN_TRASH otherwise; 404 THREAD_NOT_FOUND when missing or not owned.
   */
  deleteThreadPermanently(ownerId: string, threadId: string): boolean {
    const thread = this.requireOwnedThread(ownerId, threadId);
    if (thread.folder !== 'TRASH' && thread.folder !== 'SPAM') {
      throw new SmartInboxError('NOT_IN_TRASH', 'Only threads in TRASH or SPAM can be permanently deleted', 409);
    }
    return this.deleteThread(ownerId, threadId);
  }

  /** Permanently deletes every owned thread in TRASH or SPAM. Returns the number removed. */
  emptyFolder(ownerId: string, folder: MailFolder): number {
    if (!ownerId?.trim()) throw new SmartInboxError('INVALID_OWNER_ID', 'ownerId is required', 400);
    if (folder !== 'TRASH' && folder !== 'SPAM') {
      throw new SmartInboxError('INVALID_FOLDER', 'Only TRASH and SPAM can be emptied', 400);
    }
    const ids: string[] = [];
    for (const thread of this.threads.values()) {
      if (thread.ownerId === ownerId.trim() && thread.folder === folder) ids.push(thread.threadId);
    }
    for (const id of ids) this.deleteThread(ownerId.trim(), id);
    return ids.length;
  }

  /** Installs (or clears) an observer fired after each non-SENT ingest. Errors are swallowed. */
  setIngestObserver(observer: IngestObserver | null): void {
    this.ingestObserver = observer;
  }

  /** Permanently removes an owned thread and its Message-ID index entries. */
  deleteThread(ownerId: string, threadId: string): boolean {
    const thread = this.requireOwnedThread(ownerId, threadId);
    this.threads.delete(threadId);
    const ownerIndex = this.ownerMessageIdToThreadId.get(thread.ownerId);
    if (ownerIndex) {
      for (const [mid, tid] of ownerIndex) {
        if (tid === threadId) ownerIndex.delete(mid);
      }
    }
    this.emitThreadDeleted(threadId, thread.ownerId);
    return true;
  }

  private emitThreadChanged(thread: MailThreadSummary, messages?: StoredMailMessage[]): void {
    if (!this.onThreadChanged) return;
    try {
      const snapshot = this.cloneThread(thread);
      // Changed copies are cloned from the caller's list, not looked up in the thread, so a copy
      // that was just removed from the visible thread is still persisted with its removed_at.
      const changed = messages?.map((m) => this.cloneMessage(m));
      this.onThreadChanged(snapshot, changed);
    } catch (err) {
      console.error('[smart-inbox] onThreadChanged hook failed', {
        threadId: thread.threadId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private removeDraft(draftId: string): boolean {
    const draft = this.drafts.get(draftId);
    if (!draft) return false;
    this.drafts.delete(draftId);
    if (this.onDraftDeleted) {
      try {
        this.onDraftDeleted(draftId, draft.ownerId);
      } catch (err) {
        console.error('[smart-inbox] onDraftDeleted hook failed', {
          draftId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return true;
  }

  private emitDraftChanged(draft: MailDraft): void {
    if (!this.onDraftChanged) return;
    try {
      this.onDraftChanged(this.cloneDraft(draft));
    } catch (err) {
      console.error('[smart-inbox] onDraftChanged hook failed', {
        draftId: draft.draftId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private emitScheduledSendChanged(job: ScheduledSendJob): void {
    if (!this.onScheduledSendChanged) return;
    try {
      this.onScheduledSendChanged({
        ...job,
        to: [...job.to],
        cc: [...job.cc],
        bcc: [...job.bcc],
        references: job.references ? [...job.references] : undefined,
      });
    } catch (err) {
      console.error('[smart-inbox] onScheduledSendChanged hook failed', {
        jobId: job.jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private emitThreadDeleted(threadId: string, ownerId: string): void {
    if (!this.onThreadDeleted) return;
    try {
      this.onThreadDeleted(threadId, ownerId);
    } catch (err) {
      console.error('[smart-inbox] onThreadDeleted hook failed', {
        threadId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private cloneDraft(draft: MailDraft): MailDraft {
    return {
      ...draft,
      to: [...draft.to],
      cc: [...draft.cc],
      bcc: [...draft.bcc],
      references: draft.references ? [...draft.references] : undefined,
      attachments: cloneAttachments(draft.attachments),
    };
  }

  private cloneThread(thread: MailThreadSummary): MailThreadSummary {
    return {
      ...thread,
      accountIds: [...thread.accountIds],
      participants: [...thread.participants],
      labels: [...(thread.labels ?? [])],
      hasAttachments: thread.messages.some((m) => (m.attachments?.length ?? 0) > 0),
      messages: thread.messages.map((m) => this.cloneMessage(m)),
    };
  }

  private cloneMessage(m: StoredMailMessage): StoredMailMessage {
    return {
      ...m,
      references: [...m.references],
      attachments: cloneAttachments(m.attachments),
      to: m.to.map((addr) => ({ ...addr })),
      cc: m.cc.map((addr) => ({ ...addr })),
      replyTo: m.replyTo.map((addr) => ({ ...addr })),
      classification: { ...m.classification },
      phishing: {
        ...m.phishing,
        signals: m.phishing.signals.map((s) => ({ ...s })),
        suspiciousLinks: [...m.phishing.suspiciousLinks],
      },
    };
  }
}
