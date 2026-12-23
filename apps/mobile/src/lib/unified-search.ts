/**
 * Pure rules for the native unified search (one pill, WhatsApp-style grouped results):
 * response normalisation for GET /v1/search, which groups to show, row targets, the
 * mail-filter row and the request key used to drop stale responses.
 * No React Native imports, so everything here is unit-tested under Vitest.
 */

/** Same minimum as the web suite search (apps/web/src/lib/api-search.ts SEARCH_MIN_CHARS). */
export const UNIFIED_MIN_CHARS = 2;
/** Per-group limit sent to /v1/search; matches the web SEARCH_GROUP_LIMIT. */
export const UNIFIED_GROUP_LIMIT = 5;
/** The route rejects longer queries (search-routes.ts MAX_QUERY_LENGTH). */
export const UNIFIED_MAX_QUERY = 200;
export const UNIFIED_DEBOUNCE_MS = 260;

export interface UnifiedMail {
  threadId: string;
  subject: string;
  primarySender: string;
  lastMessageAt: string;
  snippet?: string;
}

export interface UnifiedEvent {
  id: string;
  calendarId: string;
  title: string;
  start: string;
  end: string;
  location?: string;
}

export interface UnifiedPerson {
  id: string;
  displayName: string;
  emails: string[];
}

export interface UnifiedFile {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  updatedAt: string;
}

export interface UnifiedResults {
  query: string;
  mail: UnifiedMail[];
  events: UnifiedEvent[];
  people: UnifiedPerson[];
  files: UnifiedFile[];
}

export const EMPTY_UNIFIED: Readonly<UnifiedResults> = Object.freeze({ query: '', mail: [], events: [], people: [], files: [] });

export interface UnifiedSnapshot {
  q: string;
  results: UnifiedResults;
}

export interface UnifiedDisplay {
  results: UnifiedResults;
  loading: boolean;
  failed: boolean;
}

/**
 * Only hits (or a failure) stored for the exact current query are shown. While a new query
 * debounces or loads, results from the previous query are hidden immediately.
 */
export function unifiedDisplay(q: string | null, snapshot: UnifiedSnapshot, failedFor: string | null): UnifiedDisplay {
  const current = q !== null && snapshot.q === q;
  return {
    results: current ? snapshot.results : (EMPTY_UNIFIED as UnifiedResults),
    loading: q !== null && failedFor !== q && !current,
    failed: q !== null && failedFor === q,
  };
}

/** Trimmed query that may be sent, or null when it is too short to search. */
export function unifiedQuery(raw: string): string | null {
  const q = raw.trim().slice(0, UNIFIED_MAX_QUERY);
  return q.length >= UNIFIED_MIN_CHARS ? q : null;
}

