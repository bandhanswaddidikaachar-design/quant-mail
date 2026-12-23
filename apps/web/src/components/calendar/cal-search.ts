/**
 * Phone search source for the Calendar module, kept free of React so it can be tested.
 *
 * Wave 66 moves phone search to one bottom pill (web-4). The host passes the pill's text as
 * `searchQuery`, a string whenever the pill is mounted for this module ('' when empty). Only then does
 * Calendar stop showing its own field. If the prop is absent (no pill, tablet, desktop) the in-module
 * field stays, so no screen is left without a way to filter events.
 */

export type CalendarSearchSource = 'field' | 'pill';

export interface CalendarSearchInput {
  isMobile: boolean;
  /** `SuiteAppProps.searchQuery`: undefined when no pill drives this module. */
  searchQuery: string | undefined;
}

/** Same cap as the in-module field's maxLength, so a pasted pill text cannot exceed the API limit. */
export const CALENDAR_QUERY_MAX = 200;

export function calendarSearchSource({ isMobile, searchQuery }: CalendarSearchInput): CalendarSearchSource {
  return isMobile && typeof searchQuery === 'string' ? 'pill' : 'field';
}

/** The text to feed into the list filter when the pill drives the search. */
export function pillQueryText(searchQuery: string | undefined): string {
  return (searchQuery ?? '').slice(0, CALENDAR_QUERY_MAX);
}

export interface EmptyHintAction {
  /** `null` hides the button: nothing here can be cleared from the Calendar itself. */
  label: 'Clear' | 'Clear filters' | null;
  clearQuery: boolean;
  clearFilters: boolean;
}

/**
 * What the "no events match" banner's button does. With the pill driving the query, the Calendar cannot
 * clear the pill's text, so it only offers to clear filters; the pill's own ✕ clears the text.
 */
export function emptyHintAction(source: CalendarSearchSource, hasQuery: boolean, hasFilters: boolean): EmptyHintAction {
  if (source === 'pill') {
    return hasFilters
      ? { label: 'Clear filters', clearQuery: false, clearFilters: true }
      : { label: null, clearQuery: false, clearFilters: false };
  }
  return hasQuery || hasFilters
    ? { label: 'Clear', clearQuery: true, clearFilters: true }
    : { label: null, clearQuery: false, clearFilters: false };
}
