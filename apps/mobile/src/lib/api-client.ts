/**
 * QuantMail Mobile - Typed HTTP API Client
 * Seamlessly connects to local development, Android emulator, iOS simulator, or production endpoints.
 */

import { Platform } from 'react-native';
import { createRequestAbort } from './request-abort';
import {
  Account,
  AccountCreateInput,
  Thread,
  ThreadQueryFilters,
  ThreadPatch,
  Message,
  Draft,
  DraftSaveInput,
  SendEmailInput,
  SendEmailResponse,
  ApiKey,
  CreateApiKeyInput,
  Domain,
  Webhook,
  AnalyticsSummary,
  AiAssistRequest,
  AiAssistResponse,
  Category,
  DomainDnsRecord,
} from '../types';
import { storage } from './storage';
import { mapAccount, mapSyncResult, type AccountSyncResult } from './account-mapping';

/** Production API origin used when no custom server URL is saved. */
export const DEFAULT_API_BASE_URL = 'https://api.quantmail.in';

/** Error thrown for non-2xx responses. `status` is the HTTP status; `code` is the server error code. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Set on 429 responses (error.retryAfterSeconds or the Retry-After header). */
  readonly retryAfterSeconds?: number;
  constructor(message: string, status: number, code: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function isApiError(err: unknown): err is ApiError {
  return err instanceof ApiError;
}

/** A public auth endpoint never turns a 401 into a global sign-out (a wrong code must stay local). */
const PUBLIC_AUTH_ENDPOINTS = new Set([
  '/v1/auth/login',
  '/v1/auth/quantid/session',
  '/v1/auth/password/forgot',
  '/v1/auth/password/reset',
  '/v1/auth/signup/start',
  '/v1/auth/signup/verify',
  '/v1/auth/signup/complete',
  '/v1/auth/check-handle',
  '/v1/auth/passkeys/login/options',
  '/v1/auth/passkeys/login/verify',
]);

/** Sent on every request so the server can label sessions per app/platform. */
const CLIENT_LABEL =
  Platform.OS === 'ios' ? 'QuantMail for iOS' : Platform.OS === 'android' ? 'QuantMail for Android' : 'QuantMail web';

export interface ApiClientConfig {
  baseUrl?: string;
  ownerId?: string;
  apiKey?: string;
  authToken?: string;
  timeoutMs?: number;
}

export interface ComposeAttachmentPayload {
  filename: string;
  contentType: string;
  sizeBytes: number;
  contentBase64: string;
}

export interface ComposeDraftFields {
  accountId: string;
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  htmlBody?: string;
  inReplyTo?: string;
  references?: string[];
  threadId?: string;
}

export interface ComposeSendPayload {
  accountId: string;
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  htmlBody?: string;
  inReplyTo?: string;
  references?: string[];
  draftId?: string;
  scheduledAt?: string;
}

export interface ComposeSendResult {
  status: 'SENT' | 'SCHEDULED';
  job?: { jobId: string; scheduledAt: string };
  message?: { messageId?: string };
  thread?: { threadId?: string };
}

export interface UserProfile {
  id: string;
  handle: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  createdAt?: string;
}

export interface AuthSessionResponse {
  success: boolean;
  token: string;
  user: UserProfile;
  account?: Account;
  message?: string;
}

export class ApiClient {
  private customBaseUrl: string | null = null;
  // Empty until a real session is restored; the server then scopes requests to the token's owner.
  private ownerId: string = '';
  private apiKey: string | null = null;
  private authToken: string | null = null;
  private timeoutMs: number = 15000;

  constructor(config?: ApiClientConfig) {
    if (config?.baseUrl) this.customBaseUrl = config.baseUrl;
    if (config?.ownerId) this.ownerId = config.ownerId;
    if (config?.apiKey) this.apiKey = config.apiKey;
    if (config?.authToken) this.authToken = config.authToken;
    if (config?.timeoutMs) this.timeoutMs = config.timeoutMs;
  }

  /**
   * Resolves the active base URL taking into account runtime platform and saved overrides.
   */
  async getBaseUrl(): Promise<string> {
    if (this.customBaseUrl) {
      return this.customBaseUrl;
    }

    const saved = await storage.getCustomServerUrl();
    if (saved && saved.trim() !== '') {
      return saved.trim();
    }

    // Production API by default. For a local backend, save a custom server URL in
    // Settings (Android emulator: http://10.0.2.2:4200, iOS simulator: http://localhost:4200).
    return DEFAULT_API_BASE_URL;
  }

  setBaseUrl(url: string | null): void {
    this.customBaseUrl = url;
  }

  setOwnerId(ownerId: string): void {
    this.ownerId = ownerId;
  }

  getOwnerId(): string {
    return this.ownerId;
  }

  setApiKey(key: string | null): void {
    this.apiKey = key;
  }

  setAuthToken(token: string | null): void {
    this.authToken = token;
  }

  async getAuthToken(): Promise<string | null> {
    if (this.authToken) return this.authToken;
    const stored = await storage.getAuthToken();
    if (stored) {
      this.authToken = stored;
    }
    return stored;
  }

  /**
   * Public authenticated JSON request. Feature modules
   * (`lib/api-<area>.ts`) build on this instead of editing this class.
   */
  call<T>(
    endpoint: string,
    options: {
      method?: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT';
      body?: unknown;
      params?: Record<string, string | number | boolean | undefined>;
      headers?: Record<string, string>;
      /** Aborts the request when the caller no longer needs the answer (e.g. Stop, New chat). */
      signal?: AbortSignal;
    } = {}
  ): Promise<T> {
    return this.request<T>(endpoint, options);
  }

  private async request<T>(
    endpoint: string,
    options: {
      method?: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT';
      body?: unknown;
      params?: Record<string, string | number | boolean | undefined>;
      headers?: Record<string, string>;
      /** Aborts the request when the caller no longer needs the answer (e.g. Stop, New chat). */
      signal?: AbortSignal;
    } = {}
  ): Promise<T> {
    const baseUrl = await this.getBaseUrl();
    const url = new URL(endpoint, baseUrl);

    // Append ownerId as default query param if not set
    const params = {
      ...(this.ownerId ? { ownerId: this.ownerId } : {}),
      ...(options.params || {}),
    };

    for (const [key, val] of Object.entries(params)) {
      if (val !== undefined && val !== null) {
        url.searchParams.set(key, String(val));
      }
    }

    const sessionToken = this.authToken || (await storage.getAuthToken());
    const effectiveToken = sessionToken || this.apiKey;

    const headers: Record<string, string> = {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'x-quantmail-client': CLIENT_LABEL,
      ...(this.ownerId ? { 'x-quant-owner-id': this.ownerId } : {}),
      ...(effectiveToken ? { 'Authorization': `Bearer ${effectiveToken}` } : {}),
      ...(options.headers || {}),
    };

    const abort = createRequestAbort(this.timeoutMs, options.signal);

    try {
      const response = await fetch(url.toString(), {
        method: options.method ?? 'GET',
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: abort.signal,
      });

      if (!response.ok) {
        let errBody: {
          error?: string | { code?: string; message?: string; retryAfterSeconds?: number };
          message?: string;
          code?: string;
          retryAfterSeconds?: number;
        } = {};
        try {
          errBody = await response.json();
        } catch {
          // ignore json parse error
        }
        const nested = typeof errBody.error === 'object' && errBody.error !== null ? errBody.error : undefined;
        const message =
          nested?.message ||
          errBody.message ||
          (typeof errBody.error === 'string' ? errBody.error : undefined) ||
          `HTTP ${response.status} ${response.statusText}`;
        const code = nested?.code || errBody.code || `HTTP_${response.status}`;
        const headerRetry = Number(response.headers.get('retry-after'));
        const retryAfterSeconds =
          typeof nested?.retryAfterSeconds === 'number'
            ? nested.retryAfterSeconds
            : typeof errBody.retryAfterSeconds === 'number'
              ? errBody.retryAfterSeconds
              : Number.isFinite(headerRetry) && headerRetry > 0
                ? headerRetry
                : undefined;
        // A rejected session token ends the session everywhere: clearing storage notifies
        // the root navigator, which returns to sign-in. Public auth endpoints (login, forgot/
        // reset password, ...) never carry a usable token, so their failures stay local.
        if (response.status === 401 && sessionToken && !PUBLIC_AUTH_ENDPOINTS.has(endpoint)) {
          await this.clearSession();
        }
        throw new ApiError(message, response.status, code, retryAfterSeconds);
      }

      if (response.status === 204) {
        return undefined as T;
      }

      return (await response.json()) as T;
    } finally {
      abort.dispose();
    }
  }

  // ==========================================================================
  // Health & System
  // ==========================================================================

  async checkHealth(): Promise<{ status: string; version: string; moxConnected?: boolean }> {
    return this.request<{ status: string; version: string; moxConnected?: boolean }>('/health');
  }

  // ==========================================================================
  // Accounts
  // ==========================================================================

  async getAccounts(ownerId?: string): Promise<Account[]> {
    const res = await this.request<{ accounts: Account[] }>('/v1/accounts', {
      params: ownerId ? { ownerId } : undefined,
    });
    if (!Array.isArray(res?.accounts)) throw new Error('Incomplete mailbox list.');
    return res.accounts.map(mapAccount);
  }

  async createAccount(input: AccountCreateInput, ownerId?: string): Promise<Account> {
    const res = await this.request<{ account: Account }>('/v1/accounts', {
      method: 'POST',
      body: {
        ownerId: ownerId ?? this.ownerId,
        ...input,
      },
    });
    return mapAccount(res.account);
  }

  async syncAccount(accountId: string, ownerId?: string): Promise<AccountSyncResult> {
    return this.runAccountSync(accountId, 'sync', ownerId);
  }

  async resumeAccount(accountId: string): Promise<Account | null> {
    const result = await this.runAccountSync(accountId, 'resume');
    return result.account ?? null;
  }

  private async runAccountSync(accountId: string, operation: 'resume' | 'sync', ownerId?: string): Promise<AccountSyncResult> {
    const response = await this.request<unknown>(`/v1/accounts/${encodeURIComponent(accountId)}/${operation}`, {
      method: 'POST',
      body: { ownerId: ownerId ?? this.ownerId },
    });
    const result = mapSyncResult(response, accountId);
    if (!result.ok) {
      if (result.errors?.includes('ACCOUNT_NEEDS_REAUTH')) {
        throw new ApiError('Reconnect this mailbox.', 409, 'ACCOUNT_NEEDS_REAUTH');
      }
      throw new ApiError('Mailbox sync failed.', 502, result.errors?.[0] ?? 'SYNC_FAILED');
    }
    return result;
  }

  async deleteAccount(accountId: string, ownerId?: string): Promise<void> {
    await this.request<void>(`/v1/accounts/${accountId}`, {
      method: 'DELETE',
      params: ownerId ? { ownerId } : undefined,
    });
  }

  // ==========================================================================
  // Threads & Mailbox
  // ==========================================================================

  async getThreads(filters: ThreadQueryFilters = {}): Promise<Thread[]> {
    const params: Record<string, string | number | boolean | undefined> = {
      ownerId: filters.ownerId ?? this.ownerId,
      accountId: filters.accountId,
      folder: filters.folder,
      category: filters.category,
      focus: filters.focus,
      q: filters.q,
      unread: filters.unreadOnly,
      flaggedOnly: filters.flaggedOnly,
      limit: filters.limit ?? 50,
      offset: filters.offset ?? 0,
    };

    const res = await this.request<{ threads: Thread[] }>('/v1/mail/threads', { params });
    return res.threads ?? [];
  }

  async getThread(threadId: string, ownerId?: string): Promise<{ thread: Thread; messages: Message[] }> {
    return this.request<{ thread: Thread; messages: Message[] }>(`/v1/mail/threads/${threadId}`, {
      params: ownerId ? { ownerId } : undefined,
    });
  }

  async updateThread(threadId: string, patch: ThreadPatch, ownerId?: string): Promise<Thread> {
    const res = await this.request<{ thread: Thread }>(`/v1/mail/threads/${threadId}`, {
      method: 'PATCH',
      body: {
        ownerId: ownerId ?? this.ownerId,
        ...patch,
      },
    });
    return res.thread;
  }

  async snoozeThread(threadId: string, snoozeUntilIso: string, ownerId?: string): Promise<Thread> {
    const res = await this.request<{ thread: Thread }>(`/v1/mail/threads/${threadId}/snooze`, {
      method: 'POST',
      body: {
        ownerId: ownerId ?? this.ownerId,
        snoozeUntil: snoozeUntilIso,
      },
    });
    return res.thread;
  }

  async setThreadCategory(
    threadId: string,
    category: Category,
    overrideSender?: boolean,
    ownerId?: string
  ): Promise<Thread> {
    const res = await this.request<{ thread: Thread }>(`/v1/mail/threads/${threadId}/category`, {
      method: 'PATCH',
      body: {
        ownerId: ownerId ?? this.ownerId,
        category,
        overrideSender: !!overrideSender,
      },
    });
    return res.thread;
  }

  // ==========================================================================
  // Drafts & Sending
  // ==========================================================================

  async getDrafts(ownerId?: string): Promise<Draft[]> {
    const res = await this.request<{ drafts: Draft[] }>('/v1/mail/drafts', {
      params: ownerId ? { ownerId } : undefined,
    });
    return res.drafts ?? [];
  }

  async saveDraft(draft: DraftSaveInput, ownerId?: string): Promise<Draft> {
    const res = await this.request<{ draft: Draft }>('/v1/mail/drafts', {
      method: 'POST',
      body: {
        ownerId: ownerId ?? this.ownerId,
        ...draft,
      },
    });
    return res.draft;
  }

  async deleteDraft(draftId: string, ownerId?: string): Promise<void> {
    await this.request<void>(`/v1/mail/drafts/${draftId}`, {
      method: 'DELETE',
      params: ownerId ? { ownerId } : undefined,
    });
  }

  async sendEmail(input: SendEmailInput, ownerId?: string): Promise<SendEmailResponse> {
    return this.request<SendEmailResponse>('/v1/mail/send', {
      method: 'POST',
      body: {
        ownerId: ownerId ?? this.ownerId,
        ...input,
      },
    });
  }

  // ==========================================================================
  // Compose (rich drafts, attachments, scheduled send)
  // ==========================================================================

  /**
   * POST /v1/mail/drafts. Creates a draft with htmlBody and references.
   * The server ignores `attachments` on create; use updateComposeDraft for those.
   */
  async createComposeDraft(input: ComposeDraftFields, ownerId?: string): Promise<Draft> {
    const res = await this.request<{ draft: Draft }>('/v1/mail/drafts', {
      method: 'POST',
      body: {
        ownerId: ownerId ?? this.ownerId,
        ...input,
      },
    });
    return res.draft;
  }

  /**
   * PATCH /v1/mail/drafts/:id. Partial update; `attachments` (base64) are accepted here
   * and are inherited by a later POST /v1/mail/send that carries the same draftId.
   */
  async updateComposeDraft(
    draftId: string,
    patch: Partial<Omit<ComposeDraftFields, 'accountId'>> & { attachments?: ComposeAttachmentPayload[] },
    ownerId?: string
  ): Promise<Draft> {
    const res = await this.request<{ draft: Draft }>(`/v1/mail/drafts/${encodeURIComponent(draftId)}`, {
      method: 'PATCH',
      body: {
        ownerId: ownerId ?? this.ownerId,
        ...patch,
      },
    });
    return res.draft;
  }

  /**
   * POST /v1/mail/send. Sends immediately, or queues when `scheduledAt` is in the future
   * (server responds 202 with status SCHEDULED and a job). Pass `draftId` so the server
   * removes the draft and attaches the files stored on it.
   */
  async sendComposeEmail(input: ComposeSendPayload, ownerId?: string): Promise<ComposeSendResult> {
    return this.request<ComposeSendResult>('/v1/mail/send', {
      method: 'POST',
      body: {
        ownerId: ownerId ?? this.ownerId,
        ...input,
      },
    });
  }

  /**
   * DELETE /v1/mail/scheduled/:jobId. Cancels a queued scheduled send (used for Undo).
   */
  async cancelScheduledSend(jobId: string, ownerId?: string): Promise<void> {
    await this.request<unknown>(`/v1/mail/scheduled/${encodeURIComponent(jobId)}`, {
      method: 'DELETE',
      params: ownerId ? { ownerId } : undefined,
    });
  }

  // ==========================================================================
  // AI Assist
  // ==========================================================================

  async aiAssist(req: AiAssistRequest, ownerId?: string): Promise<AiAssistResponse> {
    return this.request<AiAssistResponse>('/v1/mail/ai/assist', {
      method: 'POST',
      body: {
        ownerId: ownerId ?? this.ownerId,
        ...req,
      },
    });
  }

  // ==========================================================================
  // Developer Portal (Resend-Compatible)
  // ==========================================================================

  async getApiKeys(ownerId?: string): Promise<ApiKey[]> {
    const res = await this.request<{ apiKeys: ApiKey[] }>('/v1/api-keys', {
      params: ownerId ? { ownerId } : undefined,
    });
    return res.apiKeys ?? [];
  }

  async createApiKey(input: CreateApiKeyInput, ownerId?: string): Promise<ApiKey> {
    const res = await this.request<{ apiKey: ApiKey }>('/v1/api-keys', {
      method: 'POST',
      body: {
        ownerId: ownerId ?? this.ownerId,
        ...input,
      },
    });
    return res.apiKey;
  }

  async revokeApiKey(keyId: string, ownerId?: string): Promise<void> {
    await this.request<void>(`/v1/api-keys/${keyId}`, {
      method: 'DELETE',
      params: ownerId ? { ownerId } : undefined,
    });
  }

  async getDomains(ownerId?: string): Promise<Domain[]> {
    const res = await this.request<{ domains: Domain[] }>('/v1/domains', {
      params: ownerId ? { ownerId } : undefined,
    });
    return res.domains ?? [];
  }

  async createDomain(name: string, ownerId?: string): Promise<Domain> {
    const res = await this.request<{ domain: Domain }>('/v1/domains', {
      method: 'POST',
      body: {
        ownerId: ownerId ?? this.ownerId,
        name,
      },
    });
    return res.domain;
  }

  async verifyDomain(domainId: string, ownerId?: string): Promise<Domain> {
    const res = await this.request<{ domain: Domain }>(`/v1/domains/${domainId}/verify`, {
      method: 'POST',
      body: { ownerId: ownerId ?? this.ownerId },
    });
    return res.domain;
  }

  async deleteDomain(domainId: string, ownerId?: string): Promise<void> {
    await this.request<void>(`/v1/domains/${domainId}`, {
      method: 'DELETE',
      params: ownerId ? { ownerId } : undefined,
    });
  }

  async checkDomainDns(domain: string): Promise<{ records: DomainDnsRecord[]; verified: boolean }> {
    return this.request<{ records: DomainDnsRecord[]; verified: boolean }>('/v1/domains/dns-check', {
      method: 'POST',
      body: { domain },
    });
  }

  async getWebhooks(ownerId?: string): Promise<Webhook[]> {
    const res = await this.request<{ webhooks: Webhook[] }>('/v1/webhooks', {
      params: ownerId ? { ownerId } : undefined,
    });
    return res.webhooks ?? [];
  }

  async createWebhook(url: string, events: string[], ownerId?: string): Promise<Webhook> {
    const res = await this.request<{ webhook: Webhook }>('/v1/webhooks', {
      method: 'POST',
      body: {
        ownerId: ownerId ?? this.ownerId,
        url,
        events,
      },
    });
    return res.webhook;
  }

  async deleteWebhook(webhookId: string, ownerId?: string): Promise<void> {
    await this.request<void>(`/v1/webhooks/${webhookId}`, {
      method: 'DELETE',
      params: ownerId ? { ownerId } : undefined,
    });
  }

  async getAnalytics(ownerId?: string): Promise<AnalyticsSummary> {
    const res = await this.request<{ analytics: AnalyticsSummary }>('/v1/analytics', {
      params: ownerId ? { ownerId } : undefined,
    });
    return res.analytics;
  }

  // ==========================================================================
  // Authentication & Sovereign Onboarding
  // ==========================================================================

  /**
   * Initiates account signup by sending a 6-digit verification code to the target email.
   */
  async startSignup(email: string): Promise<{ success: boolean; message?: string }> {
    return this.request<{ success: boolean; message?: string }>('/v1/auth/signup/start', {
      method: 'POST',
      body: { email: email.trim().toLowerCase() },
    });
  }

  /**
   * Verifies the 6-digit code entered by the user, returning a signed verification token.
   */
  async verifySignup(
    email: string,
    code: string
  ): Promise<{ success: boolean; verificationToken: string; message?: string }> {
    return this.request<{ success: boolean; verificationToken: string; message?: string }>(
      '/v1/auth/signup/verify',
      {
        method: 'POST',
        body: { email: email.trim().toLowerCase(), code: code.trim() },
      }
    );
  }

  /**
   * Performs debounced handle availability checks for the sovereign @quantmail.in domain.
   */
  async checkHandle(handle: string): Promise<{ available: boolean; handle: string; message?: string }> {
    // Format rules are checked by the caller; the server decides availability and reserved names.
    const clean = handle.trim().toLowerCase().replace(/^@/, '').replace(/@quantmail\.in$/, '');
    const res = await this.request<{ available: boolean; handle: string }>('/v1/auth/check-handle', {
      params: { handle: clean },
    });
    return {
      available: res.available === true,
      handle: clean,
      message: res.available ? undefined : `${clean}@quantmail.in is already taken.`,
    };
  }

  /**
   * Finalizes account registration, provisions the @quantmail.in mailbox, and saves session tokens.
   */
  async completeSignup(params: {
    verificationToken: string;
    handle: string;
    displayName: string;
    password?: string;
  }): Promise<AuthSessionResponse> {
    const res = await this.request<AuthSessionResponse>('/v1/auth/signup/complete', {
      method: 'POST',
      body: {
        verificationToken: params.verificationToken,
        handle: params.handle.trim().toLowerCase().replace(/^@/, ''),
        displayName: params.displayName.trim(),
        password: params.password,
      },
    });
    if (!res?.token || !res.user?.id) {
      throw new Error('Account creation failed. The server did not return a session.');
    }
    // Not stored yet: the "You're all set" page calls startSession when the user opens the inbox.
    return res;
  }

  /** Stores a session returned by completeSignup. */
  startSession(res: AuthSessionResponse): Promise<AuthSessionResponse> {
    return this.persistSession(res, res.account ? [res.account] : []);
  }

  /**
   * Signs in an existing user with a @quantmail.in address, handle or recovery email.
   */
  async login(identifier: string, password: string, totpCode?: string): Promise<AuthSessionResponse> {
    const body: Record<string, string> = {
      identifier: identifier.trim().toLowerCase(),
      password,
    };
    if (totpCode && totpCode.trim()) body.totpCode = totpCode.trim();
    const res = await this.request<AuthSessionResponse & { accounts?: Account[] }>('/v1/auth/login', {
      method: 'POST',
      body,
    });
    return this.persistSession(res, res.accounts ?? []);
  }

  /**
   * Exchanges a Quant ID OIDC PKCE (S256) authorization code for a persisted QuantMail session.
   */
  async exchangeQuantIdCode(params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    nonce: string;
  }): Promise<AuthSessionResponse> {
    const res = await this.request<AuthSessionResponse & { accounts?: Account[] }>('/v1/auth/quantid/session', {
      method: 'POST',
      body: {
        code: params.code,
        codeVerifier: params.codeVerifier,
        redirectUri: params.redirectUri,
        nonce: params.nonce,
      },
    });
    return this.persistSession(res, res.accounts ?? []);
  }

  /**
   * Completes a code-based password reset. The server returns a fresh session, so the user
   * lands signed in exactly like login (every other session is revoked by the server).
   */
  async resetPassword(params: {
    identifier: string;
    resetId: string;
    code: string;
    newPassword: string;
  }): Promise<AuthSessionResponse> {
    const res = await this.request<AuthSessionResponse & { accounts?: Account[] }>('/v1/auth/password/reset', {
      method: 'POST',
      body: {
        identifier: params.identifier.trim().toLowerCase(),
        resetId: params.resetId,
        code: params.code.trim(),
        newPassword: params.newPassword,
      },
    });
    return this.persistSession(res, res.accounts ?? []);
  }

  /**
   * Stores a server-issued session. The token is written last because storage
   * notifies auth listeners, which move the app into the mailbox.
   */
  private async persistSession(res: AuthSessionResponse, accounts: Account[]): Promise<AuthSessionResponse> {
    if (!res?.token || !res.user?.id) {
      throw new Error('Sign-in failed. The server did not return a session.');
    }
    this.setAuthToken(res.token);
    this.setOwnerId(res.user.id);
    await storage.setUserProfile(res.user);
    await storage.saveAccounts(accounts);
    await storage.setActiveAccountId(accounts[0]?.accountId ?? null);
    await storage.setAuthToken(res.token);
    return res;
  }

  /**
   * Restores the stored session by asking the server who the token belongs to.
   * Returns null when there is no token or the server rejected it (the session is cleared).
   * Throws on network failure so the caller can decide to keep the cached session.
   */
  async restoreSession(): Promise<UserProfile | null> {
    const token = await this.getAuthToken();
    if (!token) return null;
    try {
      const res = await this.request<{ user: UserProfile }>('/v1/auth/me');
      if (!res?.user?.id) {
        await this.clearSession();
        return null;
      }
      this.setOwnerId(res.user.id);
      await storage.setUserProfile(res.user);
      return res.user;
    } catch (err) {
      if (isApiError(err) && (err.status === 401 || err.status === 403)) {
        await this.clearSession();
        return null;
      }
      const cached = await storage.getUserProfile<UserProfile>();
      if (cached?.id) this.setOwnerId(cached.id);
      throw err;
    }
  }

  /** Clears every trace of the local session. Auth listeners receive `null`. */
  async clearSession(): Promise<void> {
    this.authToken = null;
    this.ownerId = '';
    await storage.removeUserProfile();
    await storage.saveAccounts([]);
    await storage.setActiveAccountId(null);
    await storage.removeAuthToken();
  }

  /**
   * Retrieves the current authenticated user profile from the server.
   */
  async getMe(): Promise<UserProfile> {
    const res = await this.request<{ user: UserProfile }>('/v1/auth/me');
    if (!res?.user) throw new Error('Could not load your profile.');
    await storage.setUserProfile(res.user);
    return res.user;
  }

  // ==========================================================================
  // Push notifications
  // ==========================================================================

  /** POST /v1/push/register: binds this device's push token to the signed-in owner. */
  async registerPushToken(input: {
    token: string;
    platform: 'ios' | 'android' | 'web';
    deviceLabel?: string;
  }): Promise<{ ok: boolean; id?: string }> {
    return this.request<{ ok: boolean; id?: string }>('/v1/push/register', {
      method: 'POST',
      body: input,
    });
  }

  /** DELETE /v1/push/register: owner-scoped removal of this device's push token. */
  async unregisterPushToken(token: string): Promise<{ ok: boolean; removed?: boolean }> {
    return this.request<{ ok: boolean; removed?: boolean }>('/v1/push/register', {
      method: 'DELETE',
      body: { token },
    });
  }
}

export const apiClient = new ApiClient();
