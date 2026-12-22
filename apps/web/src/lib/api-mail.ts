import {
  ApiError,
  getActiveAccountId,
  getOwnerId,
  request,
  type InboxFocus,
  type MailCategory,
  type MailFolder,
  type MailThreadSummary,
} from './api';

/* ------------------------------------------------------------------ */
/* Types (PARITY.md "Backend API contract")                            */
/* ------------------------------------------------------------------ */

export type LabelRuleField = 'from' | 'to' | 'subject' | 'body';
export type LabelRuleOp = 'contains' | 'equals' | 'domain';

export interface LabelRule {
  field: LabelRuleField;
  op: LabelRuleOp;
  value: string;
}

export interface Label {
  id: string;
  name: string;
  color: string;
  icon?: string;
  rules?: LabelRule[];
  /** Parent folder id for nested folders (depth <= 3). */
  parentId?: string | null;
  /** Shown under Favorites in the folder pane. */
  favorite?: boolean;
  createdAt: string;
}

export interface ThreadFilters {
  q?: string;
  folder?: MailFolder;
  label?: string;
  from?: string;
  unread?: boolean;
  hasAttachment?: boolean;
  /** Contract spelling (`hasAttachments=true`); sent alongside `hasAttachment`. */
  hasAttachments?: boolean;
  pinned?: boolean;
  mentions?: boolean;
  category?: MailCategory;
  focus?: InboxFocus;
  flaggedOnly?: boolean;
}

export type ViewGroupBy = 'none' | 'date' | 'sender' | 'label';
export type ViewSort = 'newest' | 'oldest';

export interface MailView {
  id: string;
  name: string;
  icon?: string;
  filters: ThreadFilters;
  groupBy?: ViewGroupBy;
  sort?: ViewSort;
  position: number;
}

export type MailThread = MailThreadSummary & {
  labels?: string[];
  hasAttachments?: boolean;
  pinned?: boolean;
  importance?: MailImportance;
};

export type MailImportance = 'low' | 'normal' | 'high';
export type MailDensity = 'roomy' | 'comfortable' | 'cozy' | 'compact';
export type ReadingPanePosition = 'right' | 'bottom' | 'off';
export type SwipeAction = 'archive' | 'delete' | 'flag' | 'read' | 'move' | 'snooze' | 'none';

export interface AutoReplyPrefs {
  enabled: boolean;
  start?: string;
  end?: string;
  internalMessage: string;
  externalMessage: string;
  externalAudience: 'none' | 'contacts' | 'all';
}

export interface CalendarPrefs {
  weekStart: number;
  workDays: number[];
  workStart: string;
  workEnd: string;
  defaultView: 'day' | 'workweek' | 'week' | 'month';
  timeZone?: string;
  /** Minutes: 15 | 30 | 45 | 60 | 90 | 120. */
  defaultDurationMinutes?: number;
  /** Minutes before start, or null for no reminder. */
  defaultReminderMinutes?: number | null;
  showDeclined?: boolean;
  deleteInviteAfterResponse?: boolean;
  showWeekNumbers?: boolean;
}

export interface SearchPrefs {
  includeDeleted: boolean;
  defaultScope: 'current' | 'all';
  saveHistory: boolean;
}

export type MoveFolder = 'INBOX' | 'ARCHIVE' | 'TRASH' | 'SPAM';
export type ReportReason = 'phishing' | 'spam' | 'other';

export type HoverActionKey = 'archive' | 'trash' | 'read' | 'snooze' | 'label' | 'flag';

