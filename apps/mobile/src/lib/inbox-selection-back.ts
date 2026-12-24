/**
 * Android hardware Back while the Inbox is in multi-select mode.
 *
 * - 'clear-selection': leave selection mode and stay on the Inbox (same as the X in the selection bar).
 * - 'hold': a batch is in flight and the X is disabled, so Back is consumed but changes nothing.
 * - 'default': not selecting; let the navigator handle Back.
 *
 * Modal sheets (labels, move, snooze, filters, folder drawer) own their Back through onRequestClose,
 * so this only runs when no sheet is open.
 */
export type InboxBackAction = 'clear-selection' | 'hold' | 'default';

export function inboxSelectionBackAction(selectedCount: number, batchActing: boolean): InboxBackAction {
  if (selectedCount <= 0) return 'default';
  return batchActing ? 'hold' : 'clear-selection';
}
