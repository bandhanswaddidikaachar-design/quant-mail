/**
 * Scopes a loaded list to the query that produced it. Pure (no React Native imports) so vitest can load it.
 *
 * A list screen keeps its results next to the key of the search/filter/sort that fetched them. While
 * the controls point at a different key the old results are not shown, so a chip, sort or filter label
 * never sits above rows that belong to another query. Same-key reloads (pull to refresh, background
 * sync) keep showing the loaded rows, so refreshes do not blank the list.
 */
export interface Scoped<V> {
  /** Key of the query that produced `value`; null before the first successful load. */
  key: string | null;
  value: V;
}

export type ScopeKeyPart = string | number | boolean | null | undefined;

/** Stable identity for a set of query controls. JSON keeps parts with separators unambiguous. */
export function listScopeKey(parts: readonly ScopeKeyPart[]): string {
  return JSON.stringify(parts.map((part) => (part === undefined ? null : part)));
}

export function scoped<V>(key: string | null, value: V): Scoped<V> {
  return { key, value };
}

/** True when the loaded results belong to the query currently selected. */
export function isScopeCurrent(loaded: Scoped<unknown>, key: string): boolean {
  return loaded.key === key;
}

/** Loaded value for `key`, or `empty` when the results were fetched for a different query. */
export function scopedValue<V>(loaded: Scoped<V>, key: string, empty: V): V {
  return loaded.key === key ? loaded.value : empty;
}

/** Appends a page, skipping rows already present (offset paging can overlap after server changes). */
export function appendUnique<T extends { id: string }>(existing: readonly T[], page: readonly T[]): T[] {
  const seen = new Set(existing.map((item) => item.id));
  return [...existing, ...page.filter((item) => !seen.has(item.id))];
}
