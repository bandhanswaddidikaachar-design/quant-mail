import { useState } from 'react';
import { archiveQuantyCleanup, type QuantyCleanupCandidate, type QuantyCleanupResult } from '@/lib/api-ai';
import { cleanupSelection, restoreArchived } from './workspace';
import type { QuantyDrawerProps } from '../QuantyDrawer';
import type { QuantyActions } from './useQuantyActions';

interface CleanupProps extends Pick<QuantyDrawerProps, 'onWorkspaceChanged'> {
  actions: QuantyActions;
  turnId: string;
  candidates: QuantyCleanupCandidate[];
  approvalId?: string;
}

export function CleanupCard({ actions, turnId, candidates, approvalId, onWorkspaceChanged }: CleanupProps) {
  const [selected, setSelected] = useState<string[]>([]);
  const [result, setResult] = useState<QuantyCleanupResult>();
  const [remaining, setRemaining] = useState<string[]>([]);
  const [error, setError] = useState('');
  const busy = actions.pending !== null;
  const working = actions.pending === turnId;
  const selection = cleanupSelection(approvalId, candidates, selected);

  function archive() {
    if (!selection || result || error) return;
    void actions.run(turnId, async (signal) => {
      setError('');
      const saved = await archiveQuantyCleanup(selection);
      signal.throwIfAborted();
      setResult(saved);
      setRemaining(saved.archived);
      if (saved.archived.length) onWorkspaceChanged?.('mail');
    }, () => setError('Could not confirm the archive. Check your inbox and request a new cleanup preview.'));
  }

  function undo() {
    void actions.run(turnId, async (signal) => {
      setError('');
      const failed = await restoreArchived(remaining, signal);
      signal.throwIfAborted();
      setRemaining(failed);
      if (failed.length) setError(`Could not restore ${failed.length}. Retry Undo to restore just those threads.`);
      if (failed.length < remaining.length) onWorkspaceChanged?.('mail');
    }, () => setError('Could not restore the selected threads.'));
  }

  return (
    <section className="qm-chat-card qm-review" aria-label="Inbox cleanup">
      <div className="qm-chat-card-label">Inbox cleanup</div>
      {result ? (
        <>
          <div role="status" aria-live="polite">
            {result.archived.length} archived · {result.skipped.length} skipped
            {remaining.length < result.archived.length && ` · ${result.archived.length - remaining.length} restored`}
          </div>
          {remaining.length > 0 && (
            <button type="button" className="qm-chat-pill-btn" disabled={busy} onClick={undo}>
              {working ? 'Restoring…' : 'Undo'}
            </button>
          )}
        </>
      ) : (
        <>
          <span className="qm-review-note">Select threads to move to Archive. This preview expires in 10 minutes.</span>
          <div className="qm-review-options" role="group" aria-label="Threads to archive">
            {candidates.map((row) => (
              <label className="qm-review-option" key={row.threadId}>
                <input
                  type="checkbox"
                  checked={selected.includes(row.threadId)}
                  disabled={busy || !approvalId || !!error}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setSelected((ids) => checked ? [...ids, row.threadId] : ids.filter((id) => id !== row.threadId));
                  }}
                />
                <span>
                  <strong>{row.subject || '(no subject)'}</strong>
                  <small>{row.sender} · <time dateTime={row.lastMessageAt}>{new Date(row.lastMessageAt).toLocaleString()}</time></small>
                </span>
              </label>
            ))}
          </div>
          {!approvalId && <div role="alert">This preview cannot be confirmed. Request a new preview.</div>}
          <button type="button" className="qm-chat-pill-btn primary" disabled={busy || !selection || !!error} onClick={archive}>
            {working ? 'Archiving…' : `Archive ${selected.length} selected`}
          </button>
        </>
      )}
      {error && <div role="alert" className="qm-quanty-error">{error}</div>}
    </section>
  );
}
