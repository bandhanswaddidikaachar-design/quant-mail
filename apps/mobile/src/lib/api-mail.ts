import { apiClient } from './api-client';
import { emptyFolderPath, normalizeReplySuggestions, type EmptyableFolder } from './thread-groups';
import type { Account, Folder, Thread } from '../types';

export interface LabelRule {
  field: 'from' | 'to' | 'subject' | 'body';
  op: 'contains' | 'equals' | 'domain';
  value: string;
}

export interface MailLabel {
  id: string;
  name: string;
  color: string;
  icon?: string;
  rules?: LabelRule[];
  createdAt?: string;
}

export interface ThreadFilters {
  q?: string;
  folder?: Folder;
  label?: string;
  from?: string;
  unread?: boolean;
  hasAttachment?: boolean;
}

export type ViewGroupBy = 'none' | 'date' | 'sender' | 'label';

export interface MailView {
  id: string;
  name: string;
  icon?: string;
  filters: ThreadFilters;
  groupBy?: ViewGroupBy;
  sort?: 'newest' | 'oldest';
  position: number;
}

export type MoveFolder = 'INBOX' | 'ARCHIVE' | 'TRASH' | 'SPAM';
export type ReportReason = 'phishing' | 'spam' | 'other';

export interface MailPrefs {
  theme?: 'system' | 'light' | 'dark';
  highContrast?: boolean;
  language?: string;
  hideSignatures?: boolean;
  sidebarHidden?: boolean;
  hoverActions?: string[];
  swipeActions?: { left?: string | string[]; right?: string | string[] };
  undoSendSeconds?: number;
  [key: string]: unknown;
}

export interface Announcement {
  id: string;
  title?: string;
  body?: string;
  message?: string;
  ctaLabel?: string;
  ctaUrl?: string;
  createdAt?: string;
}

export interface LabeledThread extends Thread {
  labels?: string[];
  hasAttachments?: boolean;
}

export interface ThreadListQuery extends ThreadFilters {
  accountId?: string;
  category?: string;
  focus?: string;
  /** Threads that mention the signed-in user (server matches handle or address in bodies). */
  mentions?: boolean;
  pinned?: boolean;
  /** Starred only (the route's flaggedOnly). */
  flaggedOnly?: boolean;
  limit?: number;
  offset?: number;
}

type Params = Record<string, string | number | boolean | undefined>;

function path(segment: string): string {
  return encodeURIComponent(segment);
}

export async function listThreads(query: ThreadListQuery): Promise<LabeledThread[]> {
  const params: Params = {
    accountId: query.accountId,
    folder: query.folder,
    category: query.category,
    focus: query.focus,
    q: query.q && query.q.trim() ? query.q.trim() : undefined,
    label: query.label,
    from: query.from && query.from.trim() ? query.from.trim() : undefined,
    unread: query.unread ? true : undefined,
    hasAttachments: query.hasAttachment ? true : undefined,
    mentions: query.mentions ? true : undefined,
    pinned: query.pinned ? true : undefined,
    flaggedOnly: query.flaggedOnly ? true : undefined,
    limit: query.limit ?? 50,
    offset: query.offset ?? 0,
  };
  const res = await apiClient.call<{ threads?: LabeledThread[] }>('/v1/mail/threads', { params });
  return res?.threads ?? [];
}

export async function listLabels(): Promise<MailLabel[]> {
  const res = await apiClient.call<{ labels?: MailLabel[] }>('/v1/labels');
  return res?.labels ?? [];
}

export async function createLabel(input: {
  name: string;
  color?: string;
  icon?: string;
  rules?: LabelRule[];
}): Promise<MailLabel> {
  const res = await apiClient.call<{ label: MailLabel }>('/v1/labels', { method: 'POST', body: input });
  return res.label;
}

export async function setThreadLabels(
  threadId: string,
  change: { add?: string[]; remove?: string[] },
): Promise<LabeledThread> {
  const res = await apiClient.call<{ thread: LabeledThread }>(`/v1/mail/threads/${path(threadId)}/labels`, {
    method: 'POST',
    body: change,
  });
  return res.thread;
}

