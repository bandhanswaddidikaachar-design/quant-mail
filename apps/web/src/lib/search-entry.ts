/**
 * Pure rules shared by the search field. On phones the bottom pill is the one search entry (see search-pill.ts);
 * its sheet must never drop an applied query.
 */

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
