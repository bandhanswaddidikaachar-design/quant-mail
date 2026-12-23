/**
 * Pure helpers for the mobile inbox: persisted banner dismissals, batch triage decisions
 * (Star, Label, Move) and undo bookkeeping. No react-native imports, so the root vitest
 * suite can load this file directly (see tests/native-inbox-triage.test.ts).
 */

// ----------------------------------------------------------------------------
// Move targets
// ----------------------------------------------------------------------------

/** Same set as `MoveFolder` in api-mail.ts (POST /v1/mail/threads/:id/move). */
export type MoveTarget = 'INBOX' | 'ARCHIVE' | 'TRASH' | 'SPAM';

export const MOVE_TARGETS: readonly MoveTarget[] = ['INBOX', 'ARCHIVE', 'SPAM', 'TRASH'];

export function isMoveTarget(value: unknown): value is MoveTarget {
  return typeof value === 'string' && (MOVE_TARGETS as readonly string[]).includes(value);
}

/** Targets worth offering for a selection: every target except one all selected threads already sit in. */
export function moveTargets(folders: readonly string[]): MoveTarget[] {
  if (folders.length === 0) return [];
  return MOVE_TARGETS.filter((target) => !folders.every((folder) => folder === target));
}

export function moveTargetTitle(target: MoveTarget): string {
  switch (target) {
    case 'INBOX': return 'Inbox';
    case 'ARCHIVE': return 'Archive';
    case 'SPAM': return 'Spam';
    case 'TRASH': return 'Trash';
  }
}

// ----------------------------------------------------------------------------
// Wording
// ----------------------------------------------------------------------------

export function countNoun(count: number): string {
  return `${count} ${count === 1 ? 'conversation' : 'conversations'}`;
}

/** Accessibility label for a selection-bar control, for example "Archive 3 selected conversations". */
export function batchLabel(verb: string, count: number): string {
  return `${verb} ${count} selected ${count === 1 ? 'conversation' : 'conversations'}`;
}

export function moveNotice(count: number, target: MoveTarget): string {
  if (target === 'ARCHIVE') return `Archived ${countNoun(count)}`;
  return `Moved ${countNoun(count)} to ${moveTargetTitle(target)}`;
}

export function starNotice(starred: boolean, count: number): string {
  return starred ? `Starred ${countNoun(count)}` : `Removed star from ${countNoun(count)}`;
}

// ----------------------------------------------------------------------------
// Star
// ----------------------------------------------------------------------------

/** Star every selected thread unless all of them are already starred, in which case unstar them. */
export function shouldStarAll(threads: ReadonlyArray<{ flagged: boolean }>): boolean {
  if (threads.length === 0) return true;
  return !threads.every((thread) => thread.flagged);
}

// ----------------------------------------------------------------------------
// Undo
// ----------------------------------------------------------------------------

/**
 * One entry per selected thread that still exists, with the folder it sits in now.
 * Threads already in `target` are skipped so Undo never "restores" a no-op move.
 */
export function buildUndoItems<T extends { threadId: string; folder: string; snoozedUntil?: string | null }>(
  threads: readonly T[],
  ids: readonly string[],
  target?: string,
): Array<{ threadId: string; previousFolder: T['folder']; snoozedUntil?: string }> {
  const byId = new Map(threads.map((thread) => [thread.threadId, thread] as const));
  const items: Array<{ threadId: string; previousFolder: T['folder']; snoozedUntil?: string }> = [];
  for (const id of ids) {
    const thread = byId.get(id);
    if (!thread) continue;
    if (target !== undefined && thread.folder === target) continue;
    items.push({ threadId: id, previousFolder: thread.folder,
      ...(thread.folder === 'SNOOZED' && thread.snoozedUntil ? { snoozedUntil: thread.snoozedUntil } : {}),
    });
  }
  return items;
}

/** One synchronous guard for batch writes and Undo, so a double tap or an old Undo cannot overlap a new write. */
export interface MutationLock {
  readonly held: boolean;
  acquire(): boolean;
  release(): void;
}

export function createMutationLock(): MutationLock {
  let held = false;
  return {
    get held() { return held; },
    acquire() {
      if (held) return false;
      held = true;
      return true;
    },
    release() { held = false; },
  };
}

