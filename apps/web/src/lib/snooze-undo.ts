import type { MoveFolder } from './api-mail';
import { moveTargetFor } from './mail-undo';

/**
 * Undo plan for a snooze: where each thread goes back to. The server keeps the old folder in
 * `previousFolder` and a later folder move clears `snoozedUntil` (smart-inbox.ts updateThreadState),
 * so Undo is one existing moveThread call per original folder. No backend change.
 *
 * Threads that were already snoozed are left out, since moving them would un-snooze an earlier
 * snooze the user did not ask to undo. Non-movable folders (SENT, DRAFTS) map to INBOX, the same
 * rule archive Undo uses.
 */
export function snoozeUndoGroups(
  previousById: ReadonlyMap<string, string | null | undefined>,
): Map<MoveFolder, string[]> {
  const groups = new Map<MoveFolder, string[]>();
  for (const [threadId, previous] of previousById) {
    if (!previous || previous === 'SNOOZED') continue;
    const folder = moveTargetFor(previous);
    const list = groups.get(folder);
    if (list) list.push(threadId);
    else groups.set(folder, [threadId]);
  }
  return groups;
}
