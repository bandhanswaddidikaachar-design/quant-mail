import { randomUUID } from 'node:crypto';
import { isValidTimeZone, zonedParts, zonedToUtc } from './calendar-engine.js';
import type { QuantyChatSource } from './ai-mail-assistant.js';
import type { ThreadQueryFilters } from './smart-inbox.js';

export type QuantyIntent = 'today' | 'cleanup' | 'meeting' | 'reply-file';
export type QuantyThreadFilters = Pick<ThreadQueryFilters,
  'folder' | 'since' | 'before' | 'unread' | 'flaggedOnly' | 'flagged' | 'pinned' | 'category' | 'accountId' | 'limit' | 'offset'
>;

export interface QuantyThreadState {
  threadId: string;
  ownerId?: string;
  folder: string;
  unread: boolean;
  flagged: boolean;
  pinned?: boolean;
  category: string;
  lastMessageAt: string;
  subject: string;
  primarySender: string;
  accountIds: string[];
}

export interface QuantyOccurrence {
  id: string;
  calendarId: string;
  title: string;
  start: string;
  end: string;
  location?: string;
}

export interface QuantyContact {
  id: string;
  displayName: string;
  email?: string;
}

export interface QuantyFile {
  id: string;
  filename: string;
  kind: string;
  contentType: string;
  sizeBytes: number;
  threadId: string;
  hasContent: boolean;
}

/** All reads are owner-scoped. Keep state lookup and the ARCHIVE move synchronous, like SmartInboxEngine. */
export interface QuantyWorkspaceAdapter {
  listThreads(ownerId: string, filters: QuantyThreadFilters): QuantyThreadState[];
  countThreads(ownerId: string, filters: QuantyThreadFilters): number;
  listEvents(ownerId: string, range: { start: string; end: string }): QuantyOccurrence[];
  getThreadState(ownerId: string, threadId: string): QuantyThreadState | null;
  /** Return false or throw if the move failed. Never delete. */
  archiveThread(ownerId: string, threadId: string): boolean | void;
  searchContacts(ownerId: string, q: string, limit: number): QuantyContact[];
  searchFiles(ownerId: string, q: string, limit: number): QuantyFile[];
  getCalendarTimeZone(ownerId: string): string | null;
  ownsAccount(ownerId: string, accountId: string): boolean;
}

export interface QuantyBrief {
  timeZone: string;
  unread: number | null;
  flagged: number | null;
  meetings: number | null;
}

export interface QuantyCleanupCandidate {
  threadId: string;
  subject: string;
  sender: string;
  lastMessageAt: string;
}

interface CleanupSelection {
  approvalId: string;
  threadIds: string[];
}

export interface QuantyWorkspaceTools {
  today(ownerId: string, options?: { timeZone?: string; accountId?: string }): {
    brief: QuantyBrief; reply: string; sources: QuantyChatSource[];
  };
  cleanupPreview(ownerId: string, options?: { accountId?: string }): {
    approvalId: string; candidates: QuantyCleanupCandidate[]; reply: string;
  };
  cleanupArchive(ownerId: string, selection: CleanupSelection): { archived: string[]; skipped: string[] };
  findContacts(ownerId: string, query: string): QuantyContact[];
  findFiles(ownerId: string, query: string): QuantyFile[];
  ownsAccount(ownerId: string, accountId: string): boolean;
  threadInAccount(ownerId: string, threadId: string, accountId: string): boolean;
  detectIntent(text: string): QuantyIntent | null;
  resolveTimeZone(candidate?: string | null, preferenceTz?: string | null): string;
  localDayBounds(now: Date, timeZone: string): { start: string; end: string };
}

export class QuantyWorkspaceError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'QuantyWorkspaceError';
  }
}

export function isWorkspaceTimeZone(value: unknown): value is string {
  // Newer Intl versions also accept numeric UTC offsets. Only accept named zones.
  return typeof value === 'string' && /^[a-z]/i.test(value) && isValidTimeZone(value);
}

function resolveTimeZone(candidate?: string | null, preferenceTz?: string | null): string {
  if (isWorkspaceTimeZone(preferenceTz)) return preferenceTz;
  return isWorkspaceTimeZone(candidate) ? candidate : 'UTC';
}

