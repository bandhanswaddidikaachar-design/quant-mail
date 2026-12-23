/**
 * Pure layout and list rules for the People module. No React, no DOM, so vitest can test them.
 * PeopleApp, ContactDetail and OverflowMenu call these; the stylesheet rules that go with them
 * are checked by people-layout.test.ts.
 */
import type { Contact, ContactSort } from '@/lib/api-people';
import { chromeEpochChanged, createScrollChromeState, type ScrollChromeState } from '@/lib/scroll-chrome';

/** Same breakpoint as the phone block in people.css and shell.css. */
export const PHONE_QUERY = '(max-width: 767px)';

type NameFields = Pick<Contact, 'displayName' | 'givenName' | 'surname' | 'company'>;

/** Section letter for a contact: first letter of the sort field, '#' for non-letters. */
export function sectionKey(contact: NameFields, sort: ContactSort): string {
  const source =
    sort === 'last'
      ? contact.surname || contact.displayName
      : sort === 'company'
        ? contact.company || ''
        : contact.givenName || contact.displayName;
  const letter = source.trim().charAt(0).toUpperCase();
  if (!letter) return sort === 'company' ? 'No company' : '#';
  return /\p{L}/u.test(letter) ? letter : '#';
}

export interface ContactGroup<T> {
  key: string;
  items: T[];
}

/**
 * Groups contacts by section letter. A letter that comes back later in the list (server order can
 * differ from the client letter, for example with accents or a missing surname) joins its first
 * group instead of opening a second one. Duplicate groups would give duplicate React keys and
 * duplicate `qp-sec-X` element ids, and the A to Z jump would land on the wrong one.
 */
