'use client';

/**
 * My Drive view of the Files module (QuantDrive first slice).
 * State and side effects live in `useDriveController`; `DriveView` only renders, so it can be
 * server-rendered in tests. The controller is created by FilesApp so uploads keep running while the
 * user switches between Attachments and My Drive.
 */
import { RotateCcw, CloudUpload, Download, HardDrive, Link2, RefreshCw, Trash2, Upload, UserPlus, X } from 'lucide-react';
import { Fragment, useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import DriveVersionsPanel from './DriveVersionsPanel';
import DriveAclPanel from './DriveAclPanel';
import DriveShareLinksPanel from './DriveShareLinksPanel';
import { ApiError } from '@/lib/api';
import { formatFileSize } from '@/lib/api-files';
import {
  DRIVE_MAX_UPLOAD_BYTES,
  DRIVE_SETUP_MESSAGE,
  deleteDriveFile,
  downloadDriveFile,
  driveErrorMessage,
  driveKind,
  driveViewState,
  filterDriveFiles,
  isDriveDisabled,
  isFinalUploadError,
  isUploadAborted,
  isUploadActive,
  listDriveFiles,
  pickQueuedUploads,
  quotaFraction,
  quotaLevel,
  quotaText,
  runDriveUpload,
  uploadPercent,
  uploadStatusText,
  type DriveFile,
  type DriveQuota,
  type DriveUploadJob,
  type UploadStatus,
} from '@/lib/api-drive';
import { formatFileDate, kindIcon } from './file-icons';

type Notify = (message: string, level?: 'info' | 'ok' | 'error') => void;

export interface UploadRow {
  id: string;
  name: string;
  size: number;
  loaded: number;
  status: UploadStatus;
  error?: string;
  /** The failure cannot be fixed by retrying the same file (SIZE_MISMATCH). */
  final?: boolean;
}

export interface DriveState {
  files: DriveFile[];
  quota: DriveQuota | null;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: string | null;
  /** 503 DRIVE_DISABLED: storage is not configured yet. */
  disabled: boolean;
  uploads: UploadRow[];
  busy: Readonly<Record<string, 'download' | 'delete'>>;
  reload: () => void;
  loadMore: () => void;
  addFiles: (files: File[]) => void;
  cancelUpload: (id: string) => void;
  retryUpload: (id: string) => void;
  dismissUpload: (id: string) => void;
  download: (file: DriveFile) => void;
  remove: (file: DriveFile) => void;
}

interface Runtime {
  file: File;
  job: DriveUploadJob;
  abort?: AbortController;
  running: boolean;
}

const DONE_DISMISS_MS = 5000;

export function useDriveController({ active, notify }: { active: boolean; notify: Notify }): DriveState {
  const [files, setFiles] = useState<DriveFile[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [quota, setQuota] = useState<DriveQuota | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [disabled, setDisabled] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [uploads, setUploads] = useState<UploadRow[]>([]);
  const [busy, setBusy] = useState<Record<string, 'download' | 'delete'>>({});

  const requestRef = useRef(0);
  const startedKeyRef = useRef(-1);
  const moreBusyRef = useRef(false);
  const seqRef = useRef(0);
  const runtimeRef = useRef(new Map<string, Runtime>());
  const timersRef = useRef(new Set<number>());
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  // First time the view is shown, and on every explicit reload.
  useEffect(() => {
    if (!active || startedKeyRef.current === reloadKey) return;
    startedKeyRef.current = reloadKey;
    const id = ++requestRef.current;
    setLoading(true);
    setError(null);
    void listDriveFiles()
      .then((page) => {
        if (id !== requestRef.current) return;
        setFiles(page.files);
        setNextCursor(page.nextCursor);
        if (page.quota) setQuota(page.quota);
        setDisabled(false);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (id !== requestRef.current) return;
        setLoading(false);
        if (isDriveDisabled(cause)) {
          setDisabled(true);
          setFiles([]);
          setNextCursor(null);
          return;
        }
        // A reload that fails for another reason must not keep showing the old "being set up" copy.
        setDisabled(false);
        setError(driveErrorMessage(cause));
      });
  }, [active, reloadKey]);

  const reload = useCallback(() => setReloadKey((value) => value + 1), []);

  const cursorRef = useRef(nextCursor);
  cursorRef.current = nextCursor;
  const loadMore = useCallback(() => {
    const cursor = cursorRef.current;
    if (!cursor || moreBusyRef.current) return;
    moreBusyRef.current = true;
    setLoadingMore(true);
    const id = requestRef.current;
    void listDriveFiles({ cursor })
      .then((page) => {
        if (id !== requestRef.current) return;
        setFiles((current) => {
          const seen = new Set(current.map((entry) => entry.id));
          return [...current, ...page.files.filter((entry) => !seen.has(entry.id))];
        });
        setNextCursor(page.nextCursor);
        if (page.quota) setQuota(page.quota);
      })
      .catch((cause: unknown) => notifyRef.current(driveErrorMessage(cause), 'error'))
      .finally(() => {
        moreBusyRef.current = false;
        setLoadingMore(false);
      });
  }, []);

  /* ---- uploads ---- */

  const patch = useCallback((id: string, change: Partial<UploadRow>) => {
    setUploads((current) => current.map((row) => (row.id === id ? { ...row, ...change } : row)));
  }, []);

  const dismissUpload = useCallback((id: string) => {
    runtimeRef.current.delete(id);
    setUploads((current) => current.filter((row) => row.id !== id));
  }, []);

  const startUpload = useCallback(
    (id: string) => {
      const runtime = runtimeRef.current.get(id);
      if (!runtime || runtime.running) return;
      runtime.running = true;
      const abort = new AbortController();
      runtime.abort = abort;
      const { file, job } = runtime;
      patch(id, { status: 'signing', error: undefined, loaded: job.putDone ? file.size : 0 });
      runDriveUpload(file, job, {
        signal: abort.signal,
        hooks: {
          onStage: (stage) => patch(id, { status: stage }),
          onProgress: (loaded) => patch(id, { loaded }),
        },
      })
        .then(({ file: saved, quota: next }) => {
          runtime.running = false;
          patch(id, { status: 'done', loaded: file.size });
          setFiles((current) => [saved, ...current.filter((entry) => entry.id !== saved.id)]);
          if (next) setQuota(next);
          notifyRef.current(`Uploaded “${saved.name}”`, 'ok');
          const timer = window.setTimeout(() => {
            timersRef.current.delete(timer);
            dismissUpload(id);
          }, DONE_DISMISS_MS);
          timersRef.current.add(timer);
        })
        .catch((cause: unknown) => {
          runtime.running = false;
          if (isUploadAborted(cause)) {
            patch(id, { status: 'canceled', error: undefined });
            return;
          }
          if (isDriveDisabled(cause)) setDisabled(true);
          patch(id, { status: 'error', error: driveErrorMessage(cause), final: isFinalUploadError(cause) });
        });
    },
    [dismissUpload, patch],
  );

  // At most three uploads run at once; the rest wait in the queue.
  useEffect(() => {
    for (const id of pickQueuedUploads(uploads)) startUpload(id);
  }, [uploads, startUpload]);

  // Leaving the page mid-upload loses the upload, so let the browser ask first.
  const hasWork = uploads.some((row) => row.status === 'queued' || isUploadActive(row.status));
  useEffect(() => {
    if (!hasWork) return;
    const warn = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasWork]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const addFiles = useCallback((list: File[]) => {
    if (list.length === 0) return;
    const rows: UploadRow[] = list.map((file) => {
      const id = `up-${++seqRef.current}`;
      runtimeRef.current.set(id, { file, job: { putDone: false }, running: false });
      const tooBig = file.size > DRIVE_MAX_UPLOAD_BYTES;
      return {
        id,
        name: file.name || 'Untitled',
        size: file.size,
        loaded: 0,
        status: tooBig ? 'error' : 'queued',
        error: tooBig ? 'Too large for Drive (5 GB maximum).' : undefined,
      };
    });
    setUploads((current) => [...current, ...rows]);
  }, []);

  const cancelUpload = useCallback(
    (id: string) => {
      const runtime = runtimeRef.current.get(id);
      if (runtime?.running) {
        runtime.abort?.abort();
        return;
      }
      patch(id, { status: 'canceled', error: undefined });
    },
    [patch],
  );

  const retryUpload = useCallback(
    (id: string) => {
      const runtime = runtimeRef.current.get(id);
      if (!runtime || runtime.running || runtime.file.size > DRIVE_MAX_UPLOAD_BYTES) return;
      patch(id, { status: 'queued', error: undefined, final: undefined, loaded: runtime.job.putDone ? runtime.file.size : 0 });
    },
    [patch],
  );

  /* ---- row actions ---- */

  const setBusyFor = useCallback((id: string, action: 'download' | 'delete' | null) => {
    setBusy((current) => {
      const next = { ...current };
      if (action) next[id] = action;
      else delete next[id];
      return next;
    });
  }, []);

  const download = useCallback(
    (file: DriveFile) => {
      setBusyFor(file.id, 'download');
      downloadDriveFile(file)
        .catch((cause: unknown) => notifyRef.current(driveErrorMessage(cause), 'error'))
        .finally(() => setBusyFor(file.id, null));
    },
    [setBusyFor],
  );

  const remove = useCallback(
    (file: DriveFile) => {
      setBusyFor(file.id, 'delete');
      const removeLocally = (): void => {
        setFiles((current) => current.filter((entry) => entry.id !== file.id));
        setQuota((current) =>
          current
            ? { ...current, used: Math.max(0, current.used - file.size), available: current.available + file.size }
            : current,
        );
      };
      deleteDriveFile(file.id)
        .then(() => {
          removeLocally();
          notifyRef.current(`Deleted “${file.name}”`, 'ok');
        })
        .catch((cause: unknown) => {
          if (cause instanceof ApiError && cause.code === 'FILE_NOT_FOUND') {
            removeLocally();
            return;
          }
          notifyRef.current(driveErrorMessage(cause), 'error');
        })
        .finally(() => setBusyFor(file.id, null));
    },
    [setBusyFor],
  );

  return {
    files,
    quota,
    loading,
    loadingMore,
    hasMore: nextCursor !== null,
    error,
    disabled,
    uploads,
    busy,
    reload,
    loadMore,
    addFiles,
    cancelUpload,
    retryUpload,
    dismissUpload,
    download,
    remove,
  };
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

export function QuotaBar({ quota }: { quota: DriveQuota }): ReactElement {
  const percent = Math.round(quotaFraction(quota) * 100);
  const text = quotaText(quota);
  return (
    <div className="qf-quota" data-level={quotaLevel(quota)}>
      <div className="qf-quota-text">
        <HardDrive size={14} aria-hidden="true" />
        <span>{text}</span>
      </div>
      <div
        className="qf-bar"
        role="progressbar"
        aria-label="Storage used"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={text}
      >
        <span style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

function UploadItem({
  row,
  onCancel,
  onRetry,
  onDismiss,
}: {
  row: UploadRow;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onDismiss: (id: string) => void;
}): ReactElement {
  const percent = uploadPercent(row);
  const inFlight = row.status === 'queued' || isUploadActive(row.status);
  const canCancel = row.status === 'queued' || row.status === 'signing' || row.status === 'uploading';
  const canRetry = (row.status === 'error' || row.status === 'canceled') && !row.final && row.size <= DRIVE_MAX_UPLOAD_BYTES;
  return (
    <li className="qf-upload" data-status={row.status}>
      <span className={`qf-ico qf-k-${driveKind('', row.name)}`}>{kindIcon(driveKind('', row.name))}</span>
      <div className="qf-up-main">
        <span className="qf-name" title={row.name}>
          {row.name}
        </span>
        {inFlight ? (
          <div
            className="qf-bar"
            role="progressbar"
            aria-label={`Uploading ${row.name}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <span style={{ width: `${percent}%` }} />
          </div>
        ) : null}
        <span className="qf-up-status" role={row.status === 'error' ? 'alert' : undefined}>
          {uploadStatusText(row)}
        </span>
      </div>
      <div className="qf-up-actions">
        {canCancel ? (
          <button type="button" className="qf-icon-btn" aria-label={`Cancel upload of ${row.name}`} title="Cancel" onClick={() => onCancel(row.id)}>
            <X size={16} />
          </button>
        ) : null}
        {canRetry ? (
          <button type="button" className="qf-icon-btn" aria-label={`Retry upload of ${row.name}`} title="Retry" onClick={() => onRetry(row.id)}>
            <RotateCcw size={16} />
          </button>
        ) : null}
        {!inFlight ? (
          <button type="button" className="qf-icon-btn" aria-label={`Dismiss ${row.name}`} title="Dismiss" onClick={() => onDismiss(row.id)}>
            <X size={16} />
          </button>
        ) : null}
      </div>
    </li>
  );
}

function DriveRow({
  file,
  busy,
  confirming,
  onAskDelete,
  onCancelDelete,
  onDownload,
  onDelete,
  onShowVersions,
  onShowShare,
  onShowLinks,
}: {
  file: DriveFile;
  busy: 'download' | 'delete' | undefined;
  confirming: boolean;
  onAskDelete: (id: string) => void;
  onCancelDelete: () => void;
  onDownload: (file: DriveFile) => void;
  onDelete: (file: DriveFile) => void;
  onShowVersions: (file: DriveFile) => void;
  onShowShare: (file: DriveFile) => void;
  onShowLinks: (file: DriveFile) => void;
}): ReactElement {
  const kind = driveKind(file.mime, file.name);
  return (
    <li className="qf-drow" data-drive-id={file.id}>
      <span className="qf-c-name">
        <span className={`qf-ico qf-k-${kind}`}>{kindIcon(kind)}</span>
        <span className="qf-name-text">
          <span className="qf-name" title={file.name}>
            {file.name}
          </span>
          <span className="qf-meta-sm">
            {formatFileSize(file.size)} · {formatFileDate(file.createdAt)}
          </span>
        </span>
      </span>
      <span className="qf-c-date">{formatFileDate(file.createdAt)}</span>
      <span className="qf-c-size">{formatFileSize(file.size)}</span>
      <span className="qf-dactions">
        {confirming ? (
          <>
            <button type="button" className="qf-btn qf-danger" disabled={busy === 'delete'} onClick={() => onDelete(file)}>
              {busy === 'delete' ? 'Deleting…' : 'Delete'}
            </button>
            <button type="button" className="qf-btn" onClick={onCancelDelete}>
              Keep
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="qf-icon-btn"
              aria-label={`Share ${file.name}`}
              title="Sharing"
              disabled={file.status !== 'ready' || busy !== undefined}
              onClick={() => onShowShare(file)}
            >
              <UserPlus size={16} />
            </button>
            <button
              type="button"
              className="qf-icon-btn"
              aria-label={`Share link for ${file.name}`}
              title="Share link"
              disabled={file.status !== 'ready' || busy !== undefined}
              onClick={() => onShowLinks(file)}
            >
              <Link2 size={16} />
            </button>
            <button
              type="button"
              className="qf-icon-btn"
              aria-label={`Versions of ${file.name}`}
              title="Version history"
              disabled={file.status !== 'ready' || busy !== undefined}
              onClick={() => onShowVersions(file)}
            >
              <RotateCcw size={16} />
            </button>
            <button
              type="button"
              className="qf-icon-btn"
              aria-label={`Download ${file.name}`}
              title="Download"
              disabled={file.status !== 'ready' || busy === 'download'}
              onClick={() => onDownload(file)}
            >
              <Download size={16} />
            </button>
            <button
              type="button"
              className="qf-icon-btn qf-icon-danger"
              aria-label={`Delete ${file.name}`}
              title="Delete"
              disabled={busy !== undefined}
              onClick={() => onAskDelete(file.id)}
            >
              <Trash2 size={16} />
            </button>
          </>
        )}
      </span>
    </li>
  );
}

export interface DriveViewProps {
  drive: DriveState;
  /** Name filter. The server has no search yet, so it applies to the loaded files. */
  query: string;
  onUpload: () => void;
}

/** Content of the scrolling `.qf-list` that FilesApp owns, so scroll chrome and paging stay in one place. */
export default function DriveView({ drive, query, onUpload }: DriveViewProps): ReactElement {
  const [confirmId, setConfirmId] = useState<string | null>(null);
  // File whose version history is open (B2a). One at a time keeps the list simple.
  const [versionsFileId, setVersionsFileId] = useState<string | null>(null);
  // File whose sharing panel is open (B2b).
  const [shareFileId, setShareFileId] = useState<string | null>(null);
  // File whose share-link panel is open (B2c).
  const [linkFileId, setLinkFileId] = useState<string | null>(null);
  // Row whose delete confirmation was dismissed (Keep or Escape): focus returns to its Delete button.
  const focusBackRef = useRef<string | null>(null);
  const dismissConfirm = useCallback(() => {
    focusBackRef.current = confirmId;
    setConfirmId(null);
  }, [confirmId]);
  useEffect(() => {
    const id = focusBackRef.current;
    if (confirmId !== null || !id) return;
    focusBackRef.current = null;
    document.querySelector<HTMLElement>(`[data-drive-id="${CSS.escape(id)}"] .qf-icon-danger`)?.focus();
  }, [confirmId]);
  const visible = filterDriveFiles(drive.files, query);
  const hasUploads = drive.uploads.length > 0;
  const state = driveViewState({
    loading: drive.loading,
    disabled: drive.disabled,
    error: drive.error,
    fileCount: drive.files.length,
    visibleCount: visible.length,
    uploadCount: drive.uploads.length,
  });

  let body: ReactElement;
  if (state === 'loading') {
    body = (
      <ul className="qf-skeleton" aria-busy="true" aria-label="Loading Drive">
        {Array.from({ length: 6 }, (_, index) => (
          <li key={index}>
            <span className="qf-sk-box" />
            <span className="qf-sk-lines">
              <span />
              <span />
            </span>
          </li>
        ))}
      </ul>
    );
  } else if (state === 'disabled') {
    body = (
      <div className="qf-state" role="status">
        <HardDrive size={30} aria-hidden="true" />
        <p className="qf-state-title">{DRIVE_SETUP_MESSAGE}</p>
        <p>Storage is not switched on yet. Check back soon.</p>
        <button type="button" className="qf-btn" onClick={drive.reload}>
          <RefreshCw size={14} /> Check again
        </button>
      </div>
    );
  } else if (state === 'error') {
    body = (
      <div className="qf-state" role="alert">
        <p className="qf-state-title">Could not load Drive</p>
        <p>{drive.error}</p>
        <button type="button" className="qf-btn" onClick={drive.reload}>
          <RefreshCw size={14} /> Retry
        </button>
      </div>
    );
  } else if (state === 'no-match') {
    body = (
      <div className="qf-state">
        <p className="qf-state-title">No files match</p>
        <p>Nothing in the loaded files has that name. Try a different search.</p>
      </div>
    );
  } else if (state === 'uploads-only') {
    body = <></>;
  } else if (state === 'empty') {
    body = (
      <div className="qf-state">
        <CloudUpload size={30} aria-hidden="true" />
        <p className="qf-state-title">Your Drive is empty</p>
        <p>Upload files to keep them here and open them from any device.</p>
        <p className="qf-drop-hint">You can also drag files into this window.</p>
        <button type="button" className="qf-btn qf-primary" onClick={onUpload}>
          <Upload size={15} /> Upload files
        </button>
      </div>
    );
  } else {
    body = (
      <>
        <div className="qf-table">
          <div className="qf-drow qf-head" aria-hidden="true">
            <span className="qf-c-name">Name</span>
            <span className="qf-c-date">Added</span>
            <span className="qf-c-size">Size</span>
            <span className="qf-dactions" />
          </div>
          <ul className="qf-rows" aria-label="My Drive files">
            {visible.map((file) => (
              <Fragment key={file.id}>
                <DriveRow
                  file={file}
                  busy={drive.busy[file.id]}
                  confirming={confirmId === file.id}
                  onAskDelete={setConfirmId}
                  onCancelDelete={dismissConfirm}
                  onDownload={drive.download}
                  onDelete={(target) => {
                    setConfirmId(null);
                    drive.remove(target);
                  }}
                  onShowVersions={(target) => setVersionsFileId((current) => (current === target.id ? null : target.id))}
                  onShowShare={(target) => setShareFileId((current) => (current === target.id ? null : target.id))}
                  onShowLinks={(target) => setLinkFileId((current) => (current === target.id ? null : target.id))}
                />
                {versionsFileId === file.id ? (
                  <li className="qf-versions-host">
                    <DriveVersionsPanel
                      fileId={file.id}
                      fileName={file.name}
                      onClose={() => setVersionsFileId(null)}
                      onRestored={() => drive.reload()}
                    />
                  </li>
                ) : null}
                {shareFileId === file.id ? (
                  <li className="qf-acl-host">
                    <DriveAclPanel fileId={file.id} fileName={file.name} onClose={() => setShareFileId(null)} />
                  </li>
                ) : null}
                {linkFileId === file.id ? (
                  <li className="qf-acl-host">
                    <DriveShareLinksPanel fileId={file.id} fileName={file.name} onClose={() => setLinkFileId(null)} />
                  </li>
                ) : null}
              </Fragment>
            ))}
          </ul>
        </div>
        {drive.hasMore ? (
          <div className="qf-more">
            <button type="button" className="qf-btn" disabled={drive.loadingMore} onClick={drive.loadMore}>
              {drive.loadingMore ? 'Loading…' : 'Load more'}
            </button>
          </div>
        ) : null}
      </>
    );
  }

  // Escape closes the delete confirmation.
  useEffect(() => {
    if (!confirmId) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') dismissConfirm();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [confirmId, dismissConfirm]);

  return (
    <div className="qf-drive">
      {drive.quota && !drive.disabled ? <QuotaBar quota={drive.quota} /> : null}
      {hasUploads ? (
        <ul className="qf-uploads" aria-label="Uploads">
          {drive.uploads.map((row) => (
            <UploadItem key={row.id} row={row} onCancel={drive.cancelUpload} onRetry={drive.retryUpload} onDismiss={drive.dismissUpload} />
          ))}
        </ul>
      ) : null}
      {body}
    </div>
  );
}