export interface MailPrefs {
  theme?: 'system' | 'light' | 'dark';
  highContrast?: boolean;
  language?: string;
  hideSignatures?: boolean;
  sidebarHidden?: boolean;
  hoverActions?: string[];
  swipeActions?: { left: string | string[]; right: string | string[] };
  undoSendSeconds?: number;
  notifications?: {
    enabled: boolean;
    mode?: string;
    senders?: string[];
    sound?: boolean;
    focusedOnly?: boolean;
  };
  shortcuts?: Record<string, unknown> | boolean;
  density?: MailDensity;
  readingPane?: ReadingPanePosition;
  conversationView?: boolean;
  focusedInbox?: boolean;
  signature?: string;
  signatureEnabled?: boolean;
  autoReply?: AutoReplyPrefs;
  swipeLeft?: SwipeAction;
  swipeRight?: SwipeAction;
  dnd?: { enabled: boolean; until?: string };
  calendar?: CalendarPrefs;
  search?: SearchPrefs;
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

/* ------------------------------------------------------------------ */
/* Validation helpers (client-side boundary)                           */
/* ------------------------------------------------------------------ */

const MAX_NAME = 64;

function cleanName(name: string): string {
  const trimmed = name.replace(/\s+/g, ' ').trim();
  if (!trimmed) throw new Error('Name is required');
  if (trimmed.length > MAX_NAME) throw new Error(`Name must be ${MAX_NAME} characters or fewer`);
  return trimmed;
}

const id = (value: string) => encodeURIComponent(value);

/* ------------------------------------------------------------------ */
/* Threads                                                             */
/* ------------------------------------------------------------------ */

export interface ThreadSearchOptions extends ThreadFilters {
  limit?: number;
  offset?: number;
  accountId?: string;
  /** Folders to leave out of an all-folder search (e.g. TRASH and SPAM). */
  excludeFolders?: string[];
}

export function threadSearchParams(options: ThreadSearchOptions): URLSearchParams {
  const params = new URLSearchParams({ ownerId: getOwnerId() });
  const folder = options.folder ?? (options.label || options.q ? undefined : 'INBOX');
  if (folder) params.set('folder', folder);
  if (!folder && options.excludeFolders && options.excludeFolders.length > 0) {
    params.set('excludeFolders', options.excludeFolders.join(','));
  }
  if (options.q && options.q.trim()) params.set('q', options.q.trim());
  if (options.label) params.set('label', options.label);
  if (options.from && options.from.trim()) params.set('from', options.from.trim());
  if (options.unread) params.set('unread', 'true');
  if (options.hasAttachment || options.hasAttachments) {
    params.set('hasAttachment', 'true');
    params.set('hasAttachments', 'true');
  }
  if (options.pinned) params.set('pinned', 'true');
  if (options.mentions) params.set('mentions', 'true');
  if (options.category) params.set('category', options.category);
  if (options.focus) params.set('focus', options.focus);
  if (options.flaggedOnly) params.set('flaggedOnly', 'true');
  const accountId = options.accountId ?? getActiveAccountId();
  if (accountId) params.set('accountId', accountId);
  if (options.limit !== undefined) params.set('limit', String(Math.max(1, Math.min(500, options.limit))));
  if (options.offset !== undefined) params.set('offset', String(Math.max(0, options.offset)));
  return params;
}

export interface FocusCounts {
  all: number;
  focused: number;
  other: number;
}

function parseFocusCounts(raw: unknown): FocusCounts | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const all = Number(rec.all);
  const focused = Number(rec.focused);
  const other = Number(rec.other);
  if (![all, focused, other].every((value) => Number.isFinite(value) && value >= 0)) return undefined;
  return {
    all: Math.trunc(all),
    focused: Math.trunc(focused),
    other: Math.trunc(other),
  };
}

export interface ThreadSearchResponse {
  threads: MailThread[];
  total?: number;
  focusCounts?: FocusCounts;
}

/** Thread list plus the optional server-computed focus tab counts. */
export async function searchThreadsWithCounts(options: ThreadSearchOptions = {}): Promise<ThreadSearchResponse> {
  const data = await request<{ threads?: MailThread[]; total?: number; focusCounts?: unknown }>(
    `/v1/mail/threads?${threadSearchParams(options).toString()}`,
  );
  if (!Array.isArray(data?.threads)) throw new ApiError('Invalid thread list.', 502, 'INVALID_THREAD_LIST');
  const focusCounts = parseFocusCounts(data.focusCounts);
  return {
    threads: data.threads,
    ...(typeof data.total === 'number' && Number.isSafeInteger(data.total) && data.total >= 0 ? { total: data.total } : {}),
    ...(focusCounts ? { focusCounts } : {}),
  };
}

export async function searchThreads(options: ThreadSearchOptions = {}): Promise<MailThread[]> {
  const { threads } = await searchThreadsWithCounts(options);
  return threads;
}

export interface ThreadPage {
  threads: MailThread[];
  offset: number;
  limit: number;
  hasMore: boolean;
  /** Present when the server reports All / Focused / Other totals for the same filters. */
  focusCounts?: FocusCounts;
}

/** Paginated search: `hasMore` is true when the server filled the whole page. */
export async function searchThreadsPage(options: ThreadSearchOptions & { limit: number }): Promise<ThreadPage> {
  const offset = Math.max(0, options.offset ?? 0);
  const { threads, focusCounts, total } = await searchThreadsWithCounts({ ...options, offset });
  return {
    threads,
    offset,
    limit: options.limit,
    hasMore: total === undefined ? threads.length >= options.limit : offset + threads.length < total,
    ...(focusCounts ? { focusCounts } : {}),
  };
}

