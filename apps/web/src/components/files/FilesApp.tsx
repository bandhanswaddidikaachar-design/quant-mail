'use client';

/**
 * Files module (attachments across mail). Owned by the web people/files workstream.
 * Root class: .qm-files (styles/files.css).
 */
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Download,
  ExternalLink,
  Mail,
  Paperclip,
  RefreshCw,
  Search,
  Send,
  Upload,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FILES_SORT_OPTIONS,
  canInlinePdf,
  filesChromeOnEpoch,
  fileDetailDate,
  fileRowLabel,
  filesCountText,
  parseSortOption,
  shouldLoadMore,
  sortOptionValue,
} from '@/lib/files-view';
import type { SuiteAppProps } from '@/lib/app-shell';
import { createScrollChromeState, stepScrollChrome } from '@/lib/scroll-chrome';
import {
  FILES_PAGE_SIZE,
  blobToBase64,
  downloadFile,
  fetchFileBlob,
  filesErrorMessage,
  formatFileSize,
  listFiles,
  previewKind,
  TEXT_PREVIEW_MAX_BYTES,
  type FileDirection,
  type FileItem,
  type FileKind,
  type FileOrder,
  type FileSort,
} from '@/lib/api-files';
import { filesFromDataTransfer } from '@/lib/api-drive';
import DriveView, { useDriveController } from './DriveView';
import { formatFileDate, kindIcon } from './file-icons';

type FilesView = 'attachments' | 'drive';

const VIEWS: { label: string; value: FilesView }[] = [
  { label: 'Attachments', value: 'attachments' },
  { label: 'My Drive', value: 'drive' },
];

const KIND_CHIPS: { label: string; kind: FileKind | undefined }[] = [
  { label: 'All', kind: undefined },
  { label: 'Images', kind: 'image' },
  { label: 'Documents', kind: 'document' },
  { label: 'PDFs', kind: 'pdf' },
  { label: 'Spreadsheets', kind: 'spreadsheet' },
  { label: 'Presentations', kind: 'presentation' },
];

const DIRECTIONS: { label: string; value: FileDirection | undefined }[] = [
  { label: 'All', value: undefined },
  { label: 'Received', value: 'received' },
  { label: 'Sent', value: 'sent' },
];

const SORT_LABELS: Record<FileSort, string> = { date: 'Date', name: 'Name', size: 'Size' };

/** Largest file Share will attach. Larger files fall back to a subject-only draft. */
const MAX_SHARE_BYTES = 5 * 1024 * 1024;

const formatDate = formatFileDate;

/**
 * Opens a PDF blob in the browser's own viewer in a new tab. The viewer runs in the browser's PDF
 * process, outside this page, so no script from the file can reach the app's origin or its token.
 */
function openPdfPreview(url: string | null): void {
  if (!url) return;
  window.open(url, '_blank', 'noopener,noreferrer');
}

function fromLabel(file: FileItem): string {
  return file.from.name?.trim() || file.from.address;
}