function localDayBounds(now: Date, timeZone: string): { start: string; end: string } {
  const zone = resolveTimeZone(timeZone);
  const midnight = { ...zonedParts(now.getTime(), zone), hour: 0, minute: 0, second: 0 };
  // zonedToUtc uses Date.UTC to normalize calendar overflow, including month/year boundaries.
  return {
    start: new Date(zonedToUtc(midnight, zone)).toISOString(),
    end: new Date(zonedToUtc({ ...midnight, day: midnight.day + 1 }, zone)).toISOString(),
  };
}

function detectIntent(text: string): QuantyIntent | null {
  const s = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const reply = /\b(?:reply|respond|jawab|javaab)\b/.test(s);
  const attachment = /\b(?:attach(?:ed|ing|ments?)?|files?|lagao|jodo)\b|\bwith (?:the |an? |latest )*(?:invoice|report|document|pdf)\b|\.(?:pdf|docx?|xlsx?|pptx?|csv|zip)\b/.test(s);
  if (reply && attachment) return 'reply-file';

  const cleanMail = /\b(?:clean(?:[ -]?up)?|declutter|tidy(?: up)?|archive|saaf|saf) (?:my |the |mera |all |old |read )*(?:inbox|promotions?|promos?|promotional (?:e?mails?|threads?)|newsletters?)\b/;
  const mailClean = /\b(?:inbox|promotions?|promos?|newsletters?) (?:ko )?(?:clean(?:[ -]?up)?|saaf|saf|archive|declutter)\b/;
  if (cleanMail.test(s) || mailClean.test(s)) return 'cleanup';

  const schedule = /\b(?:schedule|book|set ?up|organize|arrange|plan|create|fix|add)\b.{0,80}\b(?:meet(?:ing)?|call|appointment|invite)\b/;
  const arrange = /\b(?:meeting|call|appointment) (?:(?:schedule|book|set|fix|arrange|plan|create) (?:karo|kar do|kijiye)|rakho|banao|lagao)\b/;
  if (schedule.test(s) || arrange.test(s) || /\b(?:let['’]s meet|meet with)\b/.test(s)) return 'meeting';

  const agenda = /\b(?:pending|on my plate|agenda|brief(?:ing)?|schedule|priorities|tasks?|to[ -]?do|follow[ -]?ups?|unread|flagged|meetings|calendar|kya (?:hai|karna)|what(?:['’]s| is) (?:due|next|left|on|happening)|what (?:do i|should i) (?:need to )?do)\b/;
  if (/^(?:today|aaj|daily brief(?:ing)?)[?!.]*$/.test(s) || (/\b(?:today|aaj)\b/.test(s) && agenda.test(s))) return 'today';
  return null;
}

const SAMPLE_LIMIT = 5;
const PREVIEW_LIMIT = 25;
const APPROVAL_TTL_MS = 10 * 60_000;
const MAX_APPROVALS = 512;
const MAX_PER_OWNER = 16;

interface Approval {
  ownerId: string;
  accountId?: string;
  expiresAt: number;
  timestamps: Map<string, string>;
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 256 && id === id.trim();
}

export function isCleanupSelection(value: { approvalId?: unknown; threadIds?: unknown }): value is CleanupSelection {
  const { approvalId, threadIds } = value;
  return validId(approvalId) && Array.isArray(threadIds) && threadIds.length > 0 && threadIds.length <= 100 &&
    threadIds.every(validId) && new Set(threadIds).size === threadIds.length;
}

function inScope(row: QuantyThreadState, ownerId: string, accountId?: string): boolean {
  return (row.ownerId === undefined || row.ownerId === ownerId) && (!accountId || row.accountIds.includes(accountId));
}

function eligible(row: QuantyThreadState, ownerId: string, accountId?: string): boolean {
  return inScope(row, ownerId, accountId) && row.folder === 'INBOX' && row.category === 'PROMOTIONS' &&
    row.unread === false && row.flagged === false && row.pinned === false && validId(row.threadId) &&
    Number.isFinite(Date.parse(row.lastMessageAt));
}

function readOrNull<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

interface BriefSection {
  total: number;
  sample: QuantyChatSource[];
}

function briefResponse(timeZone: string, unread: BriefSection | null, flagged: BriefSection | null, meetings: BriefSection | null) {
  const lines = [`Today (${timeZone})`];
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' });
  const sections = [
    ['Unread inbox threads received today', unread],
    ['Flagged inbox follow-ups (all dates)', flagged],
    ['Remaining calendar events (including ongoing)', meetings],
  ] as const;
  for (const [label, section] of sections) {
    if (!section) {
      lines.push(`${label}: unavailable.`);
      continue;
    }
    lines.push(`${label}: showing ${section.sample.length} of ${section.total}.`);
    for (const item of section.sample) {
      const time = item.start ? `${clock.format(new Date(item.start))} — ` : '';
      lines.push(`- ${time}${item.title.replace(/\s+/g, ' ').slice(0, 160)}`);
    }
  }
  // Rotate through sections so a busy inbox can't crowd calendar links out of the six citations.
  const sources = new Map<string, QuantyChatSource>();
  for (let i = 0; i < SAMPLE_LIMIT; i++) {
    for (const [, section] of sections) {
      const item = section?.sample[i];
      if (!item || sources.size >= 6) continue;
      const key = `${item.kind}:${item.id}`;
      if (!sources.has(key)) sources.set(key, item);
    }
  }
  return {
    brief: { timeZone, unread: unread?.total ?? null, flagged: flagged?.total ?? null, meetings: meetings?.total ?? null },
    reply: lines.join('\n'),
    sources: [...sources.values()],
  };
}

/** Create once per server, not per request: previews and commits share this bounded store. */
export function createQuantyWorkspaceTools(
  adapter: QuantyWorkspaceAdapter,
  options: { now?: () => Date } = {},
): QuantyWorkspaceTools {
  const now = options.now ?? (() => new Date());
  const approvals = new Map<string, Approval>();
  const ownsAccount = (ownerId: string, accountId: string): boolean =>
    !!ownerId.trim() && validId(accountId) && adapter.ownsAccount(ownerId, accountId) === true;

  function inboxScope(ownerId: string, accountId?: string): QuantyThreadFilters {
    // The underlying inbox treats a blank owner filter as unscoped.
    if (!ownerId.trim()) throw new QuantyWorkspaceError(401, 'UNAUTHORIZED', 'Sign in required');
    if (accountId !== undefined && !ownsAccount(ownerId, accountId)) {
      throw new QuantyWorkspaceError(400, 'INVALID_ACCOUNT_ID', 'Invalid accountId');
    }
    return { folder: 'INBOX', ...(accountId ? { accountId } : {}) };
  }

  function issueApproval(ownerId: string, accountId: string | undefined, timestamps: Map<string, string>): string {
    const at = now().getTime();
    const own: string[] = [];
    for (const [id, approval] of approvals) {
      if (approval.expiresAt <= at) approvals.delete(id);
      else if (approval.ownerId === ownerId) own.push(id);
    }
    if (own.length >= MAX_PER_OWNER) approvals.delete(own[0]!);
    if (approvals.size >= MAX_APPROVALS) approvals.delete(approvals.keys().next().value!);
    const id = randomUUID();
    approvals.set(id, { ownerId, accountId, expiresAt: at + APPROVAL_TTL_MS, timestamps });
    return id;
  }

  return {
    detectIntent,
    resolveTimeZone,
    localDayBounds,
    ownsAccount,
    threadInAccount(ownerId, threadId, accountId) {
      if (!ownerId.trim() || !validId(accountId)) return false;
      const row = adapter.getThreadState(ownerId, threadId);
      return row !== null && row.threadId === threadId && inScope(row, ownerId, accountId);
    },
    today(ownerId, { timeZone: candidate, accountId } = {}) {
      const scope = inboxScope(ownerId, accountId);
      const timeZone = resolveTimeZone(candidate, readOrNull(() => adapter.getCalendarTimeZone(ownerId)));
      const at = now();
      const { start, end } = localDayBounds(at, timeZone);
      const mail = (filters: QuantyThreadFilters) => readOrNull<BriefSection>(() => {
        const total = adapter.countThreads(ownerId, filters);
        const rows = total === 0 ? [] : adapter.listThreads(ownerId, { ...filters, limit: SAMPLE_LIMIT });
        const sample = rows.filter((t) => inScope(t, ownerId, accountId)).slice(0, SAMPLE_LIMIT)
          .map((t): QuantyChatSource => ({ kind: 'thread', id: t.threadId, title: t.subject, subtitle: t.primarySender }));
        return { total, sample };
      });
      const unread = mail({ ...scope, unread: true, since: start, before: end });
      const flagged = mail({ ...scope, flaggedOnly: true });
      const meetings = readOrNull<BriefSection>(() => {
        const rows = adapter.listEvents(ownerId, { start: at.toISOString(), end })
          .filter((e) => Date.parse(e.start) < Date.parse(end) && Date.parse(e.end) > at.getTime())
          .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
        const sample = rows.slice(0, SAMPLE_LIMIT).map((e): QuantyChatSource => ({
          kind: 'event', id: e.id, title: e.title, start: e.start, calendarId: e.calendarId,
        }));
        return { total: rows.length, sample };
      });
      return briefResponse(timeZone, unread, flagged, meetings);
    },
    cleanupPreview(ownerId, { accountId } = {}) {
      const rows = adapter.listThreads(ownerId, {
        ...inboxScope(ownerId, accountId), category: 'PROMOTIONS', unread: false, flagged: false, pinned: false, limit: PREVIEW_LIMIT,
      }).filter((t) => eligible(t, ownerId, accountId)).sort((a, b) => Date.parse(b.lastMessageAt) - Date.parse(a.lastMessageAt));
      const candidates: QuantyCleanupCandidate[] = [];
      const timestamps = new Map<string, string>();
      for (const t of rows) {
        if (timestamps.has(t.threadId)) continue;
        timestamps.set(t.threadId, t.lastMessageAt);
        candidates.push({ threadId: t.threadId, subject: t.subject, sender: t.primarySender, lastMessageAt: t.lastMessageAt });
        if (candidates.length === PREVIEW_LIMIT) break;
      }
      const reply = candidates.length
        ? `Showing ${candidates.length} read, unflagged, unpinned promotions. Select which to archive and confirm within 10 minutes. Nothing has been moved.`
        : 'I found no eligible promotions to archive. Nothing has been moved.';
      return { approvalId: issueApproval(ownerId, accountId, timestamps), candidates, reply };
    },
    cleanupArchive(ownerId, selection) {
      if (!isCleanupSelection(selection)) {
        throw new QuantyWorkspaceError(400, 'INVALID_SELECTION', 'Provide an approvalId and 1 to 100 distinct thread IDs');
      }
      const { approvalId, threadIds } = selection;
      const approval = approvals.get(approvalId);
      if (!approval || approval.ownerId !== ownerId) {
        throw new QuantyWorkspaceError(404, 'INVALID_APPROVAL', 'Cleanup approval not found or already used');
      }
      if (approval.expiresAt <= now().getTime()) {
        approvals.delete(approvalId);
        throw new QuantyWorkspaceError(410, 'APPROVAL_EXPIRED', 'Cleanup approval expired');
      }
      if (threadIds.some((id) => !approval.timestamps.has(id))) {
        throw new QuantyWorkspaceError(400, 'INVALID_SELECTION', 'Select only threads from this preview');
      }
      // Validate the entire selection before any move, then consume before calling back into the adapter.
      approvals.delete(approvalId);
      const archived: string[] = [];
      const skipped: string[] = [];
      const { accountId } = approval;
      const accountValid = !accountId || ownsAccount(ownerId, accountId);
      for (const id of threadIds) {
        const moved = accountValid && readOrNull(() => {
          const row = adapter.getThreadState(ownerId, id);
          if (!row || row.threadId !== id || !eligible(row, ownerId, accountId) ||
              row.lastMessageAt !== approval.timestamps.get(id)) return false;
          return adapter.archiveThread(ownerId, id) !== false;
        });
        (moved ? archived : skipped).push(id);
      }
      return { archived, skipped };
    },
    findContacts(ownerId, query) {
      const q = query.trim().slice(0, 160);
      return q && ownerId.trim() ? adapter.searchContacts(ownerId, q, 6).slice(0, 6) : [];
    },
    findFiles(ownerId, query) {
      const q = query.trim().slice(0, 160);
      return q && ownerId.trim() ? adapter.searchFiles(ownerId, q, 6).slice(0, 6) : [];
    },
  };
}