export function unifiedParams(q: string): Record<string, string | number> {
  return { q, scope: 'all', limit: UNIFIED_GROUP_LIMIT };
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

/**
 * Normalises the /v1/search body. Mail threads are included so Mail results appear in
 * Calendar, People and Files (and are filtered out on Mail itself to avoid duplication).
 * Entries without an id are dropped because they cannot be opened.
 */
export function normalizeUnified(body: unknown, query: string): UnifiedResults {
  const data = record(body) ?? {};
  const mail: UnifiedMail[] = [];
  const seenThreads = new Set<string>();
  for (const raw of list(data.mail)) {
    const m = record(raw);
    if (!m) continue;
    const threadId = str(m.threadId).trim();
    if (!threadId || seenThreads.has(threadId)) continue;
    seenThreads.add(threadId);
    const subject = str(m.subject).trim() || '(No subject)';
    const primarySender = str(m.primarySender).trim();
    const lastMessageAt = str(m.lastMessageAt);
    const snippet = str(m.snippet).trim();
    mail.push({
      threadId,
      subject,
      primarySender,
      lastMessageAt,
      ...(snippet ? { snippet } : {}),
    });
    if (mail.length >= UNIFIED_GROUP_LIMIT) break;
  }
  const events: UnifiedEvent[] = [];
  for (const raw of list(data.events)) {
    const e = record(raw);
    if (!e || !str(e.id)) continue;
    events.push({
      id: str(e.id),
      calendarId: str(e.calendarId),
      title: str(e.title) || 'Untitled event',
      start: str(e.start),
      end: str(e.end),
      ...(str(e.location) ? { location: str(e.location) } : {}),
    });
  }
  const people: UnifiedPerson[] = [];
  for (const raw of list(data.people)) {
    const p = record(raw);
    if (!p || !str(p.id)) continue;
    const emails = list(p.emails)
      .map((entry) => (typeof entry === 'string' ? entry : str(record(entry)?.address)))
      .filter((entry) => entry.length > 0);
    people.push({ id: str(p.id), displayName: str(p.displayName) || emails[0] || 'Unnamed contact', emails });
  }
  const files: UnifiedFile[] = [];
  for (const raw of list(data.files)) {
    const f = record(raw);
    if (!f || !str(f.id)) continue;
    const size = typeof f.size === 'number' && Number.isFinite(f.size) && f.size >= 0 ? f.size : 0;
    files.push({ id: str(f.id), name: str(f.name) || 'Untitled file', size, mimeType: str(f.mimeType), updatedAt: str(f.updatedAt) });
  }
  return {
    query: typeof data.query === 'string' ? data.query : query,
    mail,
    events: events.slice(0, UNIFIED_GROUP_LIMIT),
    people: people.slice(0, UNIFIED_GROUP_LIMIT),
    files: files.slice(0, UNIFIED_GROUP_LIMIT),
  };
}

export type UnifiedGroupKey = 'mail' | 'people' | 'events' | 'files';

export const UNIFIED_GROUPS: ReadonlyArray<{ key: UnifiedGroupKey; title: string }> = [
  { key: 'mail', title: 'Mail' },
  { key: 'people', title: 'People' },
  { key: 'events', title: 'Events' },
  { key: 'files', title: 'Files' },
];

/** Groups with at least one hit, in display order. Empty groups are not shown at all. */
export function visibleGroups(results: UnifiedResults, ownGroup: UnifiedGroupKey = 'mail'): UnifiedGroupKey[] {
  return UNIFIED_GROUPS.filter((group) => group.key !== ownGroup && results[group.key].length > 0).map((group) => group.key);
}

/** Navigation target for a row; null means the row must not be tappable. */
export type UnifiedTarget =
  | { screen: 'ThreadDetail'; params: { threadId: string; subject: string } }
  | { screen: 'EventDetail'; params: { eventId: string; occurrenceStart?: string } }
  | { screen: 'ContactDetail'; params: { contactId: string } }
  | { screen: 'FileViewer'; params: { fileId: string; filename?: string; contentType?: string } };

export function mailTarget(mail: UnifiedMail): UnifiedTarget | null {
  if (!mail.threadId) return null;
  return { screen: 'ThreadDetail', params: { threadId: mail.threadId, subject: mail.subject } };
}

export function eventTarget(event: UnifiedEvent): UnifiedTarget | null {
  if (!event.id) return null;
  // /v1/search returns the occurrence id (`series:originalStart`), which EventDetail accepts
  // exactly like the calendar list does (CalendarScreen openEvent).
  return { screen: 'EventDetail', params: { eventId: event.id, ...(event.start ? { occurrenceStart: event.start } : {}) } };
}

export function personTarget(person: UnifiedPerson): UnifiedTarget | null {
  return person.id ? { screen: 'ContactDetail', params: { contactId: person.id } } : null;
}

export function fileTarget(file: UnifiedFile): UnifiedTarget | null {
  if (!file.id) return null;
  return {
    screen: 'FileViewer',
    params: { fileId: file.id, filename: file.name, ...(file.mimeType ? { contentType: file.mimeType } : {}) },
  };
}

/**
 * Extra mail filters offered under the pill while searching. Unread and Starred already exist
 * as Inbox chips (viewFilter), so only the Wave 63 filters that the chips lack are listed here.
 * Each maps to a /v1/mail/threads param the route already reads.
 */
export type MailSearchFilter = 'mentions' | 'pinned' | 'hasAttachment';

export const MAIL_SEARCH_FILTERS: ReadonlyArray<{ key: MailSearchFilter; label: string }> = [
  { key: 'mentions', label: 'Mentions me' },
  { key: 'pinned', label: 'Pinned' },
  { key: 'hasAttachment', label: 'Attachments' },
];

export type MailSearchFilters = Readonly<Record<MailSearchFilter, boolean>>;

export const NO_MAIL_FILTERS: MailSearchFilters = Object.freeze({
  mentions: false,
  pinned: false,
  hasAttachment: false,
});

export function toggleMailFilter(filters: MailSearchFilters, key: MailSearchFilter): MailSearchFilters {
  return { ...filters, [key]: !filters[key] };
}

export function activeMailFilterCount(filters: MailSearchFilters): number {
  return MAIL_SEARCH_FILTERS.filter((entry) => filters[entry.key]).length;
}

/** Extra query params for GET /v1/mail/threads (server.ts reads mentions, pinned, hasAttachments). */
export function mailFilterParams(filters: MailSearchFilters): Record<string, true> {
  const out: Record<string, true> = {};
  if (filters.mentions) out.mentions = true;
  if (filters.pinned) out.pinned = true;
  if (filters.hasAttachment) out.hasAttachments = true;
  return out;
}

/** What the area under the pill shows. */
export type UnifiedPanel = 'none' | 'recents' | 'results';

export function unifiedPanel(input: { focused: boolean; query: string; recentCount: number }): UnifiedPanel {
  if (unifiedQuery(input.query) !== null) return 'results';
  if (input.focused && input.query.trim() === '' && input.recentCount > 0) return 'recents';
  return 'none';
}

/** Compact size text for a file row, e.g. 512 B, 3.4 KB, 12 MB. */
export function sizeText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}