export default function FilesApp(props: SuiteAppProps) {
  const { onCompose, onNavigate, onNotify, onChromeHiddenChange, refreshToken, phoneLead, searchQuery, chromeEpoch } = props;
  const [query, setQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const scrollChromeRef = useRef(createScrollChromeState());
  const [debounced, setDebounced] = useState('');
  const [kind, setKind] = useState<FileKind | undefined>(undefined);
  const [direction, setDirection] = useState<FileDirection | undefined>(undefined);
  const [sort, setSort] = useState<FileSort>('date');
  const [order, setOrder] = useState<FileOrder>('desc');
  const [files, setFiles] = useState<FileItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<FileItem | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [sharing, setSharing] = useState(false);
  const [view, setView] = useState<FilesView>('attachments');
  const viewRef = useRef(view);
  viewRef.current = view;
  const [dragging, setDragging] = useState(false);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [preview, setPreview] = useState<{
    id: string;
    url: string | null;
    text?: string;
    truncated?: boolean;
    error: string | null;
    loading: boolean;
  } | null>(null);
  const requestRef = useRef(0);
  const notifyRef = useRef(onNotify);
  notifyRef.current = onNotify;

  const notify = useCallback((message: string, level?: 'info' | 'ok' | 'error') => {
    notifyRef.current?.(message, level);
  }, []);

  // My Drive. The controller lives here so uploads keep running while the user switches views.
  const drive = useDriveController({ active: view === 'drive', notify });
  const { addFiles: addDriveFiles, reload: reloadDrive } = drive;

  const showView = useCallback((next: FilesView) => {
    setView(next);
    if (next === 'drive') setSelected(null);
    const list = listRef.current;
    if (list) list.scrollTop = 0;
  }, []);

  const chooseFiles = useCallback(() => {
    setView('drive');
    setSelected(null);
    fileInputRef.current?.click();
  }, []);

  const onFilesPicked = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const picked = Array.from(event.target.files ?? []);
      event.target.value = '';
      if (picked.length > 0) addDriveFiles(picked);
    },
    [addDriveFiles],
  );

  const dragHasFiles = (event: React.DragEvent): boolean => Array.from(event.dataTransfer?.types ?? []).includes('Files');
  const onDragEnter = (event: React.DragEvent) => {
    if (!dragHasFiles(event)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  };
  const onDragOver = (event: React.DragEvent) => {
    if (!dragHasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (event: React.DragEvent) => {
    if (!dragHasFiles(event)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };
  const onDrop = (event: React.DragEvent) => {
    if (!dragHasFiles(event)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    const { files: dropped, skippedFolders } = filesFromDataTransfer(event.dataTransfer);
    if (skippedFolders > 0) notify('Folders can’t be uploaded yet. Drop files instead.', 'info');
    if (dropped.length === 0) return;
    setView('drive');
    setSelected(null);
    addDriveFiles(dropped);
  };

  // Suite search picked a file: filter the list to its name, then select it once loaded.
  const { target, onTargetHandled } = props;
  const fileTarget = target?.kind === 'file' ? target : null;
  const fileTargetId = fileTarget?.id ?? null;
  const fileTargetName = fileTarget?.name ?? '';
  const pendingFileRef = useRef<string | null>(null);
  useEffect(() => {
    if (!fileTargetId) return;
    pendingFileRef.current = fileTargetId;
    setView('attachments');
    setKind(undefined);
    setDirection(undefined);
    setQuery(fileTargetName);
    setDebounced(fileTargetName);
  }, [fileTargetId, fileTargetName]);

  useEffect(() => {
    const wanted = pendingFileRef.current;
    if (!wanted || loading) return;
    const match = files.find((file) => file.id === wanted);
    if (!match && debounced !== fileTargetName) return;
    pendingFileRef.current = null;
    if (match) setSelected(match);
    else notify(`Couldn’t find “${fileTargetName || 'that file'}”.`, 'info');
    onTargetHandled?.();
  }, [debounced, fileTargetName, files, loading, notify, onTargetHandled]);

  // On phones the bottom search pill is the only search field. Its text drives this list's filter through
  // the same 250 ms debounce as typing here. Undefined means the shell shows no pill, so nothing changes.
  useEffect(() => {
    if (searchQuery === undefined) return;
    setQuery(searchQuery);
  }, [searchQuery]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const id = ++requestRef.current;
    setLoading(true);
    setError(null);
    void listFiles({ q: debounced, kind, direction, sort, order, limit: FILES_PAGE_SIZE, offset: 0 })
      .then((page) => {
        if (id !== requestRef.current) return;
        setFiles(page.files);
        setTotal(page.total);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (id !== requestRef.current) return;
        setFiles([]);
        setTotal(0);
        setError(filesErrorMessage(cause));
        setLoading(false);
      });
  }, [debounced, kind, direction, sort, order, reloadKey]);

  const hasMoreRef = useRef(false);
  const busyRef = useRef(false);
  const driveBusyRef = useRef(false);
  driveBusyRef.current = drive.loadingMore;
  hasMoreRef.current =
    view === 'drive' ? !drive.loading && !drive.error && !drive.disabled && drive.hasMore : !loading && !error && files.length < total;

  async function loadMore() {
    if (busyRef.current || loadingMore || files.length >= total) return;
    const id = requestRef.current;
    busyRef.current = true;
    setLoadingMore(true);
    try {
      const page = await listFiles({ q: debounced, kind, direction, sort, order, limit: FILES_PAGE_SIZE, offset: files.length });
      if (id !== requestRef.current) return;
      setFiles((current) => {
        const seen = new Set(current.map((entry) => entry.id));
        return [...current, ...page.files.filter((entry) => !seen.has(entry.id))];
      });
      setTotal(page.total);
    } catch (cause) {
      notify(filesErrorMessage(cause), 'error');
    } finally {
      busyRef.current = false;
      setLoadingMore(false);
    }
  }

  // Preview: fetch bytes with auth, show through a blob object URL, revoke on change.
  const selectedId = selected?.id;
  const selectedPreviewable = selected ? previewKind(selected) !== null && selected.hasContent : false;

  useEffect(() => {
    if (searchFocused) {
      scrollChromeRef.current = createScrollChromeState();
      onChromeHiddenChange?.(false);
    }
  }, [onChromeHiddenChange, searchFocused]);

  useEffect(() => {
    scrollChromeRef.current = createScrollChromeState();
    onChromeHiddenChange?.(false);
  }, [direction, kind, onChromeHiddenChange, order, sort]);

  // External workspace write (e.g. Quanty MCP tool): refetch files.
  const refreshSeenRef = useRef(refreshToken);
  useEffect(() => {
    if (refreshSeenRef.current === refreshToken) return;
    refreshSeenRef.current = refreshToken;
    setReloadKey((n) => n + 1);
    reloadDrive();
  }, [refreshToken, reloadDrive]);

  const handleFilesScroll = useCallback(
    (event: React.UIEvent<HTMLElement>) => {
      const el = event.currentTarget;
      const prev = scrollChromeRef.current;
      const next = stepScrollChrome(prev, el.scrollTop, {
        lockedVisible: searchFocused,
        maxScrollTop: el.scrollHeight - el.clientHeight,
      });
      scrollChromeRef.current = next;
      if (next.hidden !== prev.hidden) {
        onChromeHiddenChange?.(next.hidden);
      }
    },
    [onChromeHiddenChange, searchFocused],
  );

  // The list also loads the next page near the bottom, like the native Files tab (onEndReached).
  const loadMoreRef = useRef<() => void>(() => undefined);
  loadMoreRef.current = () => (viewRef.current === 'drive' ? drive.loadMore() : void loadMore());
  const handleListScroll = useCallback(
    (event: React.UIEvent<HTMLElement>) => {
      handleFilesScroll(event);
      const el = event.currentTarget;
      if (
        shouldLoadMore({
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          hasMore: hasMoreRef.current,
          busy: viewRef.current === 'drive' ? driveBusyRef.current : busyRef.current,
        })
      ) {
        loadMoreRef.current();
      }
    },
    [handleFilesScroll],
  );
  useEffect(() => {
    if (!selected || !selectedId) {
      setPreview(null);
      return;
    }
    if (!selectedPreviewable) {
      setPreview({ id: selectedId, url: null, error: null, loading: false });
      return;
    }
    let cancelled = false;
    let created: string | null = null;
    setPreview({ id: selectedId, url: null, error: null, loading: true });
    const isText = previewKind(selected) === 'text';
    void fetchFileBlob(selected)
      .then(async (blob) => {
        if (cancelled) return;
        if (isText) {
          const text = await blob.slice(0, TEXT_PREVIEW_MAX_BYTES).text();
          if (cancelled) return;
          setPreview({ id: selectedId, url: null, text, truncated: blob.size > TEXT_PREVIEW_MAX_BYTES, error: null, loading: false });
          return;
        }
        created = URL.createObjectURL(blob);
        setPreview({ id: selectedId, url: created, error: null, loading: false });
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setPreview({ id: selectedId, url: null, error: filesErrorMessage(cause), loading: false });
      });
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, selectedPreviewable]);

  async function onDownload(file: FileItem) {
    try {
      await downloadFile(file);
    } catch (cause) {
      notify(filesErrorMessage(cause), 'error');
    }
  }

  async function onShare(file: FileItem) {
    if (!onCompose) return;
    setSharing(true);
    try {
      if (file.hasContent && file.sizeBytes <= MAX_SHARE_BYTES) {
        const blob = await fetchFileBlob(file, true);
        const contentBase64 = await blobToBase64(blob);
        onCompose({
          subject: file.filename,
          attachments: [
            {
              filename: file.filename,
              contentType: file.contentType || 'application/octet-stream',
              sizeBytes: blob.size,
              contentBase64,
            },
          ],
        });
        return;
      }
      notify(
        file.hasContent ? 'This file is too large to attach here. Opening a draft without it.' : 'The file content is not available. Opening a draft without it.',
        'info',
      );
      onCompose({ subject: file.filename || file.subject });
    } catch (cause) {
      notify(`${filesErrorMessage(cause)} Opening a draft without the file.`, 'error');
      onCompose({ subject: file.filename || file.subject });
    } finally {
      setSharing(false);
    }
  }

  // Phone list -> preview is a page swap. Show the chrome on the way in and out, put focus on the
  // preview heading, and bring the list back at the row the user left.
  const listRef = useRef<HTMLDivElement | null>(null);
  const previewRef = useRef<HTMLElement | null>(null);
  const listScrollRef = useRef(0);
  const previewHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const lastRowRef = useRef<string | null>(null);
  const openFile = useCallback((file: FileItem) => {
    listScrollRef.current = listRef.current?.scrollTop ?? 0;
    lastRowRef.current = file.id;
    setSelected(file);
  }, []);
  const closePreview = useCallback(() => setSelected(null), []);
  useEffect(() => {
    scrollChromeRef.current = createScrollChromeState();
    onChromeHiddenChange?.(false);
    // Only the phone layout swaps pages; on desktop the list stays put and keeps focus.
    const phone = typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches;
    if (selectedId) {
      if (phone) previewHeadingRef.current?.focus({ preventScroll: true });
      return;
    }
    const list = listRef.current;
    if (!list) return;
    if (phone) list.scrollTop = listScrollRef.current;
    const id = lastRowRef.current;
    if (id) list.querySelector<HTMLElement>(`[data-file-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
  }, [onChromeHiddenChange, selectedId]);

  // The shell forced the chrome back (chromeEpoch advanced): rebase this controller at the visible
  // scroller's real position so the next scroll down can hide again. No report; the shell is shown.
  const chromeEpochSeen = useRef(chromeEpoch);
  useEffect(() => {
    const scroller = [previewRef.current, listRef.current].find((el) => el !== null && el.clientHeight > 0);
    const next = filesChromeOnEpoch(chromeEpochSeen.current, chromeEpoch, scrollChromeRef.current, scroller?.scrollTop ?? 0);
    chromeEpochSeen.current = next.seen;
    scrollChromeRef.current = next.state;
  }, [chromeEpoch]);

  const pdfInline = typeof navigator === 'undefined' ? true : canInlinePdf(navigator as { pdfViewerEnabled?: boolean });

  const reload = useCallback(() => setReloadKey((value) => value + 1), []);
  const filtering = debounced.trim() !== '' || kind !== undefined || direction !== undefined;
  const hasMore = files.length < total;
  const activePreview = preview && selected && preview.id === selected.id ? preview : null;
  const kindLabel = useMemo(() => KIND_CHIPS.find((chip) => chip.kind === kind)?.label ?? 'All', [kind]);
  const previewOpen = view === 'attachments' && selected !== null;
  const previewUrl = activePreview?.url ?? null;

  return (
    <section
      className={`qm-files${previewOpen ? ' qf-show-preview' : ''}`}
      aria-label="Files"
      data-pill={searchQuery !== undefined ? 'on' : undefined}
      data-view={view}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <header className="qf-toolbar">
        {/* Phone header: the suite top bar is gone on phones, so the account menu and title live here. */}
        <div className="qf-phone-head">
          {phoneLead}
          <h1 className="qf-phone-title">Files</h1>
        </div>
        <div className="qf-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            placeholder="Search files"
            aria-label="Search files"
            value={query}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setSearchFocused(false)}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <button type="button" className="qf-icon-btn" aria-label="Clear search" onClick={() => setQuery('')}>
              <X size={14} />
            </button>
          ) : null}
        </div>

        <div className="qf-seg qf-view-seg" role="group" aria-label="Files view">
          {VIEWS.map((entry) => (
            <button
              type="button"
              key={entry.value}
              className={view === entry.value ? 'qf-on' : undefined}
              aria-pressed={view === entry.value}
              onClick={() => showView(entry.value)}
            >
              {entry.label}
            </button>
          ))}
        </div>

        {view === 'attachments' ? (
        <>
        <div className="qf-seg" role="group" aria-label="Direction">
          {DIRECTIONS.map((entry) => (
            <button
              type="button"
              key={entry.label}
              className={direction === entry.value ? 'qf-on' : undefined}
              aria-pressed={direction === entry.value}
              onClick={() => setDirection(entry.value)}
            >
              {entry.label}
            </button>
          ))}
        </div>

        <label className="qf-sort-phone">
          <span className="qf-sr-only">Sort files</span>
          <select
            aria-label="Sort files"
            value={sortOptionValue(sort, order)}
            onChange={(event) => {
              const next = parseSortOption(event.target.value);
              setSort(next.sort);
              setOrder(next.order);
            }}
          >
            {FILES_SORT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        </>
        ) : null}

        <div className="qf-toolbar-end">
        {view === 'attachments' ? (
        <div className="qf-sort">
          <label>
            Sort
            <select value={sort} onChange={(event) => setSort(event.target.value as FileSort)}>
              {(Object.keys(SORT_LABELS) as FileSort[]).map((key) => (
                <option key={key} value={key}>
                  {SORT_LABELS[key]}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="qf-icon-btn"
            aria-label={order === 'desc' ? 'Sorted descending. Switch to ascending' : 'Sorted ascending. Switch to descending'}
            onClick={() => setOrder(order === 'desc' ? 'asc' : 'desc')}
          >
            {order === 'desc' ? <ArrowDown size={15} /> : <ArrowUp size={15} />}
          </button>
        </div>
        ) : null}
          <button type="button" className="qf-btn qf-primary qf-upload-btn" onClick={chooseFiles}>
            <Upload size={15} aria-hidden="true" /> Upload
          </button>
        </div>
      </header>

      {view === 'attachments' ? (
      <div className="qf-chips" role="group" aria-label="File type">
        {KIND_CHIPS.map((chip) => (
          <button
            type="button"
            key={chip.label}
            className={`qf-chip${kind === chip.kind ? ' qf-on' : ''}`}
            aria-pressed={kind === chip.kind}
            onClick={() => setKind(chip.kind)}
          >
            {chip.label}
          </button>
        ))}
        {!loading && !error ? (
          <span className="qf-count" role="status">
            {filesCountText(total)}
          </span>
        ) : null}
      </div>
      ) : null}

      <div className="qf-body">
        <div className="qf-list" ref={listRef} onScroll={handleListScroll}>
          {view === 'drive' ? (
            <DriveView drive={drive} query={query} onUpload={chooseFiles} />
          ) : loading ? (
            <ul className="qf-skeleton" aria-busy="true" aria-label="Loading files">
              {Array.from({ length: 8 }, (_, index) => (
                <li key={index}>
                  <span className="qf-sk-box" />
                  <span className="qf-sk-lines">
                    <span />
                    <span />
                  </span>
                </li>
              ))}
            </ul>
          ) : error ? (
            <div className="qf-state" role="alert">
              <p className="qf-state-title">Could not load files</p>
              <p>{error}</p>
              <button type="button" className="qf-btn" onClick={reload}>
                <RefreshCw size={14} /> Retry
              </button>
            </div>
          ) : files.length === 0 ? (
            <div className="qf-state">
              <Paperclip size={30} aria-hidden="true" />
              <p className="qf-state-title">{filtering ? 'No files match' : 'No files yet'}</p>
              <p>
                {filtering
                  ? `Nothing found${kind ? ` in ${kindLabel.toLowerCase()}` : ''}. Try a different search or filter.`
                  : 'Attachments you send and receive in mail will show up here.'}
              </p>
            </div>
          ) : (
            <>
              <div className="qf-table">
                {/* Visual column labels only; each row button carries its own full name. */}
                <div className="qf-row qf-head" aria-hidden="true">
                  <span className="qf-c-name">Name</span>
                  <span className="qf-c-from">From</span>
                  <span className="qf-c-subject">Subject</span>
                  <span className="qf-c-date">Date</span>
                  <span className="qf-c-size">Size</span>
                </div>
                <ul className="qf-rows" aria-label="Files">
                {files.map((file) => (
                  <li key={file.id}>
                  <button
                    type="button"
                    data-file-id={file.id}
                    className={`qf-row qf-item${selected?.id === file.id ? ' qf-selected' : ''}`}
                    aria-current={selected?.id === file.id ? 'true' : undefined}
                    aria-label={fileRowLabel({
                      filename: file.filename,
                      direction: file.direction,
                      from: fromLabel(file),
                      date: formatDate(file.date),
                      size: formatFileSize(file.sizeBytes),
                    })}
                    onClick={() => openFile(file)}
                  >
                    <span className="qf-c-name">
                      <span className={`qf-ico qf-k-${file.kind}`}>{kindIcon(file.kind)}</span>
                      <span className="qf-name-text">
                        <span className="qf-name" title={file.filename}>{file.filename}</span>
                        <span className="qf-meta-sm">
                          {fromLabel(file)} · {formatDate(file.date)} · {formatFileSize(file.sizeBytes)}
                        </span>
                      </span>
                    </span>
                    <span className="qf-c-from" title={file.from.address}>
                      {file.direction === 'sent' ? <Send size={12} aria-hidden="true" /> : null}
                      {fromLabel(file)}
                    </span>
                    <span className="qf-c-subject" title={file.subject}>
                      {file.subject || '(no subject)'}
                    </span>
                    <span className="qf-c-date">{formatDate(file.date)}</span>
                    <span className="qf-c-size">{formatFileSize(file.sizeBytes)}</span>
                  </button>
                  </li>
                ))}
                </ul>
              </div>
              {hasMore ? (
                <div className="qf-more">
                  <button type="button" className="qf-btn" disabled={loadingMore} onClick={() => void loadMore()}>
                    {loadingMore ? 'Loading…' : 'Load more'}
                  </button>
                </div>
              ) : null}
            </>
          )}
        </div>

        {previewOpen && selected ? (
          <aside className="qf-preview" aria-label="File preview" ref={previewRef} onScroll={handleFilesScroll}>
            <div className="qf-preview-nav">
              <button type="button" className="qf-icon-btn qf-back" onClick={closePreview} aria-label="Back to files">
                <ArrowLeft size={18} />
              </button>
              <button type="button" className="qf-icon-btn qf-close" onClick={closePreview} aria-label="Close preview">
                <X size={16} />
              </button>
            </div>
            <div className="qf-preview-head">
              <span className={`qf-ico qf-k-${selected.kind}`}>{kindIcon(selected.kind, 22)}</span>
              <div className="qf-preview-title">
                <h2 ref={previewHeadingRef} tabIndex={-1} title={selected.filename}>
                  {selected.filename}
                </h2>
                <p>
                  {formatFileSize(selected.sizeBytes)} · {selected.direction === 'sent' ? 'Sent' : 'Received'}
                </p>
              </div>
            </div>

            <div className="qf-actions">
              <button
                type="button"
                className="qf-btn qf-primary"
                disabled={!selected.hasContent}
                onClick={() => void onDownload(selected)}
              >
                <Download size={15} /> Download
              </button>
              <button
                type="button"
                className="qf-btn"
                onClick={() =>
                  selected.threadId
                    ? onNavigate?.('mail', { target: { kind: 'mail', threadId: selected.threadId } })
                    : onNavigate?.('mail', { query: selected.subject || selected.filename })
                }
              >
                <Mail size={15} /> Open message
              </button>
              <button type="button" className="qf-btn" disabled={sharing || !onCompose} onClick={() => void onShare(selected)}>
                <Send size={15} /> {sharing ? 'Preparing…' : 'Share'}
              </button>
            </div>

            <div className="qf-preview-stage">
              {!selected.hasContent ? (
                <div className="qf-state">
                  <p className="qf-state-title">Content not available</p>
                  <p>The attachment content was not stored, so it cannot be previewed or downloaded.</p>
                </div>
              ) : activePreview?.loading ? (
                <div className="qf-state" aria-busy="true">
                  <p>Loading preview…</p>
                </div>
              ) : activePreview?.error ? (
                <div className="qf-state" role="alert">
                  <p className="qf-state-title">Preview failed</p>
                  <p>{activePreview.error}</p>
                </div>
              ) : activePreview?.url && previewKind(selected) === 'image' ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img className="qf-preview-img" src={activePreview.url} alt={selected.filename} />
              ) : activePreview?.url && previewKind(selected) === 'pdf' && !pdfInline ? (
                <div className="qf-state">
                  <span className={`qf-ico qf-k-pdf qf-ico-lg`}>{kindIcon('pdf', 36)}</span>
                  <p className="qf-state-title">This browser can't show PDFs here</p>
                  <p>Download the file to open it in your PDF viewer.</p>
                </div>
              ) : activePreview?.url && previewKind(selected) === 'pdf' ? (
                <div className="qf-state">
                  <span className="qf-ico qf-k-pdf qf-ico-lg">{kindIcon('pdf', 36)}</span>
                  <p className="qf-state-title">PDF preview opens in a new tab</p>
                  <p>Your browser shows it in its own PDF viewer, outside the app.</p>
                  <button type="button" className="qf-btn qf-primary" onClick={() => openPdfPreview(previewUrl)}>
                    <ExternalLink size={15} aria-hidden="true" /> Open preview
                  </button>
                </div>
              ) : activePreview?.text !== undefined && previewKind(selected) === 'text' ? (
                <div className="qf-preview-text-wrap">
                  <pre className="qf-preview-text" tabIndex={0} aria-label={`Contents of ${selected.filename}`}>
                    {activePreview.text || '(empty file)'}
                  </pre>
                  {activePreview.truncated ? <p className="qf-preview-note">Showing the first 200 KB. Download the file to see all of it.</p> : null}
                </div>
              ) : (
                <div className="qf-state">
                  <span className={`qf-ico qf-k-${selected.kind} qf-ico-lg`}>{kindIcon(selected.kind, 36)}</span>
                  <p className="qf-state-title">No preview available</p>
                  <p>Download the file to open it.</p>
                </div>
              )}
            </div>

            <dl className="qf-details">
              <dt>Subject</dt>
              <dd>{selected.subject || '(no subject)'}</dd>
              <dt>{selected.direction === 'sent' ? 'Sent by' : 'From'}</dt>
              <dd>
                {selected.from.name ? `${selected.from.name} ` : ''}
                &lt;{selected.from.address}&gt;
              </dd>
              <dt>Date</dt>
              <dd>{fileDetailDate(selected.date)}</dd>
              <dt>Type</dt>
              <dd>{selected.contentType || 'Unknown'}</dd>
            </dl>
          </aside>
        ) : null}
      </div>

      {dragging ? (
        <div className="qf-drop" aria-hidden="true">
          <div className="qf-drop-card">
            <Upload size={28} />
            <p>Drop files to upload to My Drive</p>
          </div>
        </div>
      ) : null}
      <input ref={fileInputRef} type="file" multiple hidden tabIndex={-1} aria-hidden="true" onChange={onFilesPicked} />
      <button type="button" className="qf-fab" aria-label="Upload files" title="Upload files" onClick={chooseFiles}>
        <Upload size={20} aria-hidden="true" />
      </button>
    </section>
  );
}
