import { accountErrorMessage, isProviderReauthCode, syncFailureText } from './account-errors';
import { oauthClientForShell } from './desktop-bridge';

export const MAIL_CATEGORIES = ['PRIMARY', 'UPDATES', 'SOCIAL', 'PROMOTIONS', 'FORUMS'] as const;
export type MailCategory = (typeof MAIL_CATEGORIES)[number];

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

export type InboxFocus = 'FOCUSED' | 'OTHER';
export type PhishingVerdict = 'SAFE' | 'SUSPICIOUS' | 'PHISHING';

export interface PhishingSignal {
  code: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  description: string;
  evidence?: string;
}

export interface PhishingScanReport {
  riskScore: number;
  verdict: PhishingVerdict;
  signals: PhishingSignal[];
  suspiciousLinks: string[];
  scannedAt: string;
}

export interface ParsedEmailAddress {
  name?: string;
  address: string;
}

export interface MailAttachment {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  contentBase64?: string;
}

export interface ClassificationResult {
  category: MailCategory;
  focus: InboxFocus;
  source: 'USER_OVERRIDE' | 'HEURISTIC';
  matchedRule: string;
  confidence: number;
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
  createdAt: string;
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
  pinned?: boolean;
  importance?: 'low' | 'normal' | 'high';
  messageCount: number;
  lastMessageAt: string;
  snoozedUntil?: string | null;
  highestPhishingRiskScore: number;
  phishingVerdict: PhishingVerdict;
  messages: StoredMailMessage[];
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
  createdAt: string;
  updatedAt: string;
}

export type MailProviderType = 'QUANT_MOX' | 'GMAIL_OAUTH' | 'OUTLOOK_GRAPH' | 'CUSTOM_IMAP';

export interface MailAccount {
  accountId: string;
  ownerId: string;
  provider: MailProviderType;
  providerName: string;
  badgeColor: string;
  email: string;
  displayName: string;
  status: 'CONNECTED' | 'SYNC_ERROR' | 'DISCONNECTED' | 'NEEDS_REAUTH';
  needsReauth?: boolean;
  syncCursor?: { lastSyncedAt?: string; syncedMessageCount: number; lastError?: string | null; hasMore?: boolean };
  hasCredentials: boolean;
  createdAt: string;
  updatedAt: string;
}

export type ApiKeyPermission = 'full_access' | 'sending_access' | 'read_draft';
export type ApiKeyScope = 'full_access' | 'sending_access' | 'sandbox';

export interface ApiKeyRecord {
  keyId: string;
  ownerId: string;
  name: string;
  keyPrefix: string;
  permission: ApiKeyPermission;
  domainId?: string;
  isTest: boolean;
  createdAt: string;
  revokedAt?: string | null;
  lastUsedAt?: string | null;
}

export interface CreateApiKeyResult {
  id: string;
  name: string;
  token: string;
  keyPrefix: string;
  permission: ApiKeyPermission;
  isTest: boolean;
  createdAt: string;
}

export type DomainStatus = 'pending' | 'verified' | 'failed' | 'partial';

export interface DomainRecord {
  domainId: string;
  ownerId: string;
  domain: string;
  status: DomainStatus;
  dkimSelector: string;
  dkimPublicKey: string;
  records: {
    mx: Array<{ type: 'MX'; name: string; value: string; priority: number }>;
    spf: { type: 'TXT'; name: string; value: string };
    dkim: { type: 'TXT'; name: string; value: string };
    dmarc: { type: 'TXT'; name: string; value: string };
    mtaSts: { type: 'TXT'; name: string; value: string };
  };
  createdAt: string;
  updatedAt: string;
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
  tlsRpt?: { present: boolean; valid: boolean; record?: string };
  evaluatedAt: string;
}

