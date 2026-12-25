/**
 * QuantMail Mobile - Settings, account and auth endpoints (PARITY.md API contract).
 * Every call goes to the real backend through `apiClient.call`. There are no mock fallbacks:
 * callers surface errors and empty states themselves.
 */

import type { CalendarPrefs } from './calendar-types';
export type { CalendarPrefs, CalendarViewPref } from './calendar-types';

import * as WebBrowser from 'expo-web-browser';
import { ApiError, apiClient, AuthSessionResponse, isApiError, UserProfile } from './api-client';
import { storage } from './storage';
import { unregisterPushNotifications } from './push';
import { clearOfflineCache } from './offline-cache';
import { Account, Thread } from '../types';
import {
  isReauthFailure, MAILBOX_CALLBACK, mailboxBody, oauthCallbackError, verifiedOAuthAccount,
  type MailboxConnectInput, type MailboxPreset, type OAuthProvider,
} from './account-mapping';
export type { MailboxConnectInput, MailboxServerConfig } from './account-mapping';

// ============================================================================
// Preferences
// ============================================================================

export type ThemePref = 'system' | 'light' | 'dark';

export interface ThemePrefs {
  theme: ThemePref;
  highContrast: boolean;
}

export type NotificationMode = 'all' | 'primary' | 'senders' | 'none';

export interface NotificationPrefs {
  enabled: boolean;
  mode: NotificationMode;
  senders: string[];
}

export interface SwipeActionPrefs {
  left: string | string[];
  right: string | string[];
}

export type DensityPref = 'comfortable' | 'cozy' | 'compact';
export type SwipeActionKey = 'archive' | 'delete' | 'flag' | 'read' | 'move' | 'snooze' | 'none';
export type AutoReplyAudience = 'none' | 'contacts' | 'all';
export interface AutoReplyPrefs {
  enabled: boolean;
  /** ISO date-time; null/absent means "active from now". */
  start?: string | null;
  /** ISO date-time; null/absent means "until switched off". */
  end?: string | null;
  internalMessage: string;
  externalMessage: string;
  externalAudience: AutoReplyAudience;
}

export interface Prefs {
  theme?: ThemePref;
  highContrast?: boolean;
  language?: string;
  hideSignatures?: boolean;
  sidebarHidden?: boolean;
  hoverActions?: string[];
  swipeActions?: SwipeActionPrefs;
  undoSendSeconds?: number;
  notifications?: NotificationPrefs;
  shortcuts?: Record<string, unknown>;
  density?: DensityPref;
  conversationView?: boolean;
  focusedInbox?: boolean;
  signature?: string;
  signatureEnabled?: boolean;
  autoReply?: AutoReplyPrefs;
  swipeLeft?: SwipeActionKey;
  swipeRight?: SwipeActionKey;
  dnd?: { enabled: boolean; until?: string };
  calendar?: CalendarPrefs;
  [key: string]: unknown;
}

const PREFS_CACHE_KEY = 'quantmail:prefs';
export { PREFS_CACHE_KEY };
const THEME_CACHE_KEY = 'quantmail:theme_prefs';
const PREFS_MAX_BYTES = 32 * 1024;

export async function readCachedPrefs(): Promise<Prefs> {
  const raw = await storage.getItem(PREFS_CACHE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Prefs) : {};
  } catch {
    return {};
  }
}

async function writeCachedPrefs(prefs: Prefs): Promise<void> {
  await storage.setItem(PREFS_CACHE_KEY, JSON.stringify(prefs));
}

/** GET /v1/prefs -> { prefs }. Mirrors the result locally. */
export async function fetchPrefs(): Promise<Prefs> {
  const res = await apiClient.call<{ prefs?: Prefs }>('/v1/prefs');
  const prefs = res?.prefs && typeof res.prefs === 'object' ? res.prefs : {};
  await writeCachedPrefs(prefs);
  return prefs;
}

/** PUT /v1/prefs { prefs } (server shallow-merges). Returns the merged prefs. */
export async function savePrefs(patch: Prefs): Promise<Prefs> {
  const body = { prefs: patch };
  if (JSON.stringify(body).length > PREFS_MAX_BYTES) {
    throw new Error('Preferences are too large to save (32 KB limit).');
  }
  // The cache is written only after the server accepts the change, so a failed save never
  // leaves a local value that looks persisted.
  const res = await apiClient.call<{ prefs?: Prefs }>('/v1/prefs', { method: 'PUT', body });
  if (res?.prefs && typeof res.prefs === 'object') {
    await writeCachedPrefs(res.prefs);
    return res.prefs;
  }
  const merged = { ...(await readCachedPrefs()), ...patch };
  await writeCachedPrefs(merged);
  return merged;
}

export async function readCachedThemePrefs(): Promise<ThemePrefs | null> {
  const raw = await storage.getItem(THEME_CACHE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ThemePrefs>;
    const theme = parsed.theme === 'light' || parsed.theme === 'dark' ? parsed.theme : 'system';
    return { theme, highContrast: parsed.highContrast === true };
  } catch {
    return null;
  }
}

