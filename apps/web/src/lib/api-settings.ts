/**
 * Settings, onboarding and account-switcher endpoint wrappers (W-Settings).
 *
 * Every call goes to the real backend through the shared `request` helper.
 * Nothing here falls back to mock data: when an endpoint is missing or the
 * network is down the caller gets an ApiError and renders an error state.
 * Secrets (passwords, OTP codes, tokens) are never logged.
 */
import {
  ApiError,
  clearSession,
  request,
  setActiveAccountId,
  setOwnerId,
  setSessionToken,
  setStoredUser,
  type AccountCredentials,
  type AuthSession,
  type AuthUser,
  type MailAccount,
  type MailProviderType,
} from './api';
import type { MailPrefs } from './api-mail';

export {
  createLabel,
  deleteLabel,
  DEFAULT_HOVER_ACTIONS,
  LABEL_COLORS,
  labelColorVar,
  labelSoftVar,
  listAnnouncements,
  listLabels,
  updateLabel,
} from './api-mail';
export type {
  Announcement,
  AutoReplyPrefs,
  CalendarPrefs,
  HoverActionKey,
  Label,
  LabelColor,
  LabelRule,
  LabelRuleField,
  LabelRuleOp,
  MailDensity,
  MailPrefs,
  ReadingPanePosition,
  SearchPrefs,
  SwipeAction,
} from './api-mail';

/* ------------------------------------------------------------------ */
/* Validation helpers                                                  */
/* ------------------------------------------------------------------ */

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,63}$/;
const HANDLE_RE = /^[a-z0-9](?:[a-z0-9._-]{1,28}[a-z0-9])$/;
const HOST_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i;

export const QUANT_DOMAIN = 'quantmail.in';
export const MIN_PASSWORD_LENGTH = 8;

export function isValidEmail(value: string): boolean {
  return EMAIL_RE.test(value.trim());
}

export function normalizeHandle(value: string): string {
  return value.trim().replace(/^@/, '').replace(new RegExp(`@${QUANT_DOMAIN}$`, 'i'), '').toLowerCase();
}

/** 3 to 30 chars, lowercase letters, digits, dot, dash, underscore; starts and ends alphanumeric. */
export function isValidHandle(value: string): boolean {
  return HANDLE_RE.test(normalizeHandle(value));
}

function requireEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (!isValidEmail(email)) throw new ApiError('Enter a valid email address', 400, 'INVALID_EMAIL');
  return email;
}

function requireText(value: string, field: string, max: number): string {
  const text = value.trim();
  if (!text) throw new ApiError(`${field} is required`, 400, 'INVALID_INPUT');
  if (text.length > max) throw new ApiError(`${field} must be ${max} characters or fewer`, 400, 'INVALID_INPUT');
  return text;
}

const enc = (value: string) => encodeURIComponent(value);