export interface EmailTemplate {
  id: string;
  name: string;
  subject: string;
  html: string;
  text?: string;
  revision?: number;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookRecord {
  webhookId: string;
  ownerId: string;
  url: string;
  secret: string;
  events: string[];
  status: 'active' | 'disabled';
  createdAt: string;
  updatedAt: string;
}

export type SuppressionReason = 'HARD_BOUNCE' | 'COMPLAINT' | 'UNSUBSCRIBE' | 'MANUAL';

export interface SuppressionRecord {
  id: string;
  ownerId: string;
  email: string;
  reason: SuppressionReason;
  source?: string;
  createdAt: string;
}

export interface EmailAnalytics {
  sent: number;
  delivered: number;
  bounced: number;
  complained: number;
  opened: number;
  clicked: number;
  unsubscribed: number;
}

export interface SendResult {
  status?: 'SENT' | 'SCHEDULED' | 'SANDBOX_DELIVERED' | 'FAILED';
  messageId?: string;
  threadId?: string;
  scheduledAt?: string;
}

export interface ThreadQuery {
  folder?: MailFolder;
  category?: MailCategory;
  focus?: InboxFocus;
  q?: string;
  flaggedOnly?: boolean;
  accountId?: string;
}

export interface SendPayload {
  accountId?: string;
  from?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  htmlBody?: string;
  inReplyTo?: string;
  references?: string[];
  draftId?: string;
  threadId?: string;
  scheduledAt?: string;
  attachments?: Array<{ filename: string; contentType: string; sizeBytes: number; contentBase64: string }>;
}

export type AiAssistAction = 'reply_suggestions' | 'summary' | 'rewrite';
export type RewriteStyle = 'formal' | 'concise' | 'friendly' | 'elaborate';

export interface ReplySuggestionsResult {
  suggestions: string[];
}

export interface ThreadSummaryResult {
  summary: string;
  keyPoints: string[];
  actionItems: string[];
}

export interface RewriteResult {
  style: RewriteStyle;
  rewritten: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Set on 429 responses from `error.retryAfterSeconds` or the Retry-After header. */
  readonly retryAfterSeconds?: number;

