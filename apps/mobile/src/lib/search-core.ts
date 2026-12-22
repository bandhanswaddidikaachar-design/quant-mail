/**
 * Pure search rules for the native SearchScreen: filter pills, request params,
 * people de-duplication, recent-search history and the spoken result summary.
 * No React Native imports, so everything here is unit-tested under Vitest.
 */

export type SearchFilterKey = 'unread' | 'flagged' | 'pinned' | 'hasAttachment' | 'mentions';

export interface SearchFilters {
  unread: boolean;
  flagged: boolean;
  pinned: boolean;
  hasAttachment: boolean;
  mentions: boolean;
}

export const EMPTY_FILTERS: Readonly<SearchFilters> = Object.freeze({
  unread: false,
  flagged: false,
  pinned: false,
  hasAttachment: false,
  mentions: false,
});

/** Pill order in the horizontal filter row. Labels are short so the row scrolls, not wraps. */
export const SEARCH_FILTER_PILLS: ReadonlyArray<{ key: SearchFilterKey; label: string }> = [
  { key: 'unread', label: 'Unread' },
  { key: 'flagged', label: 'Flagged' },
  { key: 'hasAttachment', label: 'Attachments' },
  { key: 'mentions', label: 'Mentions me' },
  { key: 'pinned', label: 'Pinned' },
];

export function hasActiveFilter(filters: SearchFilters): boolean {
  return (
    filters.unread ||
    filters.flagged ||
    filters.pinned ||
    filters.hasAttachment ||
    filters.mentions
  );
}

export function toggleFilter(filters: SearchFilters, key: SearchFilterKey): SearchFilters {
  return { ...filters, [key]: !filters[key] };
}

/** Stable identity of a search, used to tell a refresh of the same search from a new one. */
export function searchKey(query: string, filters: SearchFilters): string {
  return JSON.stringify([
    query.trim(),
    filters.unread,
    filters.flagged,
    filters.pinned,
    filters.hasAttachment,
    filters.mentions,
  ]);
}

export type SearchParams = Record<string, string | number | boolean | undefined>;

/**
 * Query string for GET /v1/mail/threads. Every key is one the route already reads
 * (server.ts: q, unread, hasAttachments, flaggedOnly, pinned, mentions, limit, offset);
 * inactive filters are left out rather than sent as false. `from` is deliberately not sent:
 * the client type has it, but the /v1/mail/threads route never reads it, so it would be ignored.
 * Choosing a person searches their address as `q`, which the server matches against senders.
 */
export function buildSearchParams(query: string, filters: SearchFilters, limit: number, offset = 0): SearchParams {
  const q = query.trim();
  return {
    q: q || undefined,
    unread: filters.unread ? true : undefined,
    hasAttachments: filters.hasAttachment ? true : undefined,
    flaggedOnly: filters.flagged ? true : undefined,
    pinned: filters.pinned ? true : undefined,
    mentions: filters.mentions ? true : undefined,
    limit,
    offset,
  };
}

export interface PersonCandidate {
  email: string;
  name?: string;
  count?: number;
}

/** Splits "Ada Lovelace <ada@example.com>" into name and address; a bare address keeps no name. */
export function parseParticipant(value: string): PersonCandidate | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const angle = /^(.*)<([^<>\s]+@[^<>\s]+)>\s*$/.exec(trimmed);
  if (angle) {
    const name = (angle[1] ?? '').replace(/["']/g, '').trim();
    const email = (angle[2] ?? '').trim();
    return name ? { email, name } : { email };
  }
  return trimmed.includes('@') ? { email: trimmed } : null;
}

/** People shown in the avatar row: one per address (case-insensitive), first name seen wins, capped. */
export function dedupePeople(people: readonly PersonCandidate[], max: number): PersonCandidate[] {
  const seen = new Map<string, PersonCandidate>();
  for (const person of people) {
    const key = person.email.trim().toLowerCase();
    if (!key) continue;
    const prior = seen.get(key);
    if (!prior) seen.set(key, { ...person, email: person.email.trim() });
    else if (!prior.name && person.name) seen.set(key, { ...prior, name: person.name });
    if (seen.size >= max && !prior) break;
  }
  return Array.from(seen.values()).slice(0, max);
}

/** Senders from the result threads whose name or address contains the query, most frequent first. */
export function peopleFromParticipants(participantLists: ReadonlyArray<readonly string[] | undefined>, query: string, max: number): PersonCandidate[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const counts = new Map<string, PersonCandidate & { count: number }>();
  for (const list of participantLists) {
    for (const raw of list ?? []) {
      const person = parseParticipant(raw);
      if (!person) continue;
      const haystack = `${person.name ?? ''} ${person.email}`.toLowerCase();
      if (!haystack.includes(needle)) continue;
      const key = person.email.toLowerCase();
      const prior = counts.get(key);
      counts.set(key, {
        email: prior?.email ?? person.email,
        ...(prior?.name ?? person.name ? { name: prior?.name ?? person.name } : {}),
        count: (prior?.count ?? 0) + 1,
      });
    }
  }
  return Array.from(counts.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, max);
}

/** Short label under an avatar: the first name, else the address local part. */
export function personShortLabel(person: PersonCandidate): string {
  const name = person.name?.trim();
  if (name) return name.split(/\s+/)[0] ?? name;
  const local = person.email.split('@')[0] ?? person.email;
  return local || person.email;
}

export const RECENTS_MAX = 8;

export function parseRecents(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .map((value) => value.trim())
      .slice(0, RECENTS_MAX);
  } catch {
    return [];
  }
}

/** Newest first, case-insensitive de-duplication, capped. Blank terms change nothing. */
export function addRecent(recents: readonly string[], term: string, max = RECENTS_MAX): string[] {
  const value = term.trim();
  if (!value) return [...recents];
  const lower = value.toLowerCase();
  return [value, ...recents.filter((entry) => entry.toLowerCase() !== lower)].slice(0, max);
}

export function removeRecent(recents: readonly string[], term: string): string[] {
  const lower = term.trim().toLowerCase();
  return recents.filter((entry) => entry.toLowerCase() !== lower);
}

/** Polite screen-reader summary after a search settles. */
export function resultSummary(threadCount: number, peopleCount: number, limit: number): string {
  if (threadCount === 0 && peopleCount === 0) return 'No results';
  const parts: string[] = [];
  if (threadCount > 0) {
    const shown = threadCount >= limit ? `${limit} or more` : String(threadCount);
    parts.push(`${shown} ${threadCount === 1 ? 'conversation' : 'conversations'}`);
  }
  if (peopleCount > 0) parts.push(`${peopleCount} ${peopleCount === 1 ? 'person' : 'people'}`);
  return `${parts.join(' and ')} found`;
}

/** Text for the row's accessibility label: state, sender, subject and date in reading order. */
export function threadResultLabel(input: {
  unread: boolean;
  flagged?: boolean;
  hasAttachments?: boolean;
  sender: string;
  subject: string;
  date: string;
}): string {
  const parts: string[] = [];
  if (input.unread) parts.push('Unread');
  if (input.flagged) parts.push('Flagged');
  parts.push(input.sender || 'Unknown sender');
  parts.push(input.subject || 'No subject');
  if (input.hasAttachments) parts.push('Has attachments');
  if (input.date) parts.push(input.date);
  return parts.join('. ');
}
