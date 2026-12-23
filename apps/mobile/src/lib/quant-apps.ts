/**
 * Quant apps listed by the native "Apps" tab. Pure data and rules, no react-native import, so
 * vitest can load it. URLs mirror apps/web/src/lib/app-shell.ts QUANTRINITY_APPS so web and
 * native open the same destinations.
 */

export type QuantAppAction =
  /** Opens the in-app Quanty chat (existing QuantyChatModal via Mail's openQuanty param). */
  | { kind: 'quanty' }
  /** Opens an https URL outside the app. */
  | { kind: 'external'; url: string };

export interface QuantApp {
  id: string;
  label: string;
  description: string;
  action: QuantAppAction;
}

/** Hosts the Apps sheet may open. Anything else is refused, even if the list is edited. */
export const QUANT_APP_HOSTS: readonly string[] = [
  'git.quantrinity.in',
  'quantzing.quantrinity.in',
  'cooks.quantrinity.in',
  'id.quantmail.in',
];

export const QUANT_APPS: readonly QuantApp[] = [
  { id: 'quanty', label: 'Quanty', description: 'AI assistant for your mail', action: { kind: 'quanty' } },
  { id: 'quantgit', label: 'QuantGit', description: 'Code and repositories', action: { kind: 'external', url: 'https://git.quantrinity.in' } },
  { id: 'quantzing', label: 'QuantZing', description: 'Social', action: { kind: 'external', url: 'https://quantzing.quantrinity.in' } },
  { id: 'quantcooks', label: 'QuantCooks', description: 'Video studio', action: { kind: 'external', url: 'https://cooks.quantrinity.in' } },
  { id: 'quantid', label: 'QuantID', description: 'Account and security', action: { kind: 'external', url: 'https://id.quantmail.in/account' } },
];

/** Copy for the "Add app" row. It is a placeholder: there is no app catalog or install API. */
export const ADD_APP_PLACEHOLDER = { label: 'Add app', description: 'Coming soon' } as const;

/**
 * True only for https URLs on an allowed host, with no userinfo, port, whitespace, control
 * characters or backslashes. Parsed by hand so it does not depend on the RN URL implementation.
 */
export function isAllowedAppUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length > 2048) return false;
  if (/[\s\\\u0000-\u001f\u007f]/.test(url)) return false;
  const match = /^https:\/\/([^/?#]+)([/?#].*)?$/.exec(url);
  const authority = match?.[1];
  if (!authority) return false;
  if (authority.includes('@') || authority.includes(':')) return false;
  return QUANT_APP_HOSTS.includes(authority.toLowerCase());
}

/** The tab press never navigates: it only toggles the sheet. */
export function appsTabPress(sheetOpen: boolean): { preventDefault: true; open: boolean } {
  return { preventDefault: true, open: !sheetOpen };
}
