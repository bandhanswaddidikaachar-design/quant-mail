import { QUANTRINITY_APPS, type EcosystemApp } from './app-shell';

/** One row of the phone Apps sheet. `kind` decides what a tap does. */
export type PhoneAppRow =
  | { kind: 'quanty'; id: 'quanty'; label: string }
  | { kind: 'external'; id: string; label: string; href: string }
  | { kind: 'settings'; id: 'settings'; label: string }
  | { kind: 'placeholder'; id: 'add-app'; label: string; hint: string };

/** Hosts the sheet may open in a new tab. Anything else is shown as plain, non-tappable text. */
export const PHONE_APP_HOSTS: readonly string[] = [
  'quanty.quantrinity.in',
  'git.quantrinity.in',
  'quantzing.quantrinity.in',
  'cooks.quantrinity.in',
  'id.quantmail.in',
];

/** True only for a clean https URL on an allowed host: no userinfo, port, control characters or backslash. */
export function isAllowedAppUrl(href: string): boolean {
  if (typeof href !== 'string' || href.length > 200 || /[\u0000-\u001f\u007f\\\s]/.test(href)) return false;
  const match = /^https:\/\/([a-z0-9.-]+)(\/[^?#]*)?$/i.exec(href);
  const host = match?.[1]?.toLowerCase();
  return host !== undefined && PHONE_APP_HOSTS.includes(host);
}

/**
 * Rows for the Apps sheet: Quanty (opens the in-app sheet, not a new tab), the other Quantrinity apps
 * from QUANTRINITY_APPS, a disabled Add-app placeholder, then Settings. QuantMail itself is not listed.
 */
export function phoneAppRows(apps: readonly EcosystemApp[] = QUANTRINITY_APPS): PhoneAppRow[] {
  const rows: PhoneAppRow[] = [];
  for (const app of apps) {
    if (app.id === 'quantmail') continue;
    if (app.id === 'quanty') {
      rows.push({ kind: 'quanty', id: 'quanty', label: app.label });
    } else if (isAllowedAppUrl(app.href)) {
      rows.push({ kind: 'external', id: app.id, label: app.label, href: app.href });
    }
  }
  rows.push({ kind: 'placeholder', id: 'add-app', label: 'Add app', hint: 'Coming soon' });
  rows.push({ kind: 'settings', id: 'settings', label: 'Settings' });
  return rows;
}

/** Tab ids of the phone bar: the four modules, then the Apps sheet button. */
export const PHONE_TAB_COUNT = 5;