  constructor(message: string, status: number, code = 'REQUEST_FAILED', retryAfterSeconds?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const OWNER_STORAGE_KEY = 'quantmail.ownerId';
const ACCOUNT_STORAGE_KEY = 'quantmail.accountId';
const SESSION_STORAGE_KEY = 'quantmail.sessionToken';
const USER_STORAGE_KEY = 'quantmail.user';
/** No implicit owner: the server derives it from the session token until a user signs in. */
const DEFAULT_OWNER = '';

let ownerId = DEFAULT_OWNER;
let activeAccountId: string | undefined;
let sessionToken: string | null = null;
let currentUser: AuthUser | null = null;

export interface SignupStartResult {
  success: boolean;
  message: string;
  email: string;
}

export interface SignupVerifyResult {
  success: boolean;
  verificationToken: string;
  email: string;
}

export interface HandleCheckResult {
  handle: string;
  available: boolean;
  suggestion?: string;
}

export interface AuthUser {
  id: string;
  email: string;
  handle: string;
  name: string;
  displayName?: string;
  avatarUrl?: string;
  createdAt?: string;
}

export interface AuthSession {
  token: string;
  user: AuthUser;
  account?: MailAccount;
}

export interface SignupCompletePayload {
  email: string;
  verificationToken: string;
  handle: string;
  name: string;
  password?: string;
  preferences?: {
    density?: 'comfortable' | 'compact';
    theme?: 'dark' | 'light';
    aiSuperpowers?: boolean;
  };
}

export function apiBase(): string {
  return process.env.NEXT_PUBLIC_QUANTMAIL_API_URL ?? '';
}

export function getOwnerId(): string {
  return ownerId;
}

export function getActiveAccountId(): string | undefined {
  return activeAccountId;
}

export function getSessionToken(): string | null {
  if (!sessionToken && typeof window !== 'undefined') {
    sessionToken = window.localStorage.getItem(SESSION_STORAGE_KEY);
  }
  return sessionToken;
}

export function setSessionToken(token: string | null): void {
  sessionToken = token;
  if (typeof window === 'undefined') return;
  if (token) {
    window.localStorage.setItem(SESSION_STORAGE_KEY, token);
  } else {
    window.localStorage.removeItem(SESSION_STORAGE_KEY);
  }
}

export function getStoredUser(): AuthUser | null {
  if (!currentUser && typeof window !== 'undefined') {
    const data = window.localStorage.getItem(USER_STORAGE_KEY);
    if (data) {
      try {
        currentUser = JSON.parse(data);
      } catch {
        currentUser = null;
      }
    }
  }
  return currentUser;
}

export function setStoredUser(user: AuthUser | null): void {
  currentUser = user;
  if (typeof window === 'undefined') return;
  if (user) {
    window.localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(user));
  } else {
    window.localStorage.removeItem(USER_STORAGE_KEY);
  }
}

export function clearSession(): void {
  setSessionToken(null);
  setStoredUser(null);
  setActiveAccountId(undefined);
  setOwnerId(DEFAULT_OWNER);
}

export function hydrateIdentity(): {
  ownerId: string;
  accountId?: string;
  sessionToken?: string;
  user?: AuthUser;
} {
  if (typeof window !== 'undefined') {
    const storedOwner = window.localStorage.getItem(OWNER_STORAGE_KEY);
    if (storedOwner && storedOwner.trim()) ownerId = storedOwner.trim();
    const storedAccount = window.localStorage.getItem(ACCOUNT_STORAGE_KEY);
    if (storedAccount && storedAccount.trim()) activeAccountId = storedAccount.trim();
    const storedToken = window.localStorage.getItem(SESSION_STORAGE_KEY);
    if (storedToken && storedToken.trim()) sessionToken = storedToken.trim();
    const storedUserData = window.localStorage.getItem(USER_STORAGE_KEY);
    if (storedUserData) {
      try {
        currentUser = JSON.parse(storedUserData);
      } catch {
        currentUser = null;
      }
    }
    // The owner always follows the signed-in user. A leftover owner from an
    // older build (for example the removed 'founder-1' default) is dropped.
    if (!sessionToken) {
      ownerId = DEFAULT_OWNER;
      window.localStorage.removeItem(OWNER_STORAGE_KEY);
    } else if (currentUser && (currentUser.id || currentUser.handle)) {
      ownerId = currentUser.id || currentUser.handle;
      window.localStorage.setItem(OWNER_STORAGE_KEY, ownerId);
    }
  }
  return {
    ownerId,
    accountId: activeAccountId,
    sessionToken: sessionToken || undefined,
    user: currentUser || undefined,
  };
}

export function setOwnerId(next: string): void {
  ownerId = next.trim() || DEFAULT_OWNER;
  if (typeof window !== 'undefined') {
    if (ownerId) window.localStorage.setItem(OWNER_STORAGE_KEY, ownerId);
    else window.localStorage.removeItem(OWNER_STORAGE_KEY);
  }
}

export function setActiveAccountId(next: string | undefined): void {
  activeAccountId = next;
  if (typeof window === 'undefined') return;
  if (next) window.localStorage.setItem(ACCOUNT_STORAGE_KEY, next);
  else window.localStorage.removeItem(ACCOUNT_STORAGE_KEY);
}

function withOwner(path: string, owner = ownerId): string {
  if (!owner) return path;
  const joiner = path.includes('?') ? '&' : '?';
  return `${path}${joiner}ownerId=${encodeURIComponent(owner)}`;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  ownerOverride?: string;
}

/** Window event fired when the server rejects the stored session token with 401. */
export const UNAUTHORIZED_EVENT = 'quantmail:unauthorized';

/**
 * Shared authenticated JSON request helper. Feature modules
 * (`lib/api-<area>.ts`) build on this instead of editing this file.
 */
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, ownerOverride } = options;
  const url = `${apiBase()}${ownerOverride ? withOwner(path, ownerOverride) : path}`;

