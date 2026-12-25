/**
 * Small pure helpers for the phone reader (Gmail-style header). No DOM, no React.
 */

interface Addr {
  name?: string;
  address: string;
}

const FOLDER_LABELS: Record<string, string> = {
  INBOX: 'Inbox',
  SENT: 'Sent',
  DRAFTS: 'Drafts',
  SNOOZED: 'Snoozed',
  ARCHIVE: 'Archive',
  TRASH: 'Trash',
  SPAM: 'Spam',
  SCHEDULED: 'Scheduled',
};

/** Label for the folder chip beside the subject. */
export function folderLabel(folder: string | null | undefined): string {
  const key = (folder ?? '').trim().toUpperCase();
  if (!key) return 'Inbox';
  return FOLDER_LABELS[key] ?? key.charAt(0) + key.slice(1).toLowerCase();
}

/**
 * Recipient summary for the "to me" line. The signed-in address reads as "me" and comes first,
 * the rest by name or address, capped at `max` with a "+N" tail.
 */
export function recipientSummary(
  entries: readonly Addr[] | null | undefined,
  selfEmail: string | null | undefined,
  max = 2,
): string {
  const list = (entries ?? []).filter((entry) => entry?.address);
  if (list.length === 0) return '';
  const self = (selfEmail ?? '').trim().toLowerCase();
  const labels = list.map((entry) => ({
    me: self !== '' && entry.address.trim().toLowerCase() === self,
    text: entry.name?.trim() || entry.address,
  }));
  labels.sort((a, b) => Number(b.me) - Number(a.me));
  const shown = labels.slice(0, max).map((label) => (label.me ? 'me' : label.text));
  const more = labels.length - shown.length;
  return more > 0 ? `${shown.join(', ')} +${more}` : shown.join(', ');
}