export async function listViews(): Promise<MailView[]> {
  const res = await apiClient.call<{ views?: MailView[] }>('/v1/views');
  const views = res?.views ?? [];
  return [...views].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

export async function createView(input: {
  name: string;
  icon?: string;
  filters: ThreadFilters;
  groupBy?: ViewGroupBy;
  sort?: 'newest' | 'oldest';
  position?: number;
}): Promise<MailView> {
  const res = await apiClient.call<{ view: MailView }>('/v1/views', { method: 'POST', body: input });
  return res.view;
}

export async function moveThread(threadId: string, folder: MoveFolder): Promise<LabeledThread | undefined> {
  const res = await apiClient.call<{ thread?: LabeledThread } | undefined>(
    `/v1/mail/threads/${path(threadId)}/move`,
    { method: 'POST', body: { folder } },
  );
  return res?.thread;
}

/** POST /v1/mail/folders/:folder/empty. Permanently deletes Trash or Spam; returns the count. */
export async function emptyFolder(folder: EmptyableFolder): Promise<number> {
  const res = await apiClient.call<{ deleted?: number } | undefined>(emptyFolderPath(folder), { method: 'POST' });
  return typeof res?.deleted === 'number' ? res.deleted : 0;
}

/** POST /v1/mail/ai/assist with action reply_suggestions. Returns up to 3 short replies. */
export async function aiReplySuggestions(threadId: string): Promise<string[]> {
  const res = await apiClient.call<unknown>('/v1/mail/ai/assist', {
    method: 'POST',
    body: { action: 'reply_suggestions', threadId },
  });
  return normalizeReplySuggestions(res);
}

export async function patchThread(
  threadId: string,
  patch: { unread?: boolean; flagged?: boolean; pinned?: boolean },
): Promise<LabeledThread> {
  const res = await apiClient.call<{ thread: LabeledThread }>(`/v1/mail/threads/${path(threadId)}`, {
    method: 'PATCH',
    body: patch,
  });
  return res.thread;
}

export async function snoozeThread(threadId: string, until: string): Promise<LabeledThread | undefined> {
  const res = await apiClient.call<{ thread?: LabeledThread } | undefined>(
    `/v1/mail/threads/${path(threadId)}/snooze`,
    { method: 'POST', body: { until, snoozeUntil: until } },
  );
  return res?.thread;
}

export async function reportThread(threadId: string, reason: ReportReason, note?: string): Promise<void> {
  await apiClient.call<unknown>(`/v1/mail/threads/${path(threadId)}/report`, {
    method: 'POST',
    body: note ? { reason, note } : { reason },
  });
}

export async function blockSender(address: string): Promise<void> {
  await apiClient.call<unknown>('/v1/blocked-senders', { method: 'POST', body: { address } });
}

export async function unblockSender(address: string): Promise<void> {
  await apiClient.call<unknown>(`/v1/blocked-senders/${path(address)}`, { method: 'DELETE' });
}

export async function getPrefs(): Promise<MailPrefs> {
  const res = await apiClient.call<{ prefs?: MailPrefs }>('/v1/prefs');
  return res?.prefs ?? {};
}

export async function listAnnouncements(): Promise<Announcement[]> {
  const res = await apiClient.call<{ announcements?: Announcement[] }>('/v1/announcements');
  return res?.announcements ?? [];
}

export async function dismissAnnouncement(id: string): Promise<void> {
  await apiClient.call<unknown>(`/v1/announcements/${path(id)}/dismiss`, { method: 'POST' });
}

export async function listAccounts(): Promise<Account[]> {
  return apiClient.getAccounts();
}

export function announcementText(item: Announcement): string {
  return item.body ?? item.message ?? '';
}

const SIGNATURE_MARKERS = [/^-- ?$/, /^Sent from my /i, /^Get Outlook for /i];

export function stripSignature(text: string): string {
  if (!text) return text;
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trimEnd();
    if (SIGNATURE_MARKERS.some((marker) => marker.test(line))) {
      return lines.slice(0, index).join('\n').trimEnd();
    }
  }
  return text;
}

export function stripHtmlSignature(html: string): string {
  if (!html) return html;
  const patterns = [
    /<div[^>]*class=["'][^"']*gmail_signature[^"']*["'][\s\S]*$/i,
    /<div[^>]*id=["']?Signature["']?[\s\S]*$/i,
    /(<br\s*\/?>|\n)--\s?(<br\s*\/?>|\n)[\s\S]*$/i,
  ];
  for (const pattern of patterns) {
    if (pattern.test(html)) return html.replace(pattern, '');
  }
  return html;
}