  const headers: Record<string, string> = { accept: 'application/json' };
  const currentToken = getSessionToken();
  if (currentToken) {
    headers['authorization'] = `Bearer ${currentToken}`;
  }
  if (body !== undefined) headers['content-type'] = 'application/json';

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      cache: 'no-store',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (cause) {
    throw new ApiError(
      cause instanceof Error ? cause.message : 'Network unreachable',
      0,
      'NETWORK_ERROR',
    );
  }

  const text = await response.text();
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }

  if (!response.ok) {
    const envelope = parsed as { error?: { code?: string; message?: string; retryAfterSeconds?: number } } | undefined;
    // A stored token the server no longer accepts (expired, revoked, forged) must not
    // leave the UI on a stale mailbox. Drop it and let the app reopen sign-in.
    // A provider re-authorization (ACCOUNT_NEEDS_REAUTH / OAUTH_REFRESH_*) is about one mailbox,
    // never the QuantMail session. Keep the session so the user can reconnect in Settings → Accounts.
    const errorCode = envelope?.error?.code;
    const providerReauth = isProviderReauthCode(errorCode);
    if (
      response.status === 401 &&
      !providerReauth &&
      currentToken &&
      currentToken === getSessionToken() &&
      typeof window !== 'undefined'
    ) {
      clearSession();
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
    }
    let retryAfter = envelope?.error?.retryAfterSeconds;
    if (typeof retryAfter !== 'number') {
      const header = Number(response.headers.get('retry-after'));
      retryAfter = Number.isFinite(header) && header > 0 ? header : undefined;
    }
    if (providerReauth) {
      throw new ApiError('Reconnect this mailbox.', response.status, 'ACCOUNT_NEEDS_REAUTH', retryAfter);
    }
    throw new ApiError(
      envelope?.error?.message ?? `Request failed with status ${response.status}`,
      response.status,
      errorCode ?? 'REQUEST_FAILED',
      retryAfter,
    );
  }

  return parsed as T;
}

export async function getHealth(): Promise<{ status: string; stats?: Record<string, number> }> {
  return request('/health');
}

export async function listThreads(query: ThreadQuery = {}): Promise<MailThreadSummary[]> {
  const params = new URLSearchParams({
    ownerId: ownerId,
    folder: query.folder ?? 'INBOX',
  });
  if (query.category) params.set('category', query.category);
  if (query.focus) params.set('focus', query.focus);
  if (query.q && query.q.trim()) params.set('q', query.q.trim());
  if (query.flaggedOnly) params.set('flaggedOnly', 'true');
  if (query.accountId) params.set('accountId', query.accountId);

  const data = await request<{ threads: MailThreadSummary[] }>(`/v1/mail/threads?${params.toString()}`);
  return data.threads;
}

export async function getThread(threadId: string): Promise<MailThreadSummary | null> {
  const data = await request<{ thread: MailThreadSummary }>(
    withOwner(`/v1/mail/threads/${encodeURIComponent(threadId)}`),
  );
  return data.thread;
}

export interface ThreadPatch {
  unread?: boolean;
  flagged?: boolean;
  pinned?: boolean;
  folder?: MailFolder;
}

export async function patchThread(threadId: string, patch: ThreadPatch): Promise<void> {
  await request(`/v1/mail/threads/${encodeURIComponent(threadId)}`, {
    method: 'PATCH',
    body: { ownerId, ...patch },
  });
}

export async function snoozeThread(threadId: string, snoozeUntil: string): Promise<void> {
  await request(`/v1/mail/threads/${encodeURIComponent(threadId)}/snooze`, {
    method: 'POST',
    body: { ownerId, snoozeUntil },
  });
}