export function groupContacts<T extends NameFields>(contacts: readonly T[], sort: ContactSort): ContactGroup<T>[] {
  const groups: ContactGroup<T>[] = [];
  const byKey = new Map<string, ContactGroup<T>>();
  for (const contact of contacts) {
    const key = sectionKey(contact, sort);
    let group = byKey.get(key);
    if (!group) {
      group = { key, items: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.items.push(contact);
  }
  return groups;
}

/** Letters shown in the A to Z index: single-character section keys only, in list order. */
export function indexLetters(keys: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of keys) {
    if (key.length === 1 && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

/** Second line of a contact row. */
export function contactSubtitle(
  contact: Pick<Contact, 'jobTitle' | 'company'>,
  email: string,
  sort: ContactSort,
): string {
  if (sort === 'company') return email;
  return [contact.jobTitle, contact.company].filter(Boolean).join(', ') || email;
}

/**
 * tel: link for a phone number, or null when it cannot be dialed. Keeps one leading + and the
 * digits. An extension ("ext 5", "x5", "#5") is cut off, because appending its digits would dial
 * a different number.
 */
export function phoneHref(number: string): string | null {
  const main = (number.split(/\s*(?:ext\.?|extension|x|#)\s*\d*\s*$/i)[0] ?? '').replace(/^\s*tel:/i, '');
  // A phone number is digits, one leading +, and separators. Letters or markup mean it is not one.
  if (!/^[\s\d+().\-/]*$/.test(main) || (main.match(/\+/g)?.length ?? 0) > 1) return null;
  const digits = main.replace(/\D/g, '');
  if (digits.length < 3) return null;
  const plus = main.trim().startsWith('+') ? '+' : '';
  return `tel:${plus}${digits}`;
}

/** First dialable phone of a contact, for the Call action. */
export function firstDialable(
  phones: readonly { number: string }[],
): { number: string; href: string } | null {
  for (const phone of phones) {
    const href = phoneHref(phone.number);
    if (href) return { number: phone.number, href };
  }
  return null;
}

export interface PeopleChromeInput {
  searchFocused: boolean;
  /** Editor or delete confirmation open. */
  dialogOpen: boolean;
  /** The "more actions" menu is open. */
  menuOpen: boolean;
  /** First page loading. */
  loading: boolean;
  hasError: boolean;
  /** Loaded and nothing to scroll. */
  empty: boolean;
  pane: 'list' | 'detail';
}

/**
 * True when the shell's top and bottom bars must stay visible. They may retract only while the
 * user scrolls a loaded list. The detail card stays locked: its own back bar is sticky and the
 * shell bars would otherwise hide with nothing to scroll them back.
 */
export function peopleChromeLocked(input: PeopleChromeInput): boolean {
  return (
    input.searchFocused ||
    input.dialogOpen ||
    input.menuOpen ||
    input.loading ||
    input.hasError ||
    input.empty ||
    input.pane === 'detail'
  );
}

export type ListBody = 'loading' | 'error' | 'empty' | 'list';

/** What the list pane shows below the search, sort and filter controls. */
export function listBody(input: { loading: boolean; hasError: boolean; contactCount: number }): ListBody {
  if (input.loading) return 'loading';
  if (input.hasError) return 'error';
  return input.contactCount === 0 ? 'empty' : 'list';
}

/**
 * Where the "Frequently contacted" block goes. It is hidden while searching or filtering, on an
 * error, and when there are none. With no contacts it goes BELOW the empty message: above it, up
 * to three 52px rows pushed "No contacts yet" down to the tab bar on a short phone screen.
 */
export function suggestionsPlacement(input: {
  body: ListBody;
  filtering: boolean;
  suggestionCount: number;
}): 'hidden' | 'above' | 'below' {
  if (input.suggestionCount <= 0 || input.filtering || input.body === 'error') return 'hidden';
  return input.body === 'empty' ? 'below' : 'above';
}

/**
 * What the module search should do with the text the phone pill holds (SuiteAppProps.searchQuery).
 * On phones the pill is the one search entry and People's own field is hidden, so the pill text is
 * the filter. On tablet and desktop the in-module field stays the source.
 *
 * `fromPill` is the text last seen from the pill, so a change from the pill is told apart from the
 * user typing in the in-module field after a resize.
 */
export function pillQueryAction(input: {
  phone: boolean;
  pillQuery: string | undefined;
  lastPillQuery: string;
  localQuery: string;
}): { apply: boolean; query: string; lastPillQuery: string } {
  const pill = typeof input.pillQuery === 'string' ? input.pillQuery : '';
  if (!input.phone) return { apply: false, query: input.localQuery, lastPillQuery: pill };
  if (pill === input.lastPillQuery) return { apply: false, query: input.localQuery, lastPillQuery: pill };
  return { apply: true, query: pill, lastPillQuery: pill };
}

/**
 * How many "Frequently contacted" rows to show. Phones show 3 above a loaded list. Under the empty
 * message only 2: the pill covers the bottom 68px (edge 16 + pill 52), and a third row would start
 * beyond it on a short screen. Desktop shows all.
 */
export function suggestionRowLimit(input: { phone: boolean; placement: 'above' | 'below'; total: number }): number {
  const total = Math.max(0, Math.floor(Number.isFinite(input.total) ? input.total : 0));
  if (!input.phone) return total;
  return Math.min(total, input.placement === 'below' ? 2 : 3);
}

/**
 * The shell forces the bars back (a sheet, dialog or drawer closes) and counts it in
 * SuiteAppProps.chromeEpoch. If People's own controller still says hidden, the next scroll down
 * would change nothing. When the epoch moves from one number to another, return a fresh controller
 * state; otherwise return the same object, so an ordinary re-render never resets a scroll in progress.
 * The caller reports nothing: the shell is already showing the bars.
 */
export function rebaseOnChromeEpoch(input: {
  seen: number | undefined;
  current: number | undefined;
  state: ScrollChromeState;
}): { seen: number | undefined; state: ScrollChromeState; rebased: boolean } {
  if (!chromeEpochChanged(input.seen, input.current)) {
    // The first number we ever see is remembered without a reset.
    return { seen: input.current ?? input.seen, state: input.state, rebased: false };
  }
  return { seen: input.current, state: createScrollChromeState(), rebased: true };
}

/**
 * Roving focus for a menu. `current` is the focused item index, or -1 when focus is on the
 * trigger. Returns the next index, or null when the key is not a menu navigation key.
 */
export function nextMenuIndex(current: number, key: string, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case 'ArrowDown':
      return current < 0 ? 0 : (current + 1) % count;
    case 'ArrowUp':
      return current < 0 ? count - 1 : (current - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}