export async function writeCachedThemePrefs(prefs: ThemePrefs): Promise<void> {
  await storage.setItem(THEME_CACHE_KEY, JSON.stringify(prefs));
}

// ============================================================================
// Labels and blocked senders
// ============================================================================

export interface Label {
  id: string;
  name: string;
  color: string;
  icon?: string;
  rules?: unknown;
  createdAt: string;
}

export interface LabelInput {
  name: string;
  color?: string;
  icon?: string;
  rules?: unknown;
}

export async function listLabels(): Promise<Label[]> {
  const res = await apiClient.call<{ labels?: Label[] }>('/v1/labels');
  return Array.isArray(res?.labels) ? res.labels : [];
}

export async function createLabel(input: LabelInput): Promise<Label> {
  const res = await apiClient.call<{ label: Label }>('/v1/labels', { method: 'POST', body: input });
  return res.label;
}

export async function updateLabel(id: string, patch: Partial<LabelInput>): Promise<Label> {
  const res = await apiClient.call<{ label: Label }>(`/v1/labels/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: patch,
  });
  return res.label;
}

export async function deleteLabel(id: string): Promise<void> {
  await apiClient.call<void>(`/v1/labels/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export interface BlockedSender {
  address: string;
  createdAt?: string;
}

export async function listBlockedSenders(): Promise<BlockedSender[]> {
  const res = await apiClient.call<{ blockedSenders?: Array<BlockedSender | string>; senders?: Array<BlockedSender | string> }>(
    '/v1/blocked-senders'
  );
  const raw = res?.blockedSenders ?? res?.senders ?? [];
  return Array.isArray(raw) ? raw.map((s) => (typeof s === 'string' ? { address: s } : s)) : [];
}

export async function blockSender(address: string): Promise<void> {
  await apiClient.call<unknown>('/v1/blocked-senders', {
    method: 'POST',
    body: { address: address.trim().toLowerCase() },
  });
}

export async function unblockSender(address: string): Promise<void> {
  await apiClient.call<void>(`/v1/blocked-senders/${encodeURIComponent(address)}`, { method: 'DELETE' });
}

// ============================================================================
// Connected mailboxes
// ============================================================================

export interface MailboxTestResult {
  imap: { ok: boolean; error?: string };
  smtp: { ok: boolean; error?: string };
}

export async function getMailboxProviders(): Promise<MailboxPreset[]> {
  const response = await apiClient.call<{ providers: MailboxPreset[] }>('/v1/accounts/providers');
  if (!Array.isArray(response?.providers)) throw new Error('Mailbox providers unavailable.');
  return response.providers;
}

export function listAccounts(): Promise<Account[]> {
  return apiClient.getAccounts();
}

export function testMailbox(input: MailboxConnectInput): Promise<MailboxTestResult> {
  return apiClient.call<MailboxTestResult>('/v1/accounts/test', { method: 'POST', body: mailboxBody(input) });
}

export function connectMailbox(input: MailboxConnectInput): Promise<Account> {
  return apiClient.createAccount(mailboxBody(input));
}

export function resumeAccount(accountId: string): Promise<Account | null> {
  return apiClient.resumeAccount(accountId);
}

export function syncAccount(accountId: string) {
  return apiClient.syncAccount(accountId);
}

export function needsReconnect(err: unknown): boolean {
  return isApiError(err) && isReauthFailure(err);
}

export async function connectOAuthMailbox(provider: OAuthProvider): Promise<Account | null> {
  const start = await apiClient.call<{ ok: boolean; provider: OAuthProvider; authUrl: string }>(
    `/v1/accounts/oauth/${provider}/start`, { method: 'POST', body: { client: 'mobile' } },
  );
  const origin = provider === 'google' ? 'https://accounts.google.com/' : 'https://login.microsoftonline.com/';
  if (!start?.ok || start.provider !== provider || !start.authUrl?.startsWith(origin)) {
    throw new Error('Unable to start mailbox authorization.');
  }
  const session = await WebBrowser.openAuthSessionAsync(start.authUrl, MAILBOX_CALLBACK);
  if (session.type !== 'success') return null;
  const callbackError = oauthCallbackError(session.url, provider);
  if (callbackError) throw new ApiError('Mailbox authorization failed.', 400, callbackError);
  const accounts = await listAccounts();
  const connected = verifiedOAuthAccount(session.url, provider, accounts);
  if (!connected) throw new Error('Mailbox authorization was not confirmed.');
  return connected;
}

export async function getMcpManifest(): Promise<string> {
  const manifest = await apiClient.call<{ service: string; tools: unknown[] }>('/mcp');
  if (!manifest?.service || !Array.isArray(manifest.tools)) throw new Error('Manifest unavailable.');
  return JSON.stringify(manifest, null, 2);
}

export async function getPendingApprovalCount(): Promise<number> {
  const response = await apiClient.call<{ pending: unknown[] }>('/v1/mcp/approvals');
  if (!Array.isArray(response?.pending)) throw new Error('Approvals unavailable.');
  return response.pending.length;
}

export async function disconnectAccount(accountId: string): Promise<void> {
  await apiClient.call<void>(`/v1/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' });
}

// ============================================================================
// Auth (no mock fallbacks)
// ============================================================================

// One implementation lives on apiClient; these wrappers keep the settings module API stable.

export async function startSignup(email: string): Promise<{ success: boolean; message?: string }> {
  return apiClient.startSignup(email);
}

export async function verifySignup(
  email: string,
  code: string
): Promise<{ success: boolean; verificationToken: string; message?: string }> {
  return apiClient.verifySignup(email, code);
}

export async function checkHandle(handle: string): Promise<{ available: boolean; handle: string; message?: string }> {
  return apiClient.checkHandle(handle);
}

export async function completeSignup(params: {
  verificationToken: string;
  handle: string;
  displayName: string;
  password?: string;
}): Promise<AuthSessionResponse> {
  // Returns the session without storing it; call apiClient.startSession to enter the app.
  return apiClient.completeSignup(params);
}

export async function login(identifier: string, password: string): Promise<AuthSessionResponse> {
  return apiClient.login(identifier, password);
}

export async function fetchMe(): Promise<UserProfile> {
  return apiClient.getMe();
}

/** POST /v1/auth/password -> 204. Wrong current password answers 403 INVALID_CREDENTIALS. */
export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  await apiClient.call<unknown>('/v1/auth/password', {
    method: 'POST',
    body: { currentPassword, newPassword },
  });
}

/** POST /v1/auth/logout revokes the token server-side; local session is cleared either way. */
export async function logout(): Promise<{ revoked: boolean; error?: string }> {
  let revoked = true;
  let error: string | undefined;
  // Unbind this device's push token while the bearer token is still valid.
  try {
    await unregisterPushNotifications();
  } catch {
    // Best-effort; never block sign-out.
  }
  try {
    await apiClient.call<unknown>('/v1/auth/logout', { method: 'POST' });
  } catch (err) {
    revoked = false;
    error = err instanceof Error ? err.message : String(err);
  }
  await storage.removeItem(PREFS_CACHE_KEY);
  // Clears token, owner, profile and accounts; auth listeners return to sign-in.
  await apiClient.clearSession();
  try {
    await clearOfflineCache();
  } catch {
    // Best-effort cleanup of cached mail and queued sends on this device.
  }
  return { revoked, error };
}

// ============================================================================
// Feedback, support, export
// ============================================================================

export type FeedbackCategory = 'bug' | 'idea' | 'question' | 'other';

export async function sendFeedback(input: {
  message: string;
  category?: FeedbackCategory;
  rating?: number;
}): Promise<{ id: string }> {
  return apiClient.call<{ id: string }>('/v1/feedback', { method: 'POST', body: input });
}

export async function askSupport(message: string): Promise<string> {
  const res = await apiClient.call<{ reply?: string }>('/v1/support/chat', { method: 'POST', body: { message } });
  return res?.reply ?? '';
}

/** GET /v1/export -> JSON document with the user's data. */
export async function exportData(): Promise<unknown> {
  return apiClient.call<unknown>('/v1/export');
}

// ============================================================================
// Contacts and search
// ============================================================================

export interface ContactSuggestion {
  email: string;
  name?: string;
  lastContactedAt?: string;
  count?: number;
}

export async function searchContacts(q: string): Promise<ContactSuggestion[]> {
  const res = await apiClient.call<{ contacts?: ContactSuggestion[] }>('/v1/contacts', { params: { q } });
  return Array.isArray(res?.contacts) ? res.contacts : [];
}

export type SearchThread = Thread & { labels?: string[]; hasAttachments?: boolean };

export interface ThreadSearchParams {
  q?: string;
  from?: string;
  label?: string;
  unread?: boolean;
  hasAttachment?: boolean;
  folder?: string;
  limit?: number;
  offset?: number;
}

export async function searchThreads(params: ThreadSearchParams): Promise<SearchThread[]> {
  const res = await apiClient.call<{ threads?: SearchThread[] }>('/v1/mail/threads', {
    params: {
      q: params.q?.trim() || undefined,
      from: params.from?.trim() || undefined,
      label: params.label || undefined,
      unread: params.unread ? true : undefined,
      hasAttachments: params.hasAttachment ? true : undefined,
      folder: params.folder || undefined,
      limit: params.limit ?? 30,
      offset: params.offset ?? 0,
    },
  });
  return Array.isArray(res?.threads) ? res.threads : [];
}

// ============================================================================
// Push devices
// ============================================================================

export async function registerPushDevice(input: { token: string; platform: string }): Promise<void> {
  await apiClient.call<unknown>('/v1/push/devices', { method: 'POST', body: input });
}

export function errorText(err: unknown, fallback = 'Something went wrong.'): string {
  if (err instanceof Error && err.message) {
    if (/Network request failed|Failed to fetch|Aborted/i.test(err.message)) {
      return 'Can’t reach QuantMail. Check your connection and try again.';
    }
    return err.message;
  }
  return fallback;
}