/** Spoken summary of the cross-app groups that are actually shown (the screen's own list is announced separately). */
export function unifiedSummary(results: UnifiedResults, ownGroup: UnifiedGroupKey = 'mail'): string {
  const parts: string[] = [];
  const add = (count: number, one: string, many: string) => {
    if (count > 0) parts.push(`${count} ${count === 1 ? one : many}`);
  };
  const keys = visibleGroups(results, ownGroup);
  for (const key of keys) {
    if (key === 'mail') add(results.mail.length, 'email', 'emails');
    else if (key === 'people') add(results.people.length, 'person', 'people');
    else if (key === 'events') add(results.events.length, 'event', 'events');
    else add(results.files.length, 'file', 'files');
  }
  return parts.length > 0 ? `Found ${parts.join(', ')} in other apps` : '';
}

/** Screens outside Mail that host the bottom search row. */
export type SearchModule = 'calendar' | 'people' | 'files';

export interface ModuleSearchConfig {
  placeholder: string;
  /** The single primary action shown at the right of the search row, or null for none. */
  action: { label: string } | null;
}

/**
 * One search entry and at most one FAB per screen. The labels are the ones the old floating
 * buttons used (common.tsx Fab), so screen readers announce the same action as before.
 */
export const MODULE_SEARCH: Readonly<Record<SearchModule, ModuleSearchConfig>> = Object.freeze({
  calendar: { placeholder: 'Search events', action: { label: 'New event' } },
  people: { placeholder: 'Search people', action: { label: 'New contact' } },
  files: { placeholder: 'Search files', action: null },
});

/**
 * Third argument for listEvents(start, end, q). A blank pill returns undefined, so the request is
 * exactly the one Calendar made before it had search; otherwise the trimmed text, capped like /v1/search.
 */
export function calendarSearchArg(raw: string): string | undefined {
  const q = raw.trim().slice(0, UNIFIED_MAX_QUERY);
  return q ? q : undefined;
}

/**
 * Query for listEvents while the debounce catches up. A blank or cleared current pill resolves
 * immediately to undefined so a stale debounced term is never used after clearing.
 */
export function calendarRequestQuery(current: string, debounced: string): string | undefined {
  return calendarSearchArg(current) === undefined ? undefined : calendarSearchArg(debounced);
}