export async function reassignCategory(
  threadId: string,
  category: MailCategory,
  learnSenderOverride = true,
): Promise<void> {
  await request(`/v1/mail/threads/${encodeURIComponent(threadId)}/category`, {
    method: 'PATCH',
    body: { ownerId, category, learnSenderOverride },
  });
}

export async function listAccounts(): Promise<MailAccount[]> {
  const data = await request<{ accounts: MailAccount[] }>(withOwner('/v1/accounts'));
  return data.accounts;
}

export interface AccountCredentials {
  accessToken?: string;
  refreshToken?: string;
  clientId?: string;
  clientSecret?: string;
  moxApiKey?: string;
  imapHost?: string;
  imapPort?: number;
  smtpHost?: string;
  smtpPort?: number;
  username?: string;
  password?: string;
}

export interface ExternalProviderInfo {
  id: 'google' | 'microsoft' | 'icloud' | 'yahoo' | 'imap';
  label: string;
  provider: MailProviderType;
  oauthEnabled: boolean;
  imapHost?: string;
  imapPort: number;
  smtpHost?: string;
  smtpPort: number;
  appPasswordUrl?: string;
}

export async function getAccountProviders(): Promise<ExternalProviderInfo[]> {
  const data = await request<{ providers: ExternalProviderInfo[] }>('/v1/accounts/providers');
  return data.providers;
}

export async function startAccountOAuth(
  provider: 'google' | 'microsoft',
): Promise<{ ok: true; provider: string; authUrl: string }> {
  const result = await request<{ ok: true; provider: string; authUrl: string }>(`/v1/accounts/oauth/${provider}/start`, {
    method: 'POST',
    body: { client: oauthClientForShell() },
  });
  const expectedOrigin = provider === 'google' ? 'https://accounts.google.com' : 'https://login.microsoftonline.com';
  if (!result?.ok || result.provider !== provider || !result.authUrl || new URL(result.authUrl).origin !== expectedOrigin) {
    throw new ApiError('Invalid provider sign-in response.', 502, 'INVALID_OAUTH_RESPONSE');
  }
  return result;
}

export async function testAccountConnection(payload: {
  provider?: MailProviderType;
  credentials: AccountCredentials;
}): Promise<{ ok: boolean; message?: string; imap?: { ok: boolean; error?: string }; smtp?: { ok: boolean; error?: string } }> {
  return request('/v1/accounts/test', {
    method: 'POST',
    body: payload,
  });
}

export interface MailboxSyncResult {
  accountId: string;
  syncedCount: number;
  ingested?: number;
  duplicates?: number;
  hasMore: boolean;
  syncedAt?: string;
}

async function runAccountSync(accountId: string, action: 'sync' | 'resume'): Promise<MailboxSyncResult> {
  const data = await request<
    Partial<MailboxSyncResult> & {
      ok?: boolean;
      status?: string;
      errors?: string[];
      syncError?: string;
      error?: { code?: string; message?: string };
      syncResult?: { syncedCount?: number; hasMore?: boolean; finishedAt?: string };
      account?: { accountId?: string; status?: string };
    }
  >(withOwner(`/v1/accounts/${encodeURIComponent(accountId)}/${action}`), {
    method: 'POST',
    body: { maxMessages: 50 },
  });
  const status = data?.status ?? data?.account?.status;
  const bodyCode = data?.error?.code ?? data?.syncError ?? data?.errors?.[0];
  if (status === 'NEEDS_REAUTH' || data?.errors?.includes('ACCOUNT_NEEDS_REAUTH') || isProviderReauthCode(bodyCode)) {
    throw new ApiError('Reconnect this mailbox.', 409, 'ACCOUNT_NEEDS_REAUTH');
  }
  if (data?.ok === false) {
    // HTTP 200 with ok:false is a failure. Surface the server's reason instead of pretending it synced.
    throw new ApiError(syncFailureText(bodyCode), 200, 'SYNC_FAILED');
  }
  const count = data?.syncedCount ?? data?.syncResult?.syncedCount ?? data?.ingested;
  const responseId = data?.accountId ?? data?.account?.accountId;
  if (
    data?.ok !== true ||
    data.syncError ||
    data.errors?.length ||
    (status && status !== 'CONNECTED') ||
    (responseId && responseId !== accountId) ||
    typeof count !== 'number' ||
    !Number.isSafeInteger(count) ||
    count < 0
  ) {
    throw new ApiError('Mailbox sync did not complete.', 502, 'SYNC_FAILED');
  }
  return {
    accountId,
    syncedCount: count,
    ingested: data.ingested,
    duplicates: data.duplicates,
    hasMore: data.hasMore === true || data.syncResult?.hasMore === true,
    syncedAt: data.syncedAt ?? data.syncResult?.finishedAt,
  };
}