/** True when a new write touches a thread the visible Undo bar would move back. */
export function undoConflicts(
  bar: { items: ReadonlyArray<{ threadId: string }> } | null | undefined,
  ids: readonly string[],
): boolean {
  if (!bar || bar.items.length === 0) return false;
  const wanted = new Set(ids);
  return bar.items.some((item) => wanted.has(item.threadId));
}

/** Limit concurrent mailbox requests for Select all. Each worker returns its own outcome. */
export async function mapBatch<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, items.length) }, worker));
  return results;
}

// ----------------------------------------------------------------------------
// Labels (add or remove only, never replace)
// ----------------------------------------------------------------------------

export interface LabelRef {
  id: string;
  name: string;
}

export interface LabelChange {
  add?: string[];
  remove?: string[];
}

export type LabelState = 'all' | 'some' | 'none';

/** A thread may carry a label by id (apps) or by name (mail rules); the catalog entry matches either. */
export function hasLabel(applied: readonly string[], label: LabelRef): boolean {
  const id = label.id.toLowerCase();
  const name = label.name.toLowerCase();
  return applied.some((entry) => {
    const key = entry.toLowerCase();
    return key === id || key === name;
  });
}

/** How many of the selected threads carry the label. Empty selection is "none". */
export function labelState(selection: ReadonlyArray<readonly string[]>, label: LabelRef): LabelState {
  if (selection.length === 0) return 'none';
  const count = selection.filter((applied) => hasLabel(applied, label)).length;
  if (count === 0) return 'none';
  return count === selection.length ? 'all' : 'some';
}

/**
 * Tapping a label row: remove it when every selected thread has it, otherwise add it to all.
 * Never replaces the existing labels of a thread. Removal sends id and name because the
 * server stores whichever form was used when the label was applied.
 */
export function labelChange(state: LabelState, label: LabelRef): LabelChange {
  if (state === 'all') {
    const remove = label.name && label.name !== label.id ? [label.id, label.name] : [label.id];
    return { remove };
  }
  return { add: [label.id] };
}

