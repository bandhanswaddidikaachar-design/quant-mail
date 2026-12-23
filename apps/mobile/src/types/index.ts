/**
 * QuantMail Mobile - Core Domain Types & Protocols
 * Mirrors QuantMail core architecture: RFC 5322 Threading, Mox WebAPI, Smart Inbox, and Resend Developer Portal.
 */

// ============================================================================
// Core Mail Enums & Primitives
// ============================================================================

export type Folder =
  | 'INBOX'
  | 'SENT'
  | 'DRAFTS'
  | 'SNOOZED'
  | 'ARCHIVE'
  | 'TRASH'
  | 'SPAM'
  | 'SCHEDULED';

export type Category =
  | 'PRIMARY'
  | 'SOCIAL'
  | 'PROMOTIONS'
  | 'UPDATES'
  | 'FORUMS';

export type Focus = 'FOCUSED' | 'OTHER';

export type PhishingVerdict = 'LEGITIMATE' | 'SUSPICIOUS' | 'PHISHING' | 'UNKNOWN';

export type AccountProvider = 'QUANT_MOX' | 'GMAIL' | 'OUTLOOK' | 'IMAP' | 'CUSTOM';

export type AccountStatus = 'ACTIVE' | 'ERROR' | 'PAUSED' | 'SYNCING' | 'NEEDS_REAUTH';

// ============================================================================
// Account Model
// ============================================================================

export interface Account {
  accountId: string;
  ownerId: string;
  provider: AccountProvider;
  email: string;
  displayName: string;
  status: AccountStatus;
  serverHost?: string;
  serverPort?: number;
  needsReauth?: boolean;
  syncCursor?: {
    lastSyncedAt?: string | null;
    syncedMessageCount?: number;
    lastError?: string | null;
    hasMore?: boolean;
  };
  createdAt: string;
  updatedAt: string;
}

export interface AccountCreateInput {
  email: string;
  displayName: string;
  provider: 'CUSTOM_IMAP';
  credentials: {
    imapHost: string;
    imapPort: number;
    smtpHost: string;
    smtpPort: number;
    username: string;
    password: string;
  };
}

// ============================================================================
// Thread Model
// ============================================================================

export interface Thread {
  threadId: string;
  ownerId: string;
  accountIds: string[];
  subject: string;
  snippet: string;
  participants: string[];
  primarySender: string;
  folder: Folder;
  previousFolder?: Folder | null;
  category: Category;
  focus: Focus;
  unread: boolean;
  flagged: boolean;
  /** Pinned to the top of the list (PATCH /v1/mail/threads/:id {pinned}). */
  pinned?: boolean;
  snoozedUntil?: string | null;
  highestPhishingRisk: number; // 0 (safe) - 100 (high risk)
  phishingVerdict: PhishingVerdict;
  messageCount: number;
  lastMessageAt: string;
  createdAt: string;
  updatedAt: string;
  messages?: Message[];
}

export interface ThreadQueryFilters {
  ownerId?: string;
  accountId?: string;
  folder?: Folder;
  category?: Category;
  focus?: Focus;
  q?: string;
  unreadOnly?: boolean;
  flaggedOnly?: boolean;
  limit?: number;
  offset?: number;
}

export interface ThreadPatch {
  folder?: Folder;
  previousFolder?: Folder | null;
  category?: Category;
  focus?: Focus;
  unread?: boolean;
  flagged?: boolean;
  pinned?: boolean;
  snoozedUntil?: string | null;
}

// ============================================================================
// Message Model
// ============================================================================

export interface MessageAttachment {
  filename: string;
  contentType: string;
  size: number;
  contentId?: string;
  url?: string;
}

export interface Message {
  id: string;
  threadId: string;
  ownerId: string;
  accountId: string;
  messageId: string;
  inReplyTo?: string | null;
  references: string[];
  from: string;
  fromName?: string | null;
  to: string[];
  cc: string[];
  replyTo: string[];
  subject: string;
  body: string;
  htmlBody?: string | null;
  attachments: MessageAttachment[];
  phishingSignals?: Record<string, unknown>;
  folder?: Folder;
  category?: Category;
  focus?: Focus;
  unread?: boolean;
  sentAt: string;
  createdAt: string;
  updatedAt: string;
}

// ============================================================================
// Draft Model
// ============================================================================