/** Turns any thrown value into a short message that is safe to show. */
export function errorMessage(err: unknown, fallback = 'Something went wrong. Try again.'): string {
  if (err instanceof ApiError) {
    if (err.status === 0) return 'Can’t reach QuantMail. Check your connection and try again.';
    if (err.status === 401) return 'Your session has expired. Sign in again.';
    if (err.status === 404 || err.status === 501) return 'This isn’t available on the server yet.';
    if (err.status === 413) return 'That’s too large to save.';
    if (err.status === 429) return 'Too many attempts. Wait a moment and try again.';
    return err.message || fallback;
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

/** True when the endpoint is not deployed yet (lets the UI show an empty state instead of an error). */
export function isNotAvailable(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 501);
}

/* ------------------------------------------------------------------ */
/* Auth (strict: no mock fallbacks)                                    */
/* ------------------------------------------------------------------ */

interface RawUser {
  id?: string;
  email?: string;
  handle?: string;
  displayName?: string;
  name?: string;
  avatarUrl?: string | null;
  createdAt?: string;
}

interface RawSession {
  token?: string;
  user?: RawUser;
  account?: MailAccount;
  accounts?: MailAccount[];
}

function normalizeUser(raw: RawUser | undefined): AuthUser {
  const handle = raw?.handle ?? '';
  return {
    id: raw?.id ?? handle,
    email: raw?.email ?? '',
    handle,
    name: raw?.displayName || raw?.name || handle,
    avatarUrl: raw?.avatarUrl ?? undefined,
    createdAt: raw?.createdAt,
  };
}

function normalizeSession(raw: RawSession | undefined): AuthSession {
  if (!raw?.token || !raw.user) {
    throw new ApiError('The server returned an incomplete session', 502, 'INVALID_SESSION');
  }
  const account =
    raw.account ??
    raw.accounts?.find((a) => a.provider === 'QUANT_MOX') ??
    (Array.isArray(raw.accounts) ? raw.accounts[0] : undefined);
  return { token: raw.token, user: normalizeUser(raw.user), account };
}

/** Stores the session so every later `request` call is authenticated. */
export function persistSession(session: AuthSession): void {
  setSessionToken(session.token);
  setStoredUser(session.user);
  setOwnerId(session.user.id || session.user.handle);
  setActiveAccountId(session.account?.accountId);
}

export async function startSignup(email: string): Promise<{ expiresAt?: string }> {
  // The dev server echoes the OTP code in the response; it is deliberately dropped here.
  const data = await request<{ expiresAt?: string }>('/v1/auth/signup/start', {
    method: 'POST',
    body: { email: requireEmail(email) },
  });
  return { expiresAt: data?.expiresAt };
}

export async function verifySignup(email: string, code: string): Promise<string> {
  const digits = code.replace(/\D/g, '');
  if (digits.length !== 6) throw new ApiError('Enter the 6-digit code', 400, 'INVALID_CODE');
  const data = await request<{ verificationToken?: string }>('/v1/auth/signup/verify', {
    method: 'POST',
    body: { email: requireEmail(email), code: digits },
  });
  if (!data?.verificationToken) throw new ApiError('Invalid or expired verification code', 400, 'INVALID_CODE');
  return data.verificationToken;
}

export async function checkHandle(handle: string): Promise<{ handle: string; available: boolean; suggestion?: string }> {
  const clean = normalizeHandle(handle);
  if (!isValidHandle(clean)) {
    throw new ApiError('Use 3–30 letters, numbers, dots, dashes or underscores', 400, 'INVALID_HANDLE');
  }
  const data = await request<{ available?: boolean; handle?: string; suggestion?: string }>(
    `/v1/auth/check-handle?handle=${enc(clean)}`,
  );
  return { handle: clean, available: data?.available === true, suggestion: data?.suggestion };
}

export async function completeSignup(input: {
  verificationToken: string;
  handle: string;
  displayName: string;
  password: string;
}): Promise<AuthSession> {
  const handle = normalizeHandle(input.handle);
  if (!isValidHandle(handle)) throw new ApiError('Choose a valid address', 400, 'INVALID_HANDLE');
  if (input.password.length < MIN_PASSWORD_LENGTH) {
    throw new ApiError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`, 400, 'INVALID_PASSWORD');
  }
  const displayName = requireText(input.displayName, 'Name', 80);
  const data = await request<RawSession>('/v1/auth/signup/complete', {
    method: 'POST',
    body: { verificationToken: input.verificationToken, handle, displayName, password: input.password },
  });
  const session = normalizeSession(data);
  persistSession(session);
  return session;
}

export async function login(identifier: string, password: string, totpCode?: string): Promise<AuthSession> {
  const id = requireText(identifier, 'Email or address', 320);
  if (!password) throw new ApiError('Password is required', 400, 'INVALID_CREDENTIALS');
  const code = totpCode?.trim();
  const data = await request<RawSession>('/v1/auth/login', {
    method: 'POST',
    body: { identifier: id, password, ...(code ? { totpCode: code } : {}) },
  });
  const session = normalizeSession(data);
  persistSession(session);
  return session;
}

/**
 * Changes the signed-in user's password. 403 means the current password is wrong.
 * Passwords are never logged or kept after the call.
 */
export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  if (!currentPassword) throw new ApiError('Enter your current password', 400, 'INVALID_CREDENTIALS');
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new ApiError(`New password must be at least ${MIN_PASSWORD_LENGTH} characters`, 400, 'INVALID_PASSWORD');
  }
  if (newPassword === currentPassword) {
    throw new ApiError('Choose a password you have not used here', 400, 'INVALID_PASSWORD');
  }
  try {
    await request('/v1/auth/password', { method: 'POST', body: { currentPassword, newPassword } });
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) {
      throw new ApiError('Your current password is incorrect', 403, 'INVALID_CREDENTIALS');
    }
    throw err;
  }
}

/** Revokes the token server-side (best effort), then always clears the local session. */
export async function logout(): Promise<void> {
  try {
    await request('/v1/auth/logout', { method: 'POST', body: {} });
  } catch {
    // The local session is cleared regardless; a missing route must not trap the user.
  } finally {
    clearSession();
  }
}

/* ------------------------------------------------------------------ */
/* Prefs and theme                                                     */
/* ------------------------------------------------------------------ */

const PREFS_MAX_BYTES = 32 * 1024;
/** Longest undo-send hold the send endpoint accepts. */
export const UNDO_SEND_MAX = 60;

/**
 * Contract prefs (density, readingPane, autoReply, calendar, ...) are declared on
 * `MailPrefs` in api-mail.ts. This alias is the settings-side name for them.
 */
export type SettingsPrefs = MailPrefs;

/** Server answer for a pref key it does not know yet (older backend): 400 INVALID_PREFS. */
export function isUnknownPrefError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 400 && /unknown preference/i.test(err.message);
}

export async function fetchPrefs(): Promise<MailPrefs> {
  const data = await request<{ prefs?: MailPrefs }>('/v1/prefs');
  return data?.prefs && typeof data.prefs === 'object' ? data.prefs : {};
}

/** Shallow-merged on the server; send only the keys that changed. */
export async function savePrefs(input: Partial<MailPrefs>): Promise<MailPrefs> {
  const patch: Partial<MailPrefs> = { ...input };
  if (patch.undoSendSeconds !== undefined) {
    const n = Math.round(Number(patch.undoSendSeconds));
    patch.undoSendSeconds = Number.isFinite(n) ? Math.min(UNDO_SEND_MAX, Math.max(0, n)) : 5;
  }
  const size = new Blob([JSON.stringify(patch)]).size;
  if (size > PREFS_MAX_BYTES) throw new ApiError('Preferences are too large to save', 413, 'PAYLOAD_TOO_LARGE');
  const data = await request<{ prefs?: MailPrefs }>('/v1/prefs', { method: 'PUT', body: { prefs: patch } });
  return data?.prefs ?? patch;
}

export type ThemeMode = 'system' | 'light' | 'dark';
export interface ThemePrefs {
  theme: ThemeMode;
  highContrast: boolean;
}

const THEME_KEY = 'quantmail.themePrefs';

export function readThemePrefs(): ThemePrefs {
  if (typeof window === 'undefined') return { theme: 'system', highContrast: false };
  try {
    const raw = JSON.parse(window.localStorage.getItem(THEME_KEY) ?? '{}') as Partial<ThemePrefs>;
    const theme: ThemeMode = raw.theme === 'light' || raw.theme === 'dark' ? raw.theme : 'system';
    return { theme, highContrast: raw.highContrast === true };
  } catch {
    return { theme: 'system', highContrast: false };
  }
}

/** Applies the theme to <html> and mirrors it for the pre-paint bootstrap in layout.tsx. */
export function applyThemePrefs(prefs: Partial<ThemePrefs>): ThemePrefs {
  const current = readThemePrefs();
  const next: ThemePrefs = {
    theme: prefs.theme === 'light' || prefs.theme === 'dark' || prefs.theme === 'system' ? prefs.theme : current.theme,
    highContrast: typeof prefs.highContrast === 'boolean' ? prefs.highContrast : current.highContrast,
  };
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    if (next.theme === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', next.theme);
    if (next.highContrast) root.setAttribute('data-contrast', 'high');
    else root.removeAttribute('data-contrast');
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(THEME_KEY, JSON.stringify(next));
    } catch {
      // Storage can be full or blocked; the attributes above still apply for this tab.
    }
  }
  return next;
}

export function applyLanguage(language: string | undefined): void {
  if (typeof document === 'undefined' || !language) return;
  if (/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(language)) document.documentElement.lang = language;
}

/* ------------------------------------------------------------------ */
/* Blocked senders                                                     */
/* ------------------------------------------------------------------ */

export interface BlockedSender {
  address: string;
  createdAt?: string;
}

type RawBlocked = string | { address?: string; email?: string; createdAt?: string };

export async function listBlockedSenders(): Promise<BlockedSender[]> {
  const data = await request<{ blockedSenders?: RawBlocked[]; senders?: RawBlocked[]; addresses?: RawBlocked[] }>(
    '/v1/blocked-senders',
  );
  const items = data?.blockedSenders ?? data?.senders ?? data?.addresses ?? [];
  return items
    .map((item): BlockedSender | null => {
      if (typeof item === 'string') return { address: item };
      const address = item.address ?? item.email;
      return address ? { address, createdAt: item.createdAt } : null;
    })
    .filter((item): item is BlockedSender => item !== null);
}

/** Accepts a full address or a bare domain (`example.com`). */
export async function blockSender(address: string): Promise<void> {
  const value = address.trim().toLowerCase();
  const isDomain = /^@?[a-z0-9.-]+\.[a-z]{2,63}$/i.test(value);
  if (!isValidEmail(value) && !isDomain) throw new ApiError('Enter an email address or domain', 400, 'INVALID_ADDRESS');
  await request('/v1/blocked-senders', { method: 'POST', body: { email: value.replace(/^@/, '') } });
}

export async function unblockSender(address: string): Promise<void> {
  await request(`/v1/blocked-senders/${enc(address)}`, { method: 'DELETE' });
}

/* ------------------------------------------------------------------ */
/* Linked accounts                                                     */
/* ------------------------------------------------------------------ */

export type LinkedAccount = MailAccount & {
  syncStats?: { lastSyncStatus?: string; lastSyncAt?: string; lastError?: string; totalSynced?: number };
  lastError?: string;
};

export async function listLinkedAccounts(): Promise<LinkedAccount[]> {
  // Owner scope comes from the bearer session.
  const data = await request<{ accounts?: LinkedAccount[] }>('/v1/accounts');
  return Array.isArray(data?.accounts) ? data.accounts : [];
}

export interface MailboxConnectionInput {
  provider: MailProviderType;
  email: string;
  displayName?: string;
  credentials: AccountCredentials;
}

export interface ConnectionCheck {
  ok: boolean;
  error?: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  imap?: ConnectionCheck;
  smtp?: ConnectionCheck;
  error?: string;
}

export type MailboxPresetKey = 'gmail' | 'outlook' | 'imap';

export interface MailboxPreset {
  key: MailboxPresetKey;
  name: string;
  hint: string;
  /** Pre-filled servers; `imap` leaves them for the user to enter. */
  credentials: Pick<AccountCredentials, 'imapHost' | 'imapPort' | 'smtpHost' | 'smtpPort'>;
  helpUrl?: string;
}

/** IMAP+SMTP presets. Gmail and Outlook both need an app password (2-step verification on). */
export const MAILBOX_PRESETS: MailboxPreset[] = [
  {
    key: 'gmail',
    name: 'Gmail',
    hint: 'Google account with an app password',
    credentials: { imapHost: 'imap.gmail.com', imapPort: 993, smtpHost: 'smtp.gmail.com', smtpPort: 465 },
    helpUrl: 'https://myaccount.google.com/apppasswords',
  },
  {
    key: 'outlook',
    name: 'Outlook',
    hint: 'Outlook.com or Microsoft 365 with an app password',
    credentials: {
      imapHost: 'outlook.office365.com',
      imapPort: 993,
      smtpHost: 'smtp.office365.com',
      smtpPort: 587,
    },
    helpUrl: 'https://account.microsoft.com/security',
  },
  {
    key: 'imap',
    name: 'Other (IMAP)',
    hint: 'Any provider that supports IMAP and SMTP',
    credentials: { imapPort: 993, smtpPort: 465 },
  },
];

function validateMailbox(input: MailboxConnectionInput): MailboxConnectionInput {
  const email = requireEmail(input.email);
  const c = input.credentials;
  const hostOk = (h?: string) => !!h && HOST_RE.test(h.trim());
  const portOk = (p?: number) => typeof p === 'number' && Number.isInteger(p) && p > 0 && p < 65536;
  if (!hostOk(c.imapHost) || !portOk(c.imapPort)) throw new ApiError('Check the IMAP server and port', 400, 'INVALID_IMAP');
  if (!hostOk(c.smtpHost) || !portOk(c.smtpPort)) throw new ApiError('Check the SMTP server and port', 400, 'INVALID_SMTP');
  if (!c.password) throw new ApiError('Enter the app password', 400, 'INVALID_PASSWORD');
  return {
    provider: input.provider,
    email,
    displayName: input.displayName?.trim().slice(0, 80) || undefined,
    credentials: {
      imapHost: c.imapHost!.trim(),
      imapPort: c.imapPort,
      smtpHost: c.smtpHost!.trim(),
      smtpPort: c.smtpPort,
      username: (c.username ?? '').trim() || email,
      password: c.password,
    },
  };
}

function toCheck(value: unknown): ConnectionCheck | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'boolean') return { ok: value };
  if (typeof value === 'object') {
    const v = value as { ok?: unknown; success?: unknown; error?: unknown; message?: unknown };
    const ok = v.ok === true || v.success === true;
    const error = typeof v.error === 'string' ? v.error : typeof v.message === 'string' && !ok ? v.message : undefined;
    return { ok, error };
  }
  return undefined;
}

const CONNECTION_ERRORS: Record<string, string> = {
  AUTH_FAILED: 'the server rejected the username or app password',
  TIMEOUT: 'the server did not answer in time',
  CONNECT_FAILED: 'could not reach the server; check the host and port',
  TLS_FAILED: 'a secure connection could not be set up; check the port',
  NOT_CONFIGURED: 'server details are missing',
  ERROR: 'the server returned an error',
};

const OAUTH_ERRORS: Record<string, string> = {
  OAUTH_NOT_CONFIGURED: 'Sign-in with this provider is not set up on QuantMail yet.',
  OAUTH_TOKEN_INVALID: 'The provider sign-in has expired. Connect the account again.',
  OAUTH_TIMEOUT: 'The provider did not answer in time. Try again.',
};

/** Turns a connection error code such as IMAP_AUTH_FAILED into a sentence. Unknown text passes through. */
export function connectionErrorText(code: string | undefined): string {
  if (!code) return 'Connection failed.';
  if (OAUTH_ERRORS[code]) return OAUTH_ERRORS[code];
  const match = /^(IMAP|SMTP)_([A-Z_]+)$/.exec(code);
  if (match && CONNECTION_ERRORS[match[2]]) {
    return `${match[1] === 'IMAP' ? 'Incoming mail (IMAP)' : 'Outgoing mail (SMTP)'}: ${CONNECTION_ERRORS[match[2]]}.`;
  }
  return code;
}

/** Probes IMAP/SMTP with the given details before connecting. Nothing is saved. */
export async function probeMailbox(input: MailboxConnectionInput): Promise<ConnectionTestResult> {
  const { provider, credentials } = validateMailbox(input);
  const data = await request<Record<string, unknown>>('/v1/accounts/test', {
    method: 'POST',
    body: { provider, credentials },
  });
  return normalizeTest(data);
}

/** Tests a saved account's IMAP/SMTP access. */
export async function testAccount(accountId: string): Promise<ConnectionTestResult> {
  const data = await request<Record<string, unknown>>(`/v1/accounts/${enc(accountId)}/test`, {
    method: 'POST',
    body: {},
  });
  return normalizeTest(data);
}

function normalizeTest(data: Record<string, unknown> | undefined): ConnectionTestResult {
  const src = (data?.result && typeof data.result === 'object' ? data.result : data) as Record<string, unknown>;
  const imap = toCheck(src?.imap);
  const smtp = toCheck(src?.smtp);
  const error = typeof src?.error === 'string' ? src.error : undefined;
  const explicit = typeof src?.ok === 'boolean' ? src.ok : typeof src?.success === 'boolean' ? src.success : undefined;
  const ok = explicit ?? (!error && (imap ? imap.ok : true) && (smtp ? smtp.ok : true));
  return { ok, imap, smtp, error: ok ? undefined : error ?? imap?.error ?? smtp?.error };
}

export async function connectMailbox(input: MailboxConnectionInput): Promise<LinkedAccount> {
  const body = validateMailbox(input);
  const data = await request<{ account: LinkedAccount }>('/v1/accounts', { method: 'POST', body });
  return data.account;
}

export interface ResumeResult {
  account: LinkedAccount | null;
  ingested: number;
  syncError?: string;
}

export async function resumeAccount(accountId: string): Promise<ResumeResult> {
  const data = await request<{ account?: LinkedAccount; ingested?: number; syncError?: string }>(
    `/v1/accounts/${enc(accountId)}/resume`,
    { method: 'POST', body: {} },
  );
  return {
    account: data?.account ?? null,
    ingested: typeof data?.ingested === 'number' ? data.ingested : 0,
    syncError: typeof data?.syncError === 'string' ? data.syncError : undefined,
  };
}

export async function syncAccount(accountId: string): Promise<void> {
  await request(`/v1/accounts/${enc(accountId)}/sync`, { method: 'POST', body: {} });
}

export async function disconnectAccount(accountId: string): Promise<void> {
  await request(`/v1/accounts/${enc(accountId)}`, { method: 'DELETE' });
}

/* ------------------------------------------------------------------ */
/* Export, feedback, support, referrals, contacts                       */
/* ------------------------------------------------------------------ */

/** Fetches the export and saves it as a JSON file. */
export async function downloadExport(): Promise<void> {
  const data = await request<unknown>('/v1/export');
  if (typeof window === 'undefined') return;
  const blob = new Blob([JSON.stringify(data ?? {}, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `quantmail-export-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export type FeedbackCategory = 'general' | 'bug' | 'idea' | 'other';

export async function sendFeedback(input: {
  message: string;
  category?: FeedbackCategory;
  rating?: number;
}): Promise<string> {
  const body: Record<string, unknown> = {
    category: input.category ?? 'general',
    message: requireText(input.message, 'Feedback', 5000),
  };
  if (input.rating !== undefined) {
    if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) {
      throw new ApiError('Rating must be 1 to 5', 400, 'INVALID_RATING');
    }
    body.rating = input.rating;
  }
  const data = await request<{ feedback?: { id?: string } }>('/v1/feedback', { method: 'POST', body });
  return data?.feedback?.id ?? '';
}

export interface SupportMessage {
  id: string;
  body: string;
  from: 'user' | 'agent';
  createdAt: string;
}

type RawSupportMessage = {
  id?: string;
  body?: string;
  text?: string;
  message?: string;
  from?: string;
  role?: string;
  createdAt?: string;
};

function toSupportMessage(raw: RawSupportMessage, index: number): SupportMessage | null {
  const body = (raw.body ?? raw.text ?? raw.message ?? '').trim();
  if (!body) return null;
  const sender = raw.from ?? raw.role;
  return {
    id: raw.id ?? `msg-${index}`,
    body,
    from: sender === 'agent' || sender === 'assistant' || sender === 'support' ? 'agent' : 'user',
    createdAt: raw.createdAt ?? '',
  };
}

export async function listSupportMessages(): Promise<SupportMessage[]> {
  const data = await request<{ messages?: RawSupportMessage[] }>('/v1/support/messages');
  const items = Array.isArray(data?.messages) ? data.messages : [];
  return items.map(toSupportMessage).filter((m): m is SupportMessage => m !== null);
}

/** Posts as the user. Replies arrive from the support team via listSupportMessages. */
export async function sendSupportMessage(text: string): Promise<SupportMessage> {
  const body = requireText(text, 'Message', 2000);
  const data = await request<{ message?: RawSupportMessage }>('/v1/support/messages', {
    method: 'POST',
    body: { body },
  });
  return (
    toSupportMessage(data?.message ?? {}, Date.now()) ?? {
      id: `local-${Date.now()}`,
      body,
      from: 'user',
      createdAt: new Date().toISOString(),
    }
  );
}

export interface ReferralInfo {
  code: string;
  invited: number;
}

export async function getReferrals(): Promise<ReferralInfo> {
  const data = await request<{
    referral?: { code?: string; invitedCount?: number };
    code?: string;
    invitedCount?: number;
  }>('/v1/referrals');
  const src = data?.referral ?? data;
  return {
    code: typeof src?.code === 'string' ? src.code : '',
    invited: typeof src?.invitedCount === 'number' ? src.invitedCount : 0,
  };
}

export function referralLink(code: string): string {
  return `https://${QUANT_DOMAIN}/?ref=${enc(code)}`;
}
