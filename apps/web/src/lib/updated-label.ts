/**
 * "Updated just now" line under the phone Inbox header (native Inbox parity). `updatedAt` is when the
 * list last finished loading without an error in this session, so it never claims a sync that did not
 * happen. Pure so the header and its tests share one rule.
 */
export function updatedLabel(updatedAt: number | null, now: number, syncing: boolean): string {
  if (syncing) return 'Updating\u2026';
  if (updatedAt === null || !Number.isFinite(updatedAt) || !Number.isFinite(now)) return '';
  // A clock that is behind the stamp (state not yet re-ticked) reads as just now.
  const seconds = Math.max(0, Math.floor((now - updatedAt) / 1000));
  if (seconds < 60) return 'Updated just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `Updated ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Updated ${hours}h ago`;
  return `Updated ${Math.floor(hours / 24)}d ago`;
}