export const syncAccount = (accountId: string): Promise<MailboxSyncResult> => runAccountSync(accountId, 'sync');
export const resumeAccount = (accountId: string): Promise<MailboxSyncResult> => runAccountSync(accountId, 'resume');

export async function disconnectAccount(accountId: string): Promise<void> {
  await request(withOwner(`/v1/accounts/${encodeURIComponent(accountId)}`), { method: 'DELETE' });
}

export interface ConnectAccountInput {
  provider: MailProviderType;
  email: string;
  displayName?: string;
  /** Credentials are nested under `credentials` (flat credentials are rejected by the server). */
  credentials: AccountCredentials;
  /** Pass the existing accountId to replace IMAP credentials in place (same mailbox identity). */
  accountId?: string;
}

export async function connectAccount(input: ConnectAccountInput): Promise<MailAccount> {
  const { accountId: targetId, ...rest } = input;
  const body: Record<string, unknown> = {
    ownerId,
    ...rest,
    provider: input.provider,
    credentials: { ...input.credentials },
  };
  if (targetId) body.accountId = targetId;
  const data = await request<{ ok?: boolean; account?: MailAccount; error?: { code?: string; message?: string } }>(
    '/v1/accounts',
    { method: 'POST', body },
  );
  if (data?.ok === false || !data?.account) {
    const code = data?.error?.code ?? 'ACCOUNT_SAVE_FAILED';
    throw new ApiError(accountErrorMessage({ code, message: data?.error?.message }), 200, code);
  }
  return data.account;
}

/**
 * Replaces the credentials of an existing CUSTOM_IMAP account in place.
 * POST /v1/accounts with the same email and accountId keeps the accountId, threads and aliases,
 * clears NEEDS_REAUTH, and forces a full resync when server or username changed.
 */
export async function replaceImapCredentials(input: {
  accountId: string;
  email: string;
  displayName?: string;
  credentials: AccountCredentials;
}): Promise<MailAccount> {
  return connectAccount({ provider: 'CUSTOM_IMAP', ...input });
}

export async function listDrafts(): Promise<MailDraft[]> {
  const data = await request<{ drafts: MailDraft[] }>(withOwner('/v1/mail/drafts'));
  return data.drafts;
}

export async function createDraft(payload: SendPayload): Promise<MailDraft> {
  const data = await request<{ draft: MailDraft }>('/v1/mail/drafts', {
    method: 'POST',
    body: { ownerId, ...payload },
  });
  return data.draft;
}

export async function updateDraft(draftId: string, payload: SendPayload): Promise<MailDraft> {
  const data = await request<{ draft: MailDraft }>(
    withOwner(`/v1/mail/drafts/${encodeURIComponent(draftId)}`),
    { method: 'PATCH', body: { ownerId, ...payload } },
  );
  return data.draft;
}

export async function deleteDraft(draftId: string): Promise<void> {
  await request(withOwner(`/v1/mail/drafts/${encodeURIComponent(draftId)}`), { method: 'DELETE' });
}

export async function sendMail(payload: SendPayload): Promise<SendResult> {
  return request<SendResult>('/v1/mail/send', {
    method: 'POST',
    body: { ownerId, ...payload },
  });
}

