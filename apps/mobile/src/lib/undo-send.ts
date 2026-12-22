/** Session-scoped bridge between the composer, app-level snackbar and server-held jobs. */
import { apiClient } from './api-client';
import {
  cancelScheduledSend, createDraft, deleteDraft, describeComposeError, getSendJobState,
  isUndoTooLateError, sendJobFailureMessage, undoPendingSend, updateDraft, waitForSendJob,
} from './api-compose';
import { saveComposeDraft } from './compose-drafts';
import { formatScheduledAt } from './mail-utils';
import { storage } from './storage';
import { createSendSessionTracker, createUndoSendController } from './undo-send-core';

export type { UndoSendHandoff } from './undo-send-core';

const STORE_KEY = 'quantmail:undo_send_queue';
const session = createSendSessionTracker(() => apiClient.getOwnerId());
export const captureSendSession = session.capture;
export const isCurrentSendSession = session.isCurrent;

export const undoSend = createUndoSendController({
  session,
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  ownerId: async () => apiClient.getOwnerId(),
  undoSend: undoPendingSend,
  cancelScheduled: cancelScheduledSend,
  getJobState: getSendJobState,
  waitForJob: waitForSendJob,
  saveDraft: (id, input, onCreated) => {
    const captured = captureSendSession();
    return saveComposeDraft(id, input, {
      createDraft,
      onCreated,
      // A create may need a corrective PATCH for attachments. Never run that second request
      // against a different session if sign-out happened between the two requests.
      updateDraft: async (draftId, draft) => {
        if (!isCurrentSendSession(captured)) throw new Error('Session changed.');
        return updateDraft(draftId, draft);
      },
    });
  },
  deleteDraft,
  isTooLate: isUndoTooLateError,
  describeError: describeComposeError,
  failureMessage: sendJobFailureMessage,
  formatScheduledAt,
  store: {
    load: () => storage.getItem(STORE_KEY),
    save: (raw) => storage.setItem(STORE_KEY, raw),
    clear: () => storage.removeItem(STORE_KEY),
  },
});

/** Called by the app-level host for every auth event; no tokens in snapshots or persistence. */
export function invalidateSendSession(): void {
  session.changed();
  void undoSend.clear();
}