export async function patchThreadState(
  threadId: string,
  patch: { unread?: boolean; flagged?: boolean; pinned?: boolean },
): Promise<void> {
  await request(`/v1/mail/threads/${id(threadId)}`, {
    method: 'PATCH',
    body: { ownerId: getOwnerId(), ...patch },
  });
}

/** Sends `until` (spec) and `snoozeUntil` (legacy server field) so either contract is satisfied. */
export async function snoozeThreadUntil(threadId: string, until: string): Promise<void> {
  await request(`/v1/mail/threads/${id(threadId)}/snooze`, {
    method: 'POST',
    body: { ownerId: getOwnerId(), until, snoozeUntil: until },
  });
}

export async function moveThread(threadId: string, folder: MoveFolder): Promise<void> {
  await request(`/v1/mail/threads/${id(threadId)}/move`, {
    method: 'POST',
    body: { ownerId: getOwnerId(), folder },
  });
}

/** Permanently deletes a thread. The server only allows this from TRASH or SPAM (409 NOT_IN_TRASH). */
export async function deleteThreadPermanently(threadId: string): Promise<void> {
  await request(`/v1/mail/threads/${id(threadId)}`, { method: 'DELETE', ownerOverride: getOwnerId() });
}

export type EmptyableFolder = 'TRASH' | 'SPAM';

/** Permanently deletes every thread in Trash or Spam. Returns how many were removed. */
export async function emptyFolder(folder: EmptyableFolder): Promise<number> {
  const data = await request<{ deleted?: number }>(`/v1/mail/folders/${folder}/empty`, {
    method: 'POST',
    ownerOverride: getOwnerId(),
  });
  return typeof data?.deleted === 'number' ? data.deleted : 0;
}

export async function reportThread(threadId: string, reason: ReportReason, note?: string): Promise<void> {
  const body: Record<string, unknown> = { ownerId: getOwnerId(), reason };
  if (note && note.trim()) body.note = note.trim().slice(0, 1000);
  await request(`/v1/mail/threads/${id(threadId)}/report`, { method: 'POST', body });
}

export async function setThreadLabels(
  threadId: string,
  change: { add?: string[]; remove?: string[] },
): Promise<MailThread | null> {
  const data = await request<{ thread?: MailThread }>(`/v1/mail/threads/${id(threadId)}/labels`, {
    method: 'POST',
    body: { ownerId: getOwnerId(), add: change.add ?? [], remove: change.remove ?? [] },
  });
  return data?.thread ?? null;
}

/* ------------------------------------------------------------------ */
/* Labels                                                              */
/* ------------------------------------------------------------------ */

export async function listLabels(): Promise<Label[]> {
  const data = await request<{ labels?: Label[] }>('/v1/labels');
  return Array.isArray(data?.labels) ? data.labels : [];
}

export async function createLabel(input: {
  name: string;
  color?: string;
  icon?: string;
  rules?: LabelRule[];
}): Promise<Label> {
  const data = await request<{ label: Label }>('/v1/labels', {
    method: 'POST',
    body: { ...input, name: cleanName(input.name) },
  });
  return data.label;
}

export async function updateLabel(
  labelId: string,
  patch: Partial<Pick<Label, 'name' | 'color' | 'icon' | 'rules' | 'parentId' | 'favorite'>>,
): Promise<Label | null> {
  const body = { ...patch };
  if (body.name !== undefined) body.name = cleanName(body.name);
  const data = await request<{ label?: Label }>(`/v1/labels/${id(labelId)}`, { method: 'PATCH', body });
  return data?.label ?? null;
}

export async function deleteLabel(labelId: string): Promise<void> {
  await request(`/v1/labels/${id(labelId)}`, { method: 'DELETE' });
}

/* ------------------------------------------------------------------ */
/* Views                                                               */
/* ------------------------------------------------------------------ */

