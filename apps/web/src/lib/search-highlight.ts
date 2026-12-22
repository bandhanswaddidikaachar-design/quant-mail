/**
 * Pure helpers for the suite search dropdown: query-term highlighting, result scope chips
 * and compact result times. No DOM or network access, so every case is unit-testable.
 */
import type { SearchScope } from './api-search';

export interface HighlightPart {
  text: string;
  match: boolean;
}

/** More terms than this are ignored; each one costs a scan of the text. */
export const HIGHLIGHT_MAX_TERMS = 8;
/** Result titles and details are short; longer text is highlighted only up to here. */
export const HIGHLIGHT_MAX_TEXT = 400;
const MIN_TERM = 2;

/** Distinct lowercase terms of a query, longest first, without surrounding quotes. */
export function highlightTerms(query: string): string[] {
  const seen = new Set<string>();
  for (const raw of query.split(/\s+/)) {
    const term = raw.replace(/^["']+|["']+$/g, '').toLowerCase();
    if (term.length >= MIN_TERM && !seen.has(term)) seen.add(term);
    if (seen.size >= HIGHLIGHT_MAX_TERMS) break;
  }
  return [...seen].sort((a, b) => b.length - a.length);
}

/**
 * Splits text into matched and unmatched runs, case-insensitively, for the query terms.
 * Matching compares a slice of the original text, so indexes never drift on case folding.
 */
export function splitHighlight(text: string, query: string): HighlightPart[] {
  if (!text) return [];
  const terms = highlightTerms(query);
  const head = text.slice(0, HIGHLIGHT_MAX_TEXT);
  const parts: HighlightPart[] = [];
  const push = (value: string, match: boolean) => {
    if (!value) return;
    const last = parts[parts.length - 1];
    if (last && last.match === match) last.text += value;
    else parts.push({ text: value, match });
  };
  if (terms.length > 0) {
    let i = 0;
    while (i < head.length) {
      const term = terms.find((t) => head.slice(i, i + t.length).toLowerCase() === t);
      if (term) {
        push(head.slice(i, i + term.length), true);
        i += term.length;
      } else {
        push(head.charAt(i), false);
        i += 1;
      }
    }
  } else {
    push(head, false);
  }
  push(text.slice(HIGHLIGHT_MAX_TEXT), false);
  return parts;
}

export type ScopeGroup = 'mail' | 'events' | 'people' | 'files';

export const SEARCH_SCOPE_CHIPS: ReadonlyArray<{ scope: SearchScope; label: string; group?: ScopeGroup }> = [
  { scope: 'all', label: 'All' },
  { scope: 'mail', label: 'Mail', group: 'mail' },
  { scope: 'calendar', label: 'Events', group: 'events' },
  { scope: 'people', label: 'People', group: 'people' },
  { scope: 'files', label: 'Files', group: 'files' },
];

/** A single-source scope shows a longer list than the mixed "All" view. */
export const SEARCH_SCOPED_LIMIT = 10;

export function scopeLimit(scope: SearchScope, mixedLimit: number): number {
  return scope === 'all' ? mixedLimit : Math.max(mixedLimit, SEARCH_SCOPED_LIMIT);
}

export function scopeLabel(scope: SearchScope): string {
  return SEARCH_SCOPE_CHIPS.find((chip) => chip.scope === scope)?.label ?? 'All';
}

/** Today shows a time, this year a short date, older items the year as well. */
export function formatResultTime(iso: string | undefined, now: Date = new Date()): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const sameYear = date.getFullYear() === now.getFullYear();
  if (sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) {
    return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  return date.toLocaleDateString([], sameYear
    ? { month: 'short', day: 'numeric' }
    : { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Screen-reader summary for a finished search. */
export function resultSummary(count: number, scope: SearchScope, query: string): string {
  const where = scope === 'all' ? '' : ` in ${scopeLabel(scope)}`;
  if (count === 0) return `No results${where} for ${query}.`;
  return `${count} ${count === 1 ? 'result' : 'results'}${where}.`;
}