export async function aiReplySuggestions(input: {
  threadId?: string;
  subject?: string;
  body?: string;
}): Promise<string[]> {
  const data = await request<ReplySuggestionsResult>('/v1/mail/ai/assist', {
    method: 'POST',
    body: { ownerId, action: 'reply_suggestions', ...input },
  });
  return data.suggestions;
}

export async function aiSummarize(input: { threadId?: string; subject?: string; body?: string }): Promise<ThreadSummaryResult> {
  return request<ThreadSummaryResult>('/v1/mail/ai/assist', {
    method: 'POST',
    body: { ownerId, action: 'summary', ...input },
  });
}

export async function aiRewrite(text: string, style: RewriteStyle): Promise<string> {
  const data = await request<RewriteResult>('/v1/mail/ai/assist', {
    method: 'POST',
    body: { ownerId, action: 'rewrite', prompt: text, style },
  });
  return data.rewritten;
}

export async function listApiKeys(): Promise<ApiKeyRecord[]> {
  const data = await request<{ data: ApiKeyRecord[] }>(withOwner('/v1/api-keys'));
  return data.data;
}

export async function createApiKey(input: {
  name: string;
  scope: ApiKeyScope;
}): Promise<CreateApiKeyResult> {
  const isTest = input.scope === 'sandbox';
  const permission: ApiKeyPermission = input.scope === 'sandbox' ? 'sending_access' : input.scope;
  return request<CreateApiKeyResult>('/v1/api-keys', {
    method: 'POST',
    body: { ownerId, permission, name: input.name, isTest },
  });
}

export async function revokeApiKey(keyId: string): Promise<void> {
  await request(withOwner(`/v1/api-keys/${encodeURIComponent(keyId)}`), { method: 'DELETE' });
}

export interface AddDomainResult {
  id: string;
  name: string;
  status: DomainStatus;
  records: DomainRecord['records'];
  createdAt: string;
}

export async function listDomains(): Promise<DomainRecord[]> {
  const data = await request<{ data: DomainRecord[] }>(withOwner('/v1/domains'));
  return data.data;
}

export async function addDomain(name: string): Promise<AddDomainResult> {
  return request<AddDomainResult>('/v1/domains', {
    method: 'POST',
    body: { ownerId, name },
  });
}

export async function verifyDomain(domainId: string): Promise<DomainRecord> {
  return request<DomainRecord>(withOwner(`/v1/domains/${encodeURIComponent(domainId)}/verify`), {
    method: 'POST',
  });
}

export async function deleteDomain(domainId: string): Promise<void> {
  await request(withOwner(`/v1/domains/${encodeURIComponent(domainId)}`), { method: 'DELETE' });
}

export async function checkDns(
  domain: string,
  records: Record<string, unknown>,
): Promise<DomainDnsReadinessReport> {
  return request<DomainDnsReadinessReport>('/v1/domains/dns-check', {
    method: 'POST',
    body: { domain, records },
  });
}

export async function listTemplates(): Promise<EmailTemplate[]> {
  const data = await request<{ data: EmailTemplate[] }>('/v1/templates');
  return data.data;
}

export async function listWebhooks(): Promise<WebhookRecord[]> {
  const data = await request<{ data: WebhookRecord[] }>(withOwner('/v1/webhooks'));
  return data.data;
}

export async function createWebhook(url: string, events: string[]): Promise<WebhookRecord> {
  return request<WebhookRecord>('/v1/webhooks', {
    method: 'POST',
    body: { ownerId, url, events },
  });
}

export async function deleteWebhook(webhookId: string): Promise<void> {
  await request(withOwner(`/v1/webhooks/${encodeURIComponent(webhookId)}`), { method: 'DELETE' });
}

export async function listSuppressions(): Promise<SuppressionRecord[]> {
  const data = await request<{ suppressions: SuppressionRecord[] }>(withOwner('/v1/suppressions'));
  return data.suppressions;
}

