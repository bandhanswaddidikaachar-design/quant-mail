/**
 * Settings search matching. Pure (no React Native imports) so vitest can load it.
 *
 * A row matches when every word of the query appears in at least one of its keywords or its
 * section title, ignoring case and accents. "notifications sound" therefore finds the
 * Notifications row (keywords "notifications", "sound"), which the old whole-string match missed.
 */

export function normalizeSettingsText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9@.]+/g, ' ')
    .trim();
}

export function settingsQueryTokens(query: string): string[] {
  const normalized = normalizeSettingsText(query);
  return normalized ? [...new Set(normalized.split(' '))].slice(0, 8) : [];
}

/** True when the query is empty or every token is contained in some keyword. */
export function matchesSettingsQuery(query: string, keywords: readonly string[]): boolean {
  const tokens = settingsQueryTokens(query);
  if (tokens.length === 0) return true;
  const haystack = keywords.map(normalizeSettingsText).filter(Boolean);
  return tokens.every((token) => haystack.some((keyword) => keyword.includes(token)));
}

/** Spoken and shown result count for a non-empty settings search. */
export function settingsResultSummary(query: string, count: number): string {
  const shown = query.trim();
  if (!shown) return '';
  if (count === 0) return `No settings match \u201c${shown}\u201d.`;
  return count === 1 ? '1 setting found' : `${count} settings found`;
}
