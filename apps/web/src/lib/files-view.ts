/**
 * Pure view rules for the web Files module (FilesApp): the phone sort menu, PDF inline
 * capability, infinite-scroll trigger, row labels and safe date text.
 * No DOM access, so every rule is unit-tested under Vitest.
 */
import type { FileOrder, FileSort } from './api-files';
import { chromeEpochChanged, resetScrollChromeState, type ScrollChromeState } from './scroll-chrome';

/** One choice in the phone sort menu, which folds sort key and order into a single native select. */
export interface FilesSortOption {
  value: `${FileSort}:${FileOrder}`;
  label: string;
  sort: FileSort;
  order: FileOrder;
}

export const FILES_SORT_OPTIONS: readonly FilesSortOption[] = [
  { value: 'date:desc', label: 'Newest first', sort: 'date', order: 'desc' },
  { value: 'date:asc', label: 'Oldest first', sort: 'date', order: 'asc' },
  { value: 'name:asc', label: 'Name A–Z', sort: 'name', order: 'asc' },
  { value: 'name:desc', label: 'Name Z–A', sort: 'name', order: 'desc' },
  { value: 'size:desc', label: 'Largest first', sort: 'size', order: 'desc' },
  { value: 'size:asc', label: 'Smallest first', sort: 'size', order: 'asc' },
];

export function sortOptionValue(sort: FileSort, order: FileOrder): FilesSortOption['value'] {
  return `${sort}:${order}`;
}

/** Unknown values fall back to the default (newest first) rather than throwing. */
export function parseSortOption(value: string): { sort: FileSort; order: FileOrder } {
  const match = FILES_SORT_OPTIONS.find((option) => option.value === value) ?? FILES_SORT_OPTIONS[0]!;
  return { sort: match.sort, order: match.order };
}

/**
 * Whether a PDF blob can be shown in an <iframe>. Chrome on Android reports
 * `navigator.pdfViewerEnabled === false` and renders nothing, so the preview falls back to
 * the Download state there. Browsers without the property are assumed capable (older desktop).
 */
export function canInlinePdf(nav: { pdfViewerEnabled?: boolean } | undefined): boolean {
  return nav?.pdfViewerEnabled !== false;
}

/** Distance from the bottom (px) at which the next page starts loading, like the native list. */
export const FILES_LOAD_AHEAD_PX = 480;

export function shouldLoadMore(input: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  hasMore: boolean;
  busy: boolean;
}): boolean {
  if (!input.hasMore || input.busy) return false;
  const { scrollTop, scrollHeight, clientHeight } = input;
  if (![scrollTop, scrollHeight, clientHeight].every(Number.isFinite)) return false;
  // A list shorter than its viewport never scrolls; the visible Load more button covers it.
  if (scrollHeight <= clientHeight) return false;
  return scrollHeight - clientHeight - scrollTop <= FILES_LOAD_AHEAD_PX;
}

/** Spoken count for the polite status line. */
export function filesCountText(total: number): string {
  const count = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
  return `${count} file${count === 1 ? '' : 's'}`;
}

/** Accessible name for a file row: name, direction, sender, date and size in reading order. */
export function fileRowLabel(input: {
  filename: string;
  direction: 'received' | 'sent';
  from: string;
  date: string;
  size: string;
}): string {
  const parts = [input.filename.trim() || 'Untitled file'];
  const from = input.from.trim();
  if (from) parts.push(input.direction === 'sent' ? `sent by ${from}` : `from ${from}`);
  if (input.date) parts.push(input.date);
  if (input.size) parts.push(input.size);
  return parts.join(', ');
}

/** Full date and time for the details list; an unparseable value shows a dash, never "Invalid Date". */
export function fileDetailDate(value: string, format: (date: Date) => string = (date) => date.toLocaleString()): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : format(date);
}

/**
 * Wave 67: the shell can force the phone chrome back to shown (a sheet or dialog closed) while this
 * module's own scroll controller still says hidden. Then the next scroll down changes nothing, because
 * next.hidden equals prev.hidden, and the bars never hide again. When the shell's chromeEpoch advances,
 * rebase the controller at the real scroll position. It reports nothing, because the shell is already
 * shown, and it keeps the reveal cooldown. `seen` always follows the latest epoch.
 */
export function filesChromeOnEpoch(
  seen: number | undefined,
  current: number | undefined,
  state: ScrollChromeState,
  offset: number,
  now = Date.now(),
): { seen: number | undefined; state: ScrollChromeState } {
  if (!chromeEpochChanged(seen, current)) return { seen: current ?? seen, state };
  return { seen: current, state: resetScrollChromeState(state, Number.isFinite(offset) ? offset : 0, now) };
}