export async function addSuppression(email: string, reason: SuppressionReason = 'MANUAL'): Promise<SuppressionRecord> {
  const data = await request<{ suppression: SuppressionRecord }>('/v1/suppressions', {
    method: 'POST',
    body: { ownerId, email, reason },
  });
  return data.suppression;
}

export async function deleteSuppression(email: string): Promise<void> {
  await request(withOwner(`/v1/suppressions/${encodeURIComponent(email)}`), { method: 'DELETE' });
}

export async function getAnalytics(): Promise<EmailAnalytics> {
  const data = await request<{ data: EmailAnalytics }>(withOwner('/v1/analytics'));
  return data.data;
}

export async function startSignup(email: string): Promise<SignupStartResult> {
  const cleanEmail = email.trim().toLowerCase();
  return request<SignupStartResult>('/v1/auth/signup/start', {
    method: 'POST',
    body: { email: cleanEmail },
  });
}

export async function verifySignup(email: string, code: string): Promise<SignupVerifyResult> {
  const cleanEmail = email.trim().toLowerCase();
  const cleanCode = code.trim();
  return request<SignupVerifyResult>('/v1/auth/signup/verify', {
    method: 'POST',
    body: { email: cleanEmail, code: cleanCode },
  });
}

export async function checkHandle(handle: string): Promise<HandleCheckResult> {
  const cleanHandle = handle.trim().toLowerCase().replace(/^@+/, '');
  if (!cleanHandle) {
    return { handle: '', available: false };
  }
  return request<HandleCheckResult>(
    `/v1/auth/check-handle?handle=${encodeURIComponent(cleanHandle)}`,
  );
}

function normalizeAuthUser(user: AuthUser): AuthUser {
  const displayName = user.displayName?.trim() || user.name?.trim() || user.handle || user.email.split('@')[0] || '';
  const name = user.name?.trim() || user.displayName?.trim() || user.handle || user.email.split('@')[0] || '';
  return { ...user, displayName: displayName || undefined, name };
}

function storeSession(session: AuthSession): AuthSession {
  const normalized = session.user ? { ...session, user: normalizeAuthUser(session.user) } : session;
  if (normalized.token) {
    setSessionToken(normalized.token);
  }
  if (normalized.user) {
    setStoredUser(normalized.user);
    setOwnerId(normalized.user.id || normalized.user.handle);
  }
  if (normalized.account) {
    setActiveAccountId(normalized.account.accountId);
  }
  return normalized;
}

export async function completeSignup(payload: SignupCompletePayload): Promise<AuthSession> {
  const cleanHandle = payload.handle.trim().toLowerCase().replace(/^@+/, '');
  const session = await request<AuthSession>('/v1/auth/signup/complete', {
    method: 'POST',
    body: { ...payload, handle: cleanHandle },
  });
  return storeSession(session);
}

export async function login(identifier: string, password: string): Promise<AuthSession> {
  const cleanIdentifier = identifier.trim().toLowerCase();
  const session = await request<AuthSession>('/v1/auth/login', {
    method: 'POST',
    body: { identifier: cleanIdentifier, password },
  });
  return storeSession(session);
}

/**
 * Resolves the signed-in user from the server. A 401 means the stored token is
 * missing, expired or revoked: the local session is cleared and `user` is null.
 * Other failures (network, 5xx) are rethrown so callers can show an inline error.
 */
export async function getMe(): Promise<{ user: AuthUser | null; token?: string }> {
  const token = getSessionToken();
  if (!token) {
    return { user: null };
  }
  try {
    const res = await request<{ user: AuthUser }>('/v1/auth/me');
    const user = res.user ? normalizeAuthUser(res.user) : null;
    if (user) {
      setStoredUser(user);
    }
    return { user, token };
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 401) {
      clearSession();
      return { user: null };
    }
    throw cause;
  }
}