export interface Draft {
  draftId: string;
  ownerId: string;
  accountId: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  htmlBody?: string | null;
  inReplyTo?: string | null;
  references: string[];
  threadId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DraftSaveInput {
  draftId?: string;
  accountId: string;
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  htmlBody?: string | null;
  inReplyTo?: string | null;
  threadId?: string | null;
}

// ============================================================================
// Send Email Input & Response
// ============================================================================

export interface SendEmailInput {
  accountId: string;
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  htmlBody?: string | null;
  inReplyTo?: string | null;
  threadId?: string | null;
  scheduledAt?: string | null;
}

export interface SendEmailResponse {
  id: string;
  messageId: string;
  status: 'SENT' | 'SCHEDULED' | 'QUEUED';
  threadId: string;
}

// ============================================================================
// Resend-Compatible Developer Portal Models
// ============================================================================

export interface ApiKey {
  keyId: string;
  ownerId: string;
  name: string;
  prefix: string;
  key?: string; // returned once on creation
  scopes: string[];
  revoked: boolean;
  lastUsedAt?: string | null;
  createdAt: string;
}

export interface CreateApiKeyInput {
  name: string;
  scopes?: string[];
}

export interface DomainDnsRecord {
  recordType: 'MX' | 'TXT' | 'CNAME';
  name: string;
  value: string;
  priority?: number;
  status: 'NOT_STARTED' | 'PENDING' | 'VERIFIED' | 'FAILED';
}

export interface Domain {
  domainId: string;
  ownerId: string;
  name: string;
  status: 'NOT_STARTED' | 'PENDING' | 'VERIFIED' | 'FAILED';
  dnsRecords: DomainDnsRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface Webhook {
  webhookId: string;
  ownerId: string;
  url: string;
  events: string[];
  secret: string;
  active: boolean;
  failureCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface AnalyticsSummary {
  totalSent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  spamComplaints: number;
  deliveryRate: number;
}

// ============================================================================
// AI Assist Models
// ============================================================================

export type AiAssistAction = 'SUGGEST_REPLY' | 'SUMMARIZE_THREAD' | 'REWRITE_DRAFT';

export interface AiAssistRequest {
  threadId: string;
  action: AiAssistAction;
  prompt?: string;
}

export interface AiAssistResponse {
  result: string;
  suggestions?: string[];
  summary?: string;
}

// ============================================================================
// Calendar, Contacts & Templates Models
// ============================================================================

export type CalendarRsvpStatus = 'PENDING' | 'ACCEPTED' | 'MAYBE' | 'DECLINED';

export interface CalendarEvent {
  eventId: string;
  title: string;
  organizerName: string;
  organizerEmail: string;
  startIso: string;
  endIso: string;
  location?: string;
  meetingUrl?: string;
  isInvite: boolean;
  rsvpStatus: CalendarRsvpStatus;
  attendeesCount: number;
  notes?: string;
}

export interface Contact {
  contactId: string;
  name: string;
  email: string;
  role?: string;
  organization?: string;
  vip: boolean;
  lastContactedAt?: string;
}

export type TemplateCategory = 'QUICK_REPLY' | 'SNIPPET' | 'OUTREACH';

export interface EmailTemplateSnippet {
  templateId: string;
  title: string;
  category: TemplateCategory;
  subject?: string;
  body: string;
  shortcut?: string;
}

// ============================================================================
// Navigation Param List
// ============================================================================

export type RootTabParamList = {
  Mail: { folder?: Folder; category?: Category; openQuanty?: boolean } | undefined;
  Calendar: { date?: string } | undefined;
  Search: { query?: string } | undefined;
  People: undefined;
  Files: undefined;
  /** Opens the Quant apps sheet; the tab press never navigates to it. */
  Apps: undefined;
  Settings: undefined;
};

export type RootStackParamList = {
  MainTabs: { screen: 'Search'; params: { query: string } } | { screen: 'Settings' } | undefined;
  ThreadDetail: { threadId: string; subject: string };
  EventDetail: { eventId: string; occurrenceStart?: string };
  EventEditor:
    | {
        eventId?: string;
        /** ISO start for a new event (tap on an empty slot). */
        start?: string;
        end?: string;
        scope?: 'this' | 'all';
        occurrenceStart?: string;
        /** Initial values for a new event (detected event in an email). Ignored when `eventId` is set. */
        title?: string;
        description?: string;
        allDay?: boolean;
      }
    | undefined;
  ContactDetail: { contactId: string };
  ContactEditor: { contactId?: string; email?: string; name?: string } | undefined;
  FileViewer: { fileId: string; filename?: string; contentType?: string };
  Compose:
    | {
        threadId?: string;
        inReplyTo?: string;
        subject?: string;
        to?: string[];
        cc?: string[];
        body?: string;
        references?: string[];
        fileIds?: string[];
        mode?: 'reply' | 'replyAll' | 'forward';
        /** Resume an existing draft (GET /v1/mail/drafts/:id). */
        draftId?: string;
        /** Preselect the sending account. */
        accountId?: string;
      }
    | undefined;
  AccountConnect: undefined;
};
