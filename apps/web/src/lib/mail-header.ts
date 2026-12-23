/**
 * Phone mail header (Wave 66): the title follows the folder or quick-view chip, the way the native
 * InboxScreen does (viewTitle, InboxScreen.tsx:1329). Pure, so the header, web-4's search pill
 * placeholder and the tests share one rule.
 *
 * Web has no Unread or Starred folder. They are the existing list filters on top of INBOX
 * (`unread`, `flagged`), which is how native maps its Unread/Starred chips too (viewFilter).
 */

export type MailChipId = 'INBOX' | 'UNREAD' | 'STARRED' | 'DRAFTS' | 'SENT';

export const MAIL_CHIPS: ReadonlyArray<{ id: MailChipId; label: string }> = [
  { id: 'INBOX', label: 'Inbox' },
  { id: 'UNREAD', label: 'Unread' },
  { id: 'STARRED', label: 'Starred' },
  { id: 'DRAFTS', label: 'Drafts' },
  { id: 'SENT', label: 'Sent' },
];

export interface MailScope {
  /** Folder key, e.g. INBOX, SENT, DRAFTS, FLAGGED, ARCHIVE. */
  folder: string;
  /** Display label of that folder ("Inbox", "Flagged"...). */
  folderLabel: string;
  labelName?: string | null;
  viewName?: string | null;
  /** Display label of an active category, if any. */
  categoryLabel?: string | null;
  searchingEverywhere?: boolean;
  unread?: boolean;
  flagged?: boolean;
}

/** Header title for the current scope. Mirrors native viewTitle: label/view win, then filters. */
export function mailViewTitle(scope: MailScope): string {
  if (scope.labelName) return scope.labelName;
  if (scope.viewName) return scope.viewName;
  if (scope.searchingEverywhere) return 'Search results';
  if (scope.categoryLabel) return scope.categoryLabel;
  if (scope.folder === 'INBOX') {
    if (scope.unread && !scope.flagged) return 'Unread';
    if (scope.flagged && !scope.unread) return 'Starred';
  }
  return scope.folderLabel;
}

/** Which chip is pressed, or null when the scope is not one a chip produces. */
export function activeMailChip(scope: MailScope): MailChipId | null {
  if (scope.labelName || scope.viewName || scope.searchingEverywhere || scope.categoryLabel) return null;
  if (scope.folder === 'INBOX') {
    if (scope.unread && scope.flagged) return null;
    if (scope.unread) return 'UNREAD';
    if (scope.flagged) return 'STARRED';
    return 'INBOX';
  }
  if (scope.folder === 'DRAFTS') return scope.unread || scope.flagged ? null : 'DRAFTS';
  if (scope.folder === 'SENT') return scope.unread || scope.flagged ? null : 'SENT';
  return null;
}

/** What tapping a chip does: the folder to open and the two filter flags. Other filters are kept. */
export function chipAction(id: MailChipId): { folder: 'INBOX' | 'DRAFTS' | 'SENT'; unread: boolean; flagged: boolean } {
  switch (id) {
    case 'UNREAD':
      return { folder: 'INBOX', unread: true, flagged: false };
    case 'STARRED':
      return { folder: 'INBOX', unread: false, flagged: true };
    case 'DRAFTS':
      return { folder: 'DRAFTS', unread: false, flagged: false };
    case 'SENT':
      return { folder: 'SENT', unread: false, flagged: false };
    default:
      return { folder: 'INBOX', unread: false, flagged: false };
  }
}
