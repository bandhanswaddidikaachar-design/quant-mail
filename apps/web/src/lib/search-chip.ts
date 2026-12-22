/**
 * Phone lists keep one search entry: the top-bar icon. When a query is active the list shows
 * a chip with that query and a clear button instead of a second input.
 */

/** Chip label for an active query, or null when there is nothing to show. Cuts by code point. */
export function searchChipText(query: string, max = 28): string | null {
  const text = query.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const points = Array.from(text);
  if (points.length <= max) return text;
  return `${points.slice(0, Math.max(1, max - 1)).join('').trimEnd()}…`;
}

/** Screen-reader name for the chip's clear button. Uses the full query, not the cut label. */
export function searchChipClearLabel(query: string): string {
  const text = query.replace(/\s+/g, ' ').trim();
  return text ? `Clear search for ${text}` : 'Clear search';
}
