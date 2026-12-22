import { useRef, useState } from 'react';
import { ApiError } from '@/lib/api';
import type { QuantyChatSource } from '@/lib/api-ai';
import { MAX_ATTACHMENT_TOTAL_BYTES, saveDraft } from '@/lib/api-compose';
import { formatFileSize, getFile, listFiles, type FileItem } from '@/lib/api-files';
import type { QuantyDrawerProps } from '../QuantyDrawer';
import { loadReplyHeaders, prepareReplyAttachment } from './reply';
import { usePicker, type QuantyActions } from './useQuantyActions';

interface ReplyProps extends Pick<QuantyDrawerProps, 'accountId' | 'onWorkspaceChanged' | 'onOpenReply' | 'onClose' | 'onOpenFolder'> {
  actions: QuantyActions;
  turnId: string;
  thread?: QuantyDrawerProps['activeThread'];
  initialBody?: string;
  sources: QuantyChatSource[];
}

interface FileChoice {
  id: string;
  filename: string;
  hasContent?: boolean;
  item?: FileItem;
}

async function findFiles(q: string): Promise<FileChoice[]> {
  const { files } = await listFiles({ q, limit: 12 });
  return files.filter((file) => file.id && file.filename).map((item) => ({
    id: item.id, filename: item.filename, hasContent: item.hasContent === true, item,
  }));
}

export function ReplyFileCard({
  actions, turnId, thread, initialBody, sources, accountId, onWorkspaceChanged, onOpenReply, onClose, onOpenFolder,
}: ReplyProps) {
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [body, setBody] = useState(initialBody ?? '');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<{ id: string; filename: string }>();
  const createdId = useRef<string | undefined>(undefined);
  const search = usePicker(query, findFiles, !!thread && !saved);
  const busy = actions.pending !== null;
  const choices = new Map<string, FileChoice>();
  if (!query.trim()) {
    for (const source of sources) {
      if (source.kind === 'file') choices.set(source.id, { id: source.id, filename: source.title, hasContent: source.hasContent });
    }
  }
  for (const row of search.rows) choices.set(row.id, row);
  const selected = choices.get(selectedId);
  const usable = selected && selected.hasContent !== false && (selected.item?.sizeBytes ?? 0) <= MAX_ATTACHMENT_TOTAL_BYTES;
  const canCompose = typeof onOpenReply === 'function';

  function prepare(mode: 'compose' | 'save') {
    if (!thread || !selected || !usable || saved) return;
    let phase: 'file' | 'headers' | 'draft' = 'file';
    void actions.run(turnId, async (signal) => {
      setError('');
      const file = selected.item ?? await getFile(selected.id);
      const attachment = await prepareReplyAttachment(file, signal);
      signal.throwIfAborted();
      if (mode === 'compose') {
        onOpenReply(thread.threadId, body, [attachment]);
        onClose();
        return;
      }
      phase = 'headers';
      const headers = await loadReplyHeaders(thread.threadId, accountId);
      signal.throwIfAborted();
      phase = 'draft';
      const draft = await saveDraft(createdId.current, { ...headers, body, attachments: [attachment] }, {
        signal, onCreated: (id) => { createdId.current = id; },
      });
      signal.throwIfAborted();
      setSaved({ id: draft.draftId, filename: attachment.filename });
      onWorkspaceChanged?.('mail');
    }, (cause) => {
      if (cause instanceof ApiError && cause.status === 413) {
        setError('The file is too large to attach. Choose a file up to 20 MiB.');
      } else if (phase === 'draft') {
        if (createdId.current) onWorkspaceChanged?.('mail');
        setError('Could not verify the saved reply and attachment. Check Drafts before sending.');
      } else if (phase === 'headers') {
        setError('Could not verify the reply recipients. Open the reply composer instead.');
      } else {
        setError('Could not load the complete file. Retry or choose another file.');
      }
    });
  }

  if (!thread) return <div role="status" className="qm-chat-card qm-review">Open the email you want to reply to, then choose Reply with file.</div>;
  if (saved) return (
    <div className="qm-chat-card qm-review" role="status">
      Reply with {saved.filename} saved to Drafts. Nothing was sent.
      {onOpenFolder && <button type="button" className="qm-chat-pill-btn" onClick={() => { onClose(); onOpenFolder('DRAFTS'); }}>Open Drafts</button>}
    </div>
  );

  return (
    <section className="qm-chat-card qm-review" aria-label="Reply with file">
      <div className="qm-chat-card-label">Reply with file</div>
      <strong>{thread.subject || '(no subject)'}</strong>
      <label className="qm-review-field">Find a file (up to 20 MiB)
        <input type="search" value={query} disabled={busy} maxLength={160} placeholder="Search Files"
          onChange={(e) => { setQuery(e.target.value); setSelectedId(''); setError(''); }} />
      </label>
      {search.failed ? (
        <div role="alert">Could not load files. <button type="button" className="qm-chat-pill-btn" onClick={search.retry}>Retry</button></div>
      ) : search.loading ? <span role="status">Looking up files…</span> : !choices.size && <span role="status">No matching files.</span>}
      {choices.size > 0 && (
        <div className="qm-review-options" role="radiogroup" aria-label="File to attach">
          {[...choices.values()].map((row) => {
            const tooLarge = (row.item?.sizeBytes ?? 0) > MAX_ATTACHMENT_TOTAL_BYTES;
            const unavailable = row.hasContent === false;
            return (
              <label key={row.id} className="qm-review-option">
                <input type="radio" name={`file-${turnId}`} checked={selectedId === row.id} disabled={busy || unavailable || tooLarge}
                  onChange={() => { setSelectedId(row.id); setError(''); }} />
                <span>
                  <strong>{row.filename}</strong>
                  <small>{unavailable ? 'Content unavailable' : tooLarge ? 'Exceeds 20 MiB' : row.item
                    ? `${formatFileSize(row.item.sizeBytes)} · ${row.item.subject || '(no subject)'}` : 'From sources'}</small>
                </span>
              </label>
            );
          })}
        </div>
      )}
      <label className="qm-review-field">Reply text
        <textarea rows={4} value={body} disabled={busy} onChange={(e) => setBody(e.target.value)} />
      </label>
      <div className="qm-chat-actions">
        <button type="button" className="qm-chat-pill-btn primary" disabled={busy || !usable || !canCompose} onClick={() => prepare('compose')}>Open reply composer</button>
        <button type="button" className="qm-chat-pill-btn" disabled={busy || !usable} onClick={() => prepare('save')}>Save as draft</button>
      </div>
      {!canCompose && <span role="status">The reply composer is unavailable in this view.</span>}
      {actions.pending === turnId && <span role="status">Preparing the attached reply…</span>}
      {error && <div role="alert" className="qm-quanty-error">{error}</div>}
    </section>
  );
}
