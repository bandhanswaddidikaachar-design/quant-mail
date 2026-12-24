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

/**
 * Search keywords for each Settings row, kept next to the pure matcher so tests can check
 * every visible label, direction and provider name without loading React Native.
 */
export const SETTINGS_ROW_KEYWORDS = {
  addAccount: ['add account', 'gmail', 'outlook', 'icloud', 'yahoo', 'imap', 'connect', 'provider', 'providers'],
  manageAccounts: ['manage accounts', 'disconnect', 'sync'],
  quantyChat: ['open quanty chat', 'open', 'ask quanty', 'chat', 'quanty', 'assistant'],
  manifest: ['mcp', 'manifest', 'tools', 'pending approvals'],
  notifications: ['notifications', 'alerts', 'push', 'sound'],
  signature: ['signature'],
  swipe: ['swipe options', 'swipe actions', 'swipe left', 'swipe right', 'swipe', 'gestures'],
  focused: ['focused inbox', 'focused', 'other'],
  thread: ['organize by thread', 'conversation view', 'threads'],
  autoReply: ['automatic replies', 'out of office', 'vacation', 'away'],
  undo: ['undo send', 'undo', 'delay'],
  hideSignatures: ['hide signatures', 'signatures in threads'],
  labels: ['labels', 'folders', 'categories'],
  calendar: ['calendar', 'calendar preferences', 'preferences', 'week start', 'default view', 'work hours', 'work days'],
  appearance: ['appearance', 'display', 'theme', 'dark mode', 'light', 'density', 'cozy', 'compact', 'contrast', 'high contrast', 'high contrast theme'],
  security: ['security', 'sessions', 'devices', 'sign out everywhere', 'passkeys', 'passkey'],
  password: ['change password', 'password', 'security'],
  blocked: ['blocked senders', 'block', 'spam'],
  exportData: ['export my data', 'download', 'backup'],
  feedback: ['help', 'feedback', 'support', 'report a problem'],
  server: ['server', 'endpoint', 'api'],
  version: ['about', 'about quantmail', 'quantmail', 'version'],
} as const satisfies Record<string, readonly string[]>;

/** Android hardware Back closes an in-place Settings sub-screen before leaving Settings. */
export function settingsBackAction(pageOpen: boolean): 'close-page' | 'navigator' {
  return pageOpen ? 'close-page' : 'navigator';
}

/**
 * Keyboard submit ("search" key) opens the row only when exactly one visible row matches and
 * that row has a navigation action; empty, ambiguous, or non-navigable results return null so
 * the caller just dismisses the keyboard.
 */
export function settingsSubmitMatch(
  query: string,
  entries: readonly { id: string; keywords: readonly string[]; navigable?: boolean }[],
): string | null {
  if (settingsQueryTokens(query).length === 0) return null;
  const matched = entries.filter((entry) => matchesSettingsQuery(query, entry.keywords));
  if (matched.length !== 1) return null;
  const only = matched[0]!;
  return only.navigable === false ? null : only.id;
}

/** Spoken and shown result count for a non-empty settings search. */
export function settingsResultSummary(query: string, count: number): string {
  const shown = query.trim();
  if (!shown) return '';
  if (count === 0) return `No settings match \u201c${shown}\u201d.`;
  return count === 1 ? '1 setting found' : `${count} settings found`;
}