export async function listViews(): Promise<MailView[]> {
  const data = await request<{ views?: MailView[] }>('/v1/views');
  const views = Array.isArray(data?.views) ? data.views : [];
  return [...views].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

export async function createView(input: {
  name: string;
  icon?: string;
  filters: ThreadFilters;
  groupBy?: ViewGroupBy;
  sort?: ViewSort;
  position?: number;
}): Promise<MailView> {
  const data = await request<{ view: MailView }>('/v1/views', {
    method: 'POST',
    body: { ...input, name: cleanName(input.name) },
  });
  return data.view;
}

export async function updateView(
  viewId: string,
  patch: Partial<Omit<MailView, 'id'>>,
): Promise<MailView | null> {
  const body = { ...patch };
  if (body.name !== undefined) body.name = cleanName(body.name);
  const data = await request<{ view?: MailView }>(`/v1/views/${id(viewId)}`, { method: 'PATCH', body });
  return data?.view ?? null;
}

export async function deleteView(viewId: string): Promise<void> {
  await request(`/v1/views/${id(viewId)}`, { method: 'DELETE' });
}

/** Persist a new order by PATCHing `position` on every view whose index changed. */
export async function reorderViews(ordered: MailView[]): Promise<void> {
  await Promise.all(
    ordered.map((view, index) =>
      view.position === index ? Promise.resolve(null) : updateView(view.id, { position: index }),
    ),
  );
}

/* ------------------------------------------------------------------ */
/* Prefs                                                               */
/* ------------------------------------------------------------------ */

export async function getPrefs(): Promise<MailPrefs> {
  const data = await request<{ prefs?: MailPrefs }>('/v1/prefs');
  return data?.prefs && typeof data.prefs === 'object' ? data.prefs : {};
}

export async function putPrefs(prefs: Partial<MailPrefs>): Promise<MailPrefs> {
  const data = await request<{ prefs?: MailPrefs }>('/v1/prefs', { method: 'PUT', body: { prefs } });
  return data?.prefs ?? prefs;
}

/* ------------------------------------------------------------------ */
/* Announcements                                                       */
/* ------------------------------------------------------------------ */

export async function listAnnouncements(): Promise<Announcement[]> {
  const data = await request<{ announcements?: Announcement[] }>('/v1/announcements');
  return Array.isArray(data?.announcements) ? data.announcements : [];
}

export async function dismissAnnouncement(announcementId: string): Promise<void> {
  await request(`/v1/announcements/${id(announcementId)}/dismiss`, { method: 'POST' });
}

/* ------------------------------------------------------------------ */
/* Shared constants                                                    */
/* ------------------------------------------------------------------ */

export const DEFAULT_HOVER_ACTIONS: HoverActionKey[] = ['archive', 'trash', 'read', 'snooze'];

const HOVER_KEYS: readonly HoverActionKey[] = ['archive', 'trash', 'read', 'snooze', 'label', 'flag'];

export function resolveHoverActions(prefs: MailPrefs | null | undefined): HoverActionKey[] {
  const raw = prefs?.hoverActions;
  if (!Array.isArray(raw)) return DEFAULT_HOVER_ACTIONS;
  const picked = raw.filter((key): key is HoverActionKey => (HOVER_KEYS as readonly string[]).includes(key));
  return picked.length ? picked : DEFAULT_HOVER_ACTIONS;
}

/** Shortcuts are on unless prefs explicitly disable them. */
export function shortcutsEnabled(prefs: MailPrefs | null | undefined): boolean {
  const value = prefs?.shortcuts;
  if (value === false) return false;
  if (value && typeof value === 'object' && (value as { enabled?: unknown }).enabled === false) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* Error helpers                                                       */
/* ------------------------------------------------------------------ */

export function isNotFound(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404;
}

export function apiErrorMessage(err: unknown, action: string): string {
  if (err instanceof ApiError) {
    if (err.status === 404) return `${action} isn't available on this server yet`;
    if (err.status === 0 || err.code === 'NETWORK_ERROR') return `${action} failed: you appear to be offline`;
    return `${action} failed: ${err.message}`;
  }
  if (err instanceof Error && err.message) return `${action} failed: ${err.message}`;
  return `${action} failed`;
}

/** Label swatches map to theme tokens so they follow light/dark/high-contrast. */
export const LABEL_COLORS = ['accent', 'mox', 'ok', 'warn', 'danger', 'muted'] as const;
export type LabelColor = (typeof LABEL_COLORS)[number];

export function labelColorVar(color: string | undefined): string {
  const key = (LABEL_COLORS as readonly string[]).includes(color ?? '') ? color : 'accent';
  return key === 'muted' ? 'var(--muted)' : `var(--${key})`;
}

export function labelSoftVar(color: string | undefined): string {
  const key = (LABEL_COLORS as readonly string[]).includes(color ?? '') ? color : 'accent';
  return key === 'muted' ? 'var(--card-raised)' : `var(--${key}-soft)`;
}