/** Mirrors SmartInbox.setThreadLabels: remove wins over add, case-insensitive, no duplicates. */
export function applyLabelChange(current: readonly string[] | undefined, change: LabelChange): string[] {
  const removed = new Set((change.remove ?? []).map((entry) => entry.toLowerCase()));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of [...(current ?? []), ...(change.add ?? [])]) {
    const key = entry.toLowerCase();
    if (removed.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

export function labelChangeRemoves(change: LabelChange, key: string): boolean {
  const wanted = key.toLowerCase();
  return (change.remove ?? []).some((entry) => entry.toLowerCase() === wanted);
}

export function labelNotice(state: LabelState, name: string, count: number): string {
  return state === 'all'
    ? `Removed label "${name}" from ${countNoun(count)}`
    : `Added label "${name}" to ${countNoun(count)}`;
}

// ----------------------------------------------------------------------------
// Persisted dismissals
// ----------------------------------------------------------------------------

export const INBOX_DISMISSALS_KEY = 'quantmail.inbox.dismissals.v1';
/** A dismissed account notice comes back after this long if the account is still unhealthy. */
export const STATUS_DISMISS_MS = 24 * 60 * 60 * 1000;
const MAX_STATUS_ENTRIES = 20;

export interface InboxDismissals {
  /** The "Quick actions" tip. Dismissed once per device, permanently. */
  announcement: boolean;
  /** `${accountId}:${status}` to the epoch ms when the dismissal expires. */
  statuses: Record<string, number>;
}

export interface DismissalStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export function emptyDismissals(): InboxDismissals {
  return { announcement: false, statuses: {} };
}

function liveStatuses(statuses: Record<string, number>, now: number): Record<string, number> {
  const entries = Object.entries(statuses)
    .filter(([, expiresAt]) => typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > now)
    .sort((left, right) => right[1] - left[1])
    .slice(0, MAX_STATUS_ENTRIES);
  return Object.fromEntries(entries);
}

/** Never throws. Corrupt, mistyped or expired data falls back to "nothing dismissed". */
export function parseDismissals(raw: string | null | undefined, now: number): InboxDismissals {
  if (!raw) return emptyDismissals();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyDismissals();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyDismissals();
  const record = parsed as { announcement?: unknown; statuses?: unknown };
  const statuses =
    record.statuses && typeof record.statuses === 'object' && !Array.isArray(record.statuses)
      ? liveStatuses(record.statuses as Record<string, number>, now)
      : {};
  return { announcement: record.announcement === true, statuses };
}

export function dismissAnnouncement(current: InboxDismissals): InboxDismissals {
  return current.announcement ? current : { ...current, announcement: true };
}

export function dismissStatus(current: InboxDismissals, key: string, now: number): InboxDismissals {
  return { ...current, statuses: liveStatuses({ ...current.statuses, [key]: now + STATUS_DISMISS_MS }, now) };
}

/** Called when a sync learns the account needs reconnecting: the notice must be allowed to show again. */
export function forgetStatus(current: InboxDismissals, key: string): InboxDismissals {
  if (!Object.prototype.hasOwnProperty.call(current.statuses, key)) return current;
  const statuses = { ...current.statuses };
  delete statuses[key];
  return { ...current, statuses };
}

export function isStatusDismissed(current: InboxDismissals, key: string, now: number): boolean {
  if (!Object.prototype.hasOwnProperty.call(current.statuses, key)) return false;
  const expiresAt = current.statuses[key];
  return typeof expiresAt === 'number' && expiresAt > now;
}

/** Resolves to the stored dismissals, or to "nothing dismissed" when storage fails. Never rejects. */
export async function loadDismissals(store: DismissalStore, now: number = Date.now()): Promise<InboxDismissals> {
  try {
    return parseDismissals(await store.getItem(INBOX_DISMISSALS_KEY), now);
  } catch {
    return emptyDismissals();
  }
}

/** Resolves to false when the write failed. Never rejects. */
export async function saveDismissals(store: DismissalStore, value: InboxDismissals): Promise<boolean> {
  try {
    await store.setItem(INBOX_DISMISSALS_KEY, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

// ----------------------------------------------------------------------------
// Freshness caption ("Updated just now"), Apple Mail / Outlook header pattern
// ----------------------------------------------------------------------------

/** Short freshness text for the list header. Null until a load has succeeded. */
export function updatedCaption(lastLoadedAt: number | null, now: number): string | null {
  if (lastLoadedAt === null || !Number.isFinite(lastLoadedAt)) return null;
  const minutes = Math.floor(Math.max(0, now - lastLoadedAt) / 60_000);
  if (minutes < 1) return 'Updated just now';
  if (minutes < 60) return `Updated ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Updated ${hours} h ago`;
  return 'Updated over a day ago';
}

/** Spoken selection count, for the selection header's live region. */
export function selectionAnnouncement(count: number, total: number): string {
  const noun = count === 1 ? 'conversation' : 'conversations';
  return count === total && total > 1 ? `All ${count} ${noun} selected` : `${count} ${noun} selected`;
}

// ----------------------------------------------------------------------------
// Header title (follows the active chip, label, view or folder)
// ----------------------------------------------------------------------------

export type FolderKey = 'INBOX' | 'SENT' | 'DRAFTS' | 'SNOOZED' | 'SCHEDULED' | 'ARCHIVE' | 'SPAM' | 'TRASH';

export const FOLDER_TITLES: Record<FolderKey, string> = {
  INBOX: 'Inbox',
  SENT: 'Sent',
  DRAFTS: 'Drafts',
  SNOOZED: 'Snoozed',
  SCHEDULED: 'Scheduled',
  ARCHIVE: 'Archive',
  SPAM: 'Spam',
  TRASH: 'Trash',
};

export interface InboxTitleInput {
  viewName?: string | null;
  labelName?: string | null;
  viewFilter: 'ALL' | 'UNREAD' | 'STARRED';
  folder: string;
}

/**
 * One title for the header and the search placeholder, so they cannot drift.
 * Saved view wins over label, then the Unread/Starred chips, then the folder (Inbox, Drafts, Sent, ...).
 */
export function inboxTitle(input: InboxTitleInput): string {
  const view = input.viewName?.trim();
  if (view) return view;
  const label = input.labelName?.trim();
  if (label) return label;
  if (input.viewFilter === 'UNREAD') return 'Unread';
  if (input.viewFilter === 'STARRED') return 'Starred';
  return (FOLDER_TITLES as Record<string, string>)[input.folder] ?? 'Mail';
}

/** Placeholder for the bottom search pill, for example "Search drafts". */
export function searchPlaceholder(title: string): string {
  const name = title.trim();
  return name ? `Search ${name.toLowerCase()}` : 'Search mail';
}
