/**
 * Pure helpers for the mobile thread list and reader. No react-native imports,
 * so the root vitest suite can test them directly.
 */

export type DateGroup =
  | 'Pinned'
  | 'Today'
  | 'Yesterday'
  | 'This week'
  | 'Last week'
  | 'This month'
  | 'Last month'
  | 'Older';

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function startOfWeek(date: Date): Date {
  const day = startOfDay(date);
  day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
  return day;
}

/** Same buckets as the web list (apps/web/src/lib/date-groups.ts). */
export function dateGroupLabel(iso: string | undefined, now: Date = new Date()): DateGroup {
  const date = iso ? new Date(iso) : new Date(Number.NaN);
  if (Number.isNaN(date.getTime())) return 'Older';
  const today = startOfDay(now);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const thisWeek = startOfWeek(now);
  const lastWeek = new Date(thisWeek);
  lastWeek.setDate(thisWeek.getDate() - 7);
  const thisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const time = date.getTime();
  if (time >= today.getTime()) return 'Today';
  if (time >= yesterday.getTime()) return 'Yesterday';
  if (time >= thisWeek.getTime()) return 'This week';
  if (time >= lastWeek.getTime()) return 'Last week';
  if (time >= thisMonth.getTime()) return 'This month';
  if (time >= lastMonth.getTime()) return 'Last month';
  return 'Older';
}

export interface DateGroupable {
  lastMessageAt?: string;
  pinned?: boolean;
}

export type GroupedRow<T> = { kind: 'header'; key: string; label: DateGroup } | { kind: 'item'; item: T };

/** Interleaves header rows wherever the group changes. Keeps the input order. */
export function withDateHeaders<T extends DateGroupable>(
  items: readonly T[],
  keyOf: (item: T) => string,
  now: Date = new Date(),
): Array<GroupedRow<T>> {
  const out: Array<GroupedRow<T>> = [];
  let previous: DateGroup | null = null;
  for (const item of items) {
    const label: DateGroup = item.pinned ? 'Pinned' : dateGroupLabel(item.lastMessageAt, now);
    if (label !== previous) {
      out.push({ kind: 'header', key: `header:${label}:${keyOf(item)}`, label });
      previous = label;
    }
    out.push({ kind: 'item', item });
  }
  return out;
}

const SYSTEM_SENDER_RE = /^(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster)(?:[+.-][^@]*)?@/i;
const QUANTMAIL_SYSTEM_SENDERS = new Set(['founder@quantmail.in', 'no-reply@quantmail.in']);

type SenderLike = string | { address?: string | null } | null | undefined;

function senderAddress(sender: SenderLike): string {
  if (!sender) return '';
  if (typeof sender === 'string') {
    const angle = /<([^>]+)>/.exec(sender);
    return (angle?.[1] ?? sender).trim().toLowerCase();
  }
  return (sender.address ?? '').trim().toLowerCase();
}

/** Automated senders get no smart replies (same rule as the web reader). */
export function isSystemSender(sender: SenderLike): boolean {
  const address = senderAddress(sender);
  if (!address) return true;
  return SYSTEM_SENDER_RE.test(address) || QUANTMAIL_SYSTEM_SENDERS.has(address);
}

/** Cleans the `suggestions` array from POST /v1/mail/ai/assist (reply_suggestions). */
export function normalizeReplySuggestions(response: unknown, max = 3): string[] {
  const raw = (response as { suggestions?: unknown } | null | undefined)?.suggestions;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const text = entry.replace(/\s+/g, ' ').trim();
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

export type EmptyableFolder = 'TRASH' | 'SPAM';

export function emptyFolderPath(folder: EmptyableFolder): string {
  return `/v1/mail/folders/${folder}/empty`;
}
