/**
 * Pure rules for the single mobile search entry. On phones the top-bar search icon is the only
 * search; the inline list field is hidden, so the sheet must never drop or hide an applied query.
 */

export type MobileSearchEntry = 'sheet' | 'module';

/**
 * Which search a phone-width screen owns. Mail has no in-list field on phones, so the top-bar icon (the
 * workspace sheet) is its single entry. Calendar, People and Files each filter their own content with an
 * in-module field, and the sheet cannot filter those views, so there the module field is the single entry
 * and the top-bar icon is not rendered.
 */
export function mobileSearchEntry(module: string): MobileSearchEntry {
  return module === 'mail' ? 'sheet' : 'module';
}

export type SearchEscapeAction = 'close-list' | 'dismiss-sheet' | 'clear-and-submit';

/**
 * What Escape does in the search input.
 * - list open: close the list only (unchanged)
 * - inside the mobile sheet (a dismiss handler exists): close the sheet and KEEP the text. Clearing it would
 *   blank the field while the list stays filtered, and with the inline field hidden nothing would show why.
 * - desktop with no list open: clear the query, as before
 */
export function searchEscapeAction(listOpen: boolean, hasDismissHandler: boolean): SearchEscapeAction {
  if (listOpen) return 'close-list';
  return hasDismissHandler ? 'dismiss-sheet' : 'clear-and-submit';
}

const QUERY_LABEL_MAX = 40;

/** Visible, trimmed form of a query for a chip or tooltip. */
export function shortQuery(query: string): string {
  const flat = query.replace(/\s+/g, ' ').trim();
  return flat.length > QUERY_LABEL_MAX ? `${flat.slice(0, QUERY_LABEL_MAX - 1)}\u2026` : flat;
}

/** Accessible name of the top-bar search button; names the current query so it is never hidden. */
export function mobileSearchLabel(query: string): string {
  const q = shortQuery(query);
  return q ? `Search workspace, current search ${q}` : 'Search workspace';
}

export function hasActiveSearch(query: string): boolean {
  return query.trim().length > 0;
}
