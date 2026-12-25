'use client';

import {
  Archive,
  AtSign,
  Bell,
  Bookmark,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock3,
  FileText,
  Flag,
  FolderInput,
  Inbox,
  ListFilter,
  Mail,
  MailOpen,
  MessagesSquare,
  Minus,
  Paperclip,
  Pin,
  Plus,
  RefreshCw,
  Search,
  SearchX,
  Send,
  ShieldAlert,
  SquarePen,
  ShieldCheck,
  ShieldX,
  Star,
  Tag,
  Trash2,
  User,
  Users,
  X,
} from 'lucide-react';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  reassignCategory,
  type InboxFocus,
  type MailCategory,
  type MailThreadSummary,
} from '@/lib/api';
import {
  DEFAULT_HOVER_ACTIONS,
  apiErrorMessage,
  createLabel,
  labelColorVar,
  labelSoftVar,
  moveThread,
  patchThreadState,
  setThreadLabels,
  snoozeThreadUntil,
  type FocusCounts,
  type HoverActionKey,
  type Label,
  type MailThread,
  type MoveFolder,
} from '@/lib/api-mail';
import { avatarInitials, avatarTone } from '@/lib/avatar';
import { dateGroupHeaders } from '@/lib/date-groups';
import { compactCount, nextRowIndex, rovingTabIndex, tabKeyTarget } from '@/lib/list-focus';
import { searchChipClearLabel, searchChipText } from '@/lib/search-chip';
import { previewWithoutLinkQueries } from '@/lib/snippet-links';
import { updatedLabel } from '@/lib/updated-label';
import type { MailChipId } from '@/lib/mail-header';
import { snoozeUndoGroups } from '@/lib/snooze-undo';
import { undoGroupsFor } from '@/lib/mail-undo';
import {
  finishMailGesture,
  resolveSwipePreferences,
  startMailGesture,
  stepMailGesture,
  type MailGesture,
  type SwipeAction,
  type SwipePreferences,
} from '@/lib/swipe-physics';
import { createScrollChromeState } from '@/lib/scroll-chrome';
import { attachMailScrollChrome, shouldResyncOnEpoch } from '@/lib/mail-scroll-owner';

export type FocusFilter = '' | InboxFocus;

type Notify = (
  message: string,
  kind?: 'info' | 'ok' | 'error',
  action?: { label: string; run: () => void | Promise<void> },
  ttlMs?: number,
) => void;

/** Search refinements rendered as chips under the search box. */
export interface ListFilters {
  unread: boolean;
  hasAttachment: boolean;
  from: string;
  label: string;
  flagged?: boolean;
  pinned?: boolean;
  mentions?: boolean;
}

export const EMPTY_LIST_FILTERS: ListFilters = {
  unread: false,
  hasAttachment: false,
  from: '',
  label: '',
  flagged: false,
  pinned: false,
  mentions: false,
};

export interface ListPage {
  offset: number;
  limit: number;
  hasMore: boolean;
}

interface MailListProps extends SwipePreferences {
  title: string;
  subtitle: string;
  threads: MailThread[];
  loading: boolean;
  error: string | null;
  query: string;
  focus: FocusFilter;
  focusCounts?: FocusCounts;
  selectedId: string | null;
  onQueryChange: (query: string) => void;
  onFocusChange: (focus: FocusFilter) => void;
  onSelect: (thread: MailThreadSummary) => void;
  onRefresh: () => void | Promise<unknown>;
  /** Silent reload after a mutation, distinct from a user-requested provider sync. */
  onRowsChanged?: () => void;
  refreshing?: boolean;
  keyboardEnabled?: boolean;
  onNotify?: Notify;
  labels?: Label[];
  hoverActions?: HoverActionKey[];
  filters?: ListFilters;
  onFiltersChange?: (filters: ListFilters) => void;
  page?: ListPage;
  onPageChange?: (offset: number) => void;
  onLabelsChanged?: () => void;
  onCreateLabel?: () => void;
  emptyHint?: string;
  /** Shown as "Empty Trash" / "Empty Spam" when the list is one of those folders. */
  onEmptyFolder?: () => void;
  /** Opens a blank composer from the empty-inbox state. */
  onCompose?: () => void;
  /** Whether mobile chrome is currently retracted by scrolling. */
  chromeHidden?: boolean;
  /** Notifies parent shell when mobile scroll crosses the hide/show hysteresis threshold. */
  onChromeHiddenChange?: (hidden: boolean) => void;
  /** Shell counter bumped each time it force-shows hidden chrome (web-6, Wave 67). */
  chromeEpoch?: number;
  /**
   * Phone (<=767px) native-style header shown inside the list's sticky block. Hidden on wider
   * screens by mail.css, where the suite top bar and the list title row stay.
   */
  phoneHeader?: {
    avatarLabel: string;
    account: string;
    chips: ReadonlyArray<{ id: MailChipId; label: string }>;
    activeChip: MailChipId | null;
    onChip: (id: MailChipId) => void;
    onOpenFolders: () => void;
  };
}

const SAVE_LABEL_NAME = 'Saved';

const FOCUS_TABS: Array<{ value: FocusFilter; label: string }> = [
  { value: '', label: 'All' },
  { value: 'FOCUSED', label: 'Focused' },
  { value: 'OTHER', label: 'Other' },
];

const CATEGORY_META: Array<{ value: MailCategory; label: string; icon: typeof Mail }> = [
  { value: 'PRIMARY', label: 'Primary', icon: Mail },
  { value: 'UPDATES', label: 'Updates', icon: Bell },
  { value: 'SOCIAL', label: 'Social', icon: Users },
  { value: 'PROMOTIONS', label: 'Promotions', icon: Tag },
  { value: 'FORUMS', label: 'Forums', icon: MessagesSquare },
];

const HOVER_META: Record<HoverActionKey, { label: string }> = {
  archive: { label: 'Archive' },
  trash: { label: 'Delete' },
  read: { label: 'Mark read / unread' },
  snooze: { label: 'Snooze' },
  label: { label: 'Labels' },
  flag: { label: 'Star' },
};

type SnoozePreset = 'later' | 'tomorrow' | 'weekend' | 'nextweek';

const SNOOZE_PRESETS: Array<{ value: SnoozePreset; label: string }> = [
  { value: 'later', label: 'Later today' },
  { value: 'tomorrow', label: 'Tomorrow morning' },
  { value: 'weekend', label: 'This weekend' },
  { value: 'nextweek', label: 'Next week' },
];

type ThreadOverride = { unread?: boolean; flagged?: boolean; labels?: string[] };

type RowMenu = { threadId: string; kind: 'snooze' | 'label' | 'move'; viaSwipe?: boolean } | null;

function SwipePreview({ action, thread, ready, offset }: {
  action: Exclude<SwipeAction, 'none'>;
  thread: MailThread;
  ready: boolean;
  offset: number;
}) {
  const { Icon, label } = {
    archive: { Icon: Archive, label: 'Archive' },
    trash: { Icon: Trash2, label: 'Trash' },
    flag: { Icon: Star, label: thread.flagged ? 'Unstar' : 'Star' },
    read: { Icon: thread.unread ? MailOpen : Mail, label: thread.unread ? 'Read' : 'Unread' },
    move: { Icon: FolderInput, label: 'Move' },
    snooze: { Icon: Clock3, label: 'Snooze' },
  }[action];
  return (
    <div
      className={`swipe-bg swipe-bg-${offset < 0 ? 'left' : 'right'}${ready ? ' ready' : ''}`}
      data-action={action}
      aria-hidden
    >
      <Icon size={17} />
      <span>{label}</span>
    </div>
  );
}

/** Icons for the phone Quick views chips, matching the native Inbox (envelope, star, document, plane). */
const CHIP_ICONS: Record<MailChipId, typeof Inbox> = {
  INBOX: Inbox,
  UNREAD: Mail,
  STARRED: Star,
  DRAFTS: FileText,
  SENT: Send,
};

function MailChipIcon({ id }: { id: MailChipId }) {
  const Icon = CHIP_ICONS[id];
  return <Icon size={18} aria-hidden />;
}

/**
 * Leading icon of the phone header title, by list subtitle (MailApp `listSubtitle`: a folder `short`
 * name, or 'label' / 'view' / 'category' / 'all folders'). The folder glyphs are the ones the folder
 * tree uses (MailApp FOLDERS). Decorative: the h1 carries the name.
 */
const FOLDER_TITLE_ICONS: Record<string, typeof Inbox> = {
  inbox: Inbox,
  flagged: Flag,
  sent: Send,
  drafts: FileText,
  snoozed: Clock3,
  archive: Archive,
  spam: ShieldAlert,
  trash: Trash2,
  label: Tag,
  view: ListFilter,
  category: Tag,
  'all folders': Search,
};

export function folderTitleIcon(subtitle: string): typeof Inbox {
  return FOLDER_TITLE_ICONS[subtitle.toLowerCase()] ?? Mail;
}

function FolderTitleIcon({ folder }: { folder: string }) {
  const Icon = folderTitleIcon(folder);
  return <Icon size={22} className="mail-phone-title-icon" aria-hidden />;
}

function sameLabels(a: string[] | undefined, b: string[] | undefined): boolean {
  const left = [...(a ?? [])].sort().join('\u0000');
  const right = [...(b ?? [])].sort().join('\u0000');
  return left === right;
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';

  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }

  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: '2-digit' });
}

function senderLabel(thread: MailThreadSummary): string {
  const raw = thread.primarySender || thread.participants[0] || 'Unknown sender';
  const namePart = raw.split('<')[0]?.trim();
  return namePart && namePart.length > 0 ? namePart.replace(/^"|"$/g, '') : raw;
}



function displayName(raw: string): string {
  const namePart = raw.split('<')[0]?.trim().replace(/^"|"$/g, '');
  if (namePart) return namePart;
  const address = raw.match(/<([^>]+)>/)?.[1] ?? raw;
  return address.trim();
}

/**
 * Mail you sent is labelled by its recipients ("To: Bob, Carol"), not by your
 * own address, so Sent and Drafts rows can be told apart at a glance.
 */
function recipientLabel(thread: MailThreadSummary): string | null {
  const latest = thread.messages?.length ? thread.messages[thread.messages.length - 1] : undefined;
  const fromLatest = (latest?.to ?? [])
    .map((entry) => (entry.name && entry.name.trim()) || entry.address)
    .filter((value) => value && value.trim().length > 0);
  if (fromLatest.length > 0) return fromLatest.join(', ');
  const sender = (thread.primarySender || '').trim().toLowerCase();
  const senderAddress = sender.match(/<([^>]+)>/)?.[1] ?? sender;
  const others = thread.participants
    .filter((entry) => {
      const value = entry.trim().toLowerCase();
      const address = value.match(/<([^>]+)>/)?.[1] ?? value;
      return value.length > 0 && address !== senderAddress;
    })
    .map(displayName);
  return others.length > 0 ? Array.from(new Set(others)).join(', ') : null;
}

function participantCount(thread: MailThreadSummary): number {
  const unique = new Set(
    thread.participants
      .map((participant) => participant.trim().toLowerCase())
      .filter((participant) => participant.length > 0),
  );
  return unique.size;
}

function categoryMeta(category: MailCategory) {
  return CATEGORY_META.find((entry) => entry.value === category) ?? CATEGORY_META[0];
}

function securityState(thread: MailThreadSummary): {
  tone: 'safe' | 'warn' | 'danger';
  label: string;
  Icon: typeof ShieldCheck;
} {
  if (thread.phishingVerdict === 'PHISHING') {
    return {
      tone: 'danger',
      label: `Phishing risk ${thread.highestPhishingRiskScore}`,
      Icon: ShieldX,
    };
  }
  if (thread.phishingVerdict === 'SUSPICIOUS' || thread.highestPhishingRiskScore >= 45) {
    return {
      tone: 'warn',
      label: `Suspicious, risk ${thread.highestPhishingRiskScore}`,
      Icon: ShieldAlert,
    };
  }
  return {
    tone: 'safe',
    label: `Security scan clean, risk ${thread.highestPhishingRiskScore}`,
    Icon: ShieldCheck,
  };
}

function snoozeTarget(preset: SnoozePreset): Date {
  const now = new Date();

  if (preset === 'later') {
    const target = new Date(now);
    target.setHours(18, 0, 0, 0);
    if (target.getTime() <= now.getTime() + 30 * 60_000) {
      return new Date(now.getTime() + 3 * 60 * 60_000);
    }
    return target;
  }

  const target = new Date(now);
  target.setHours(9, 0, 0, 0);

  if (preset === 'tomorrow') {
    target.setDate(target.getDate() + 1);
    return target;
  }

  if (preset === 'weekend') {
    let delta = (6 - target.getDay() + 7) % 7;
    if (delta === 0 && now.getTime() >= target.getTime()) delta = 7;
    target.setDate(target.getDate() + delta);
    return target;
  }

  let delta = (1 - target.getDay() + 7) % 7;
  if (delta === 0) delta = 7;
  target.setDate(target.getDate() + delta);
  return target;
}

function snoozeHint(preset: SnoozePreset): string {
  const target = snoozeTarget(preset);
  if (preset === 'later') {
    return `Today, ${target.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
  }
  return target.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

/**
 * The phone shell has one chrome owner. The ownership and step logic lives in
 * lib/mail-scroll-owner.ts (Wave 67): it watches overlay hosts and re-checks ownership on scroll.
 * When the shell force-shows the chrome it bumps `chromeEpoch` (web-6, SuiteAppProps); the hook then
 * rebases the controller so the next scroll down reports a fresh hide (verify-2 #543).
 */
export function useMailScrollChrome(
  pane: 'list' | 'reader',
  scroller: React.RefObject<HTMLDivElement | null>,
  scope: string | null,
  locked: boolean,
  report?: (hidden: boolean) => void,
  interrupt?: () => void,
  chromeEpoch?: number,
) {
  const state = useRef(createScrollChromeState());
  const canInteract = useRef(true);
  const reportRef = useRef(report);
  const shellShownRef = useRef<(() => void) | null>(null);
  useEffect(() => { reportRef.current = report; }, [report]);

  useEffect(() => {
    const el = scroller.current;
    const shell = el?.closest<HTMLElement>('.qm-suite');
    const app = el?.closest<HTMLElement>('.app');
    if (!el || !shell || !app) return;
    const handle = attachMailScrollChrome({
      pane,
      el,
      shell,
      app,
      locked,
      state,
      canInteract,
      report: (hidden) => reportRef.current?.(hidden),
      interrupt,
      // The Inbox list keeps its header, folder chips and tab bar while it scrolls. Only the reader
      // still retracts the chrome.
      retractChrome: pane === 'reader',
      env: {
        matchMedia: (query) => window.matchMedia(query),
        createObserver: (callback) => new MutationObserver(callback),
        doc: document,
      },
    });
    shellShownRef.current = handle.shellShown;
    return () => {
      shellShownRef.current = null;
      handle.cleanup();
    };
  }, [interrupt, locked, pane, scope, scroller]);

  const lastEpoch = useRef(chromeEpoch);
  useLayoutEffect(() => {
    if (shouldResyncOnEpoch(lastEpoch.current, chromeEpoch)) shellShownRef.current?.();
    lastEpoch.current = chromeEpoch;
  }, [chromeEpoch]);
  return canInteract;
}

export default function MailList({
  title,
  subtitle,
  threads,
  loading,
  error,
  query,
  focus,
  focusCounts,
  selectedId,
  onQueryChange,
  onFocusChange,
  onSelect,
  onRefresh,
  onRowsChanged,
  refreshing = false,
  swipeLeft,
  swipeRight,
  swipeActions,
  keyboardEnabled = true,
  onNotify,
  labels = [],
  hoverActions = DEFAULT_HOVER_ACTIONS,
  filters = EMPTY_LIST_FILTERS,
  onFiltersChange,
  page,
  onPageChange,
  onLabelsChanged,
  onCreateLabel,
  emptyHint,
  onEmptyFolder,
  onCompose,
  chromeHidden = false,
  onChromeHiddenChange,
  chromeEpoch,
  phoneHeader,
}: MailListProps) {
  const [overrides, setOverrides] = useState<Record<string, ThreadOverride>>({});
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(() => new Set());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [highlightIndex, setHighlightIndex] = useState(-1);
  const [openMenu, setOpenMenu] = useState<'snooze' | 'move' | 'label' | null>(null);
  const [rowMenu, setRowMenu] = useState<RowMenu>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [starPending, setStarPending] = useState<Set<string>>(() => new Set());
  const [fromDraft, setFromDraft] = useState(filters.from);
  const [preview, setPreview] = useState<MailGesture | null>(null);
  const [refreshPending, setRefreshPending] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const [filterPlacement, setFilterPlacement] = useState<{ top: number; maxHeight: number }>();

  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const rowMenuRef = useRef<HTMLDivElement | null>(null);
  const filterWrapRef = useRef<HTMLDivElement | null>(null);
  const filterSheetRef = useRef<HTMLDivElement | null>(null);
  const filterButtonRef = useRef<HTMLButtonElement | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const hadSelection = useRef(false);
  const filterSheetWasOpenRef = useRef(false);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const previousQuery = useRef(query);
  useLayoutEffect(() => {
    // A new search should start at the first match, not the old inbox's offset.
    if (previousQuery.current !== query && listScrollRef.current) listScrollRef.current.scrollTop = 0;
    previousQuery.current = query;
  }, [query]);
  const longPressTimerRef = useRef<number | null>(null);
  const prevSelectedIdRef = useRef<string | null>(selectedId);
  const gestureRef = useRef<MailGesture | null>(null);
  const swipeSuppressClickRef = useRef(false);
  const refreshInFlight = useRef(false);
  const syncing = loading || refreshing || refreshPending;
  const listError = error || (refreshFailed ? 'Could not refresh this list.' : null);

  // "Updated ..." under the phone header: when this list last finished loading without an error.
  const hasPhoneHeader = Boolean(phoneHeader);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (!syncing && !listError) setUpdatedAt(Date.now());
  }, [syncing, listError, threads]);
  useEffect(() => {
    if (!hasPhoneHeader) return;
    const timer = window.setInterval(() => setClock(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [hasPhoneHeader]);
  const sides = resolveSwipePreferences({ swipeLeft, swipeRight, swipeActions });

  const refresh = useCallback(async () => {
    if (loading || refreshing || refreshInFlight.current) return;
    refreshInFlight.current = true;
    setRefreshPending(true);
    setRefreshFailed(false);
    try {
      await onRefresh();
    } catch {
      setRefreshFailed(true);
    } finally {
      refreshInFlight.current = false;
      setRefreshPending(false);
    }
  }, [loading, onRefresh, refreshing]);
  const rowsChanged = onRowsChanged ?? refresh;

  useEffect(() => {
    setFromDraft(filters.from);
  }, [filters.from]);

  const labelById = useMemo(() => {
    const map = new Map<string, Label>();
    labels.forEach((label) => {
      map.set(label.id, label);
      map.set(label.name.toLowerCase(), label);
    });
    return map;
  }, [labels]);

  const resolveLabel = useCallback(
    (value: string): Label | undefined => labelById.get(value) ?? labelById.get(value.toLowerCase()),
    [labelById],
  );

  const displayThreads = useMemo(
    () =>
      threads
        .filter((thread) => !hiddenIds.has(thread.threadId))
        .map((thread) =>
          overrides[thread.threadId] ? { ...thread, ...overrides[thread.threadId] } : thread,
        ),
    [hiddenIds, overrides, threads],
  );

  const groupHeaders = useMemo(() => dateGroupHeaders(displayThreads), [displayThreads]);

  // Hidden (moved) threads are reconciled once a refreshed list arrives.
  useEffect(() => {
    setHiddenIds((current) => {
      if (current.size === 0) return current;
      const present = new Set(threads.map((thread) => thread.threadId));
      const next = new Set<string>();
      current.forEach((id) => {
        if (present.has(id)) next.add(id);
      });
      return next.size === current.size ? current : next;
    });
  }, [threads]);

  const hideThreads = useCallback((ids: string[]) => {
    setHiddenIds((current) => {
      const next = new Set(current);
      ids.forEach((id) => next.add(id));
      return next;
    });
  }, []);

  const unhideThreads = useCallback((ids: string[]) => {
    setHiddenIds((current) => {
      const next = new Set(current);
      ids.forEach((id) => next.delete(id));
      return next;
    });
  }, []);

  const selectedThreads = useMemo(
    () => displayThreads.filter((thread) => selectedIds.has(thread.threadId)),
    [displayThreads, selectedIds],
  );

  const selectionCount = selectedIds.size;
  const allSelected = displayThreads.length > 0 && selectedIds.size === displayThreads.length;

  useEffect(() => {
    setSelectedIds((current) => {
      if (current.size === 0) return current;
      const available = new Set(threads.map((thread) => thread.threadId));
      let changed = false;
      const next = new Set<string>();
      current.forEach((id) => {
        if (available.has(id)) next.add(id);
        else changed = true;
      });
      return changed ? next : current;
    });
  }, [threads]);

  useEffect(() => {
    setOverrides((current) => {
      const keys = Object.keys(current);
      if (keys.length === 0) return current;
      const byThread = new Map(threads.map((thread) => [thread.threadId, thread] as const));
      let changed = false;
      const next: Record<string, ThreadOverride> = { ...current };
      keys.forEach((id) => {
        const base = byThread.get(id);
        const override = current[id];
        if (!base || !override) {
          delete next[id];
          changed = true;
          return;
        }
        const redundant =
          (override.unread === undefined || override.unread === base.unread) &&
          (override.flagged === undefined || override.flagged === base.flagged) &&
          (override.labels === undefined || sameLabels(override.labels, base.labels));
        if (redundant) {
          delete next[id];
          changed = true;
        }
      });
      return changed ? next : current;
    });
  }, [threads]);

  useLayoutEffect(() => {
    if (displayThreads.length === 0) {
      setHighlightIndex(-1);
      prevSelectedIdRef.current = selectedId;
      return;
    }
    // Keep keyboard focus attached to its thread even if a refresh inserts mail above it.
    const focusedRow = document.activeElement?.closest<HTMLElement>('.thread-row');
    if (focusedRow && listScrollRef.current?.contains(focusedRow)) {
      setHighlightIndex(displayThreads.findIndex((item) => item.threadId === focusedRow.dataset.threadId));
    } else if (selectedId && selectedId !== prevSelectedIdRef.current) {
      const index = displayThreads.findIndex((thread) => thread.threadId === selectedId);
      if (index >= 0) {
        setHighlightIndex(index);
      }
    } else {
      setHighlightIndex((current) => {
        if (current < 0) {
          if (selectedId) {
            const index = displayThreads.findIndex((thread) => thread.threadId === selectedId);
            return index >= 0 ? index : -1;
          }
          return -1;
        }
        return Math.min(current, displayThreads.length - 1);
      });
    }
    prevSelectedIdRef.current = selectedId;
  }, [displayThreads, selectedId]);

  useEffect(() => {
    if (highlightIndex < 0) return;
    const thread = displayThreads[highlightIndex];
    if (!thread) return;
    rowRefs.current.get(thread.threadId)?.scrollIntoView({ block: 'nearest' });
  }, [displayThreads, highlightIndex]);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (event: globalThis.MouseEvent) => {
      const target = event.target as Node | null;
      if (target && toolbarRef.current?.contains(target)) return;
      setOpenMenu(null);
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [openMenu]);

  useEffect(() => {
    if (selectionCount === 0) setOpenMenu(null);
  }, [selectionCount]);

  const focusRow = useCallback((index: number) => {
    const item = displayThreads[index];
    if (!item) return;
    const row = rowRefs.current.get(item.threadId);
    row?.querySelector<HTMLButtonElement>('.thread-trigger')?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
  }, [displayThreads]);

  useEffect(() => {
    // A removed batch bar must not leave keyboard users stranded on the document body.
    if (hadSelection.current && !selectionCount && document.activeElement === document.body) {
      focusRow(Math.max(0, Math.min(highlightIndex, displayThreads.length - 1)));
    }
    hadSelection.current = selectionCount > 0;
  }, [displayThreads.length, focusRow, highlightIndex, selectionCount]);

  useEffect(() => {
    if (openMenu) toolbarRef.current?.querySelector<HTMLElement>('[role="menu"] button')?.focus();
    if (rowMenu && !rowMenu.viaSwipe) rowMenuRef.current?.querySelector<HTMLElement>('[role="menu"] button')?.focus();
  }, [openMenu, rowMenu]);

  const toggleSelected = useCallback((threadId: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(threadId)) next.delete(threadId);
      else next.add(threadId);
      return next;
    });
  }, []);

  const toggleSelectAll = useCallback(() => {
    setSelectedIds((current) => {
      if (current.size === displayThreads.length && displayThreads.length > 0) {
        return new Set();
      }
      return new Set(displayThreads.map((thread) => thread.threadId));
    });
  }, [displayThreads]);

  const runBatch = useCallback(
    async (
      ids: string[],
      operation: (id: string) => Promise<void>,
      message: string,
      clearSelection: boolean,
      undo?:
        | { target: MoveFolder; previousById: Map<string, string | null | undefined> }
        | { groups: Map<MoveFolder, string[]>; doneMessage: string },
    ): Promise<boolean> => {
      if (ids.length === 0 || batchBusy) return false;
      setBatchBusy(true);
      try {
        await Promise.all(ids.map((id) => operation(id)));
        if (undo) {
          const groups = 'groups' in undo ? undo.groups : undoGroupsFor(undo.previousById, undo.target);
          const doneMessage = 'groups' in undo ? undo.doneMessage : 'Move undone';
          if (groups.size > 0) {
            onNotify?.(
              message,
              'ok',
              {
                label: 'Undo',
                run: async () => {
                  try {
                    await Promise.all(
                      [...groups].flatMap(([folder, threadIds]) => threadIds.map((id) => moveThread(id, folder))),
                    );
                    unhideThreads(ids);
                    onNotify?.(doneMessage, 'ok');
                  } catch (cause) {
                    onNotify?.(apiErrorMessage(cause, 'Undo'), 'error');
                  } finally {
                    rowsChanged();
                  }
                },
              },
              6000,
            );
          } else {
            onNotify?.(message, 'ok');
          }
        } else {
          onNotify?.(message, 'ok');
        }
        if (clearSelection) setSelectedIds(new Set());
        rowsChanged();
        return true;
      } catch (cause) {
        onNotify?.(apiErrorMessage(cause, message), 'error');
        rowsChanged();
        return false;
      } finally {
        setBatchBusy(false);
      }
    },
    [batchBusy, onNotify, rowsChanged, unhideThreads],
  );

  const revertOverrides = useCallback((ids: string[]) => {
    setOverrides((current) => {
      const next = { ...current };
      ids.forEach((id) => {
        delete next[id];
      });
      return next;
    });
  }, []);

  const markSelectedReadState = useCallback(() => {
    const ids = selectedThreads.map((thread) => thread.threadId);
    if (ids.length === 0) return;
    const anyUnread = selectedThreads.some((thread) => thread.unread);
    const nextUnread = !anyUnread;
    setOverrides((current) => {
      const next = { ...current };
      ids.forEach((id) => {
        next[id] = { ...next[id], unread: nextUnread };
      });
      return next;
    });
    void runBatch(
      ids,
      (id) => patchThreadState(id, { unread: nextUnread }),
      nextUnread ? `Marked ${ids.length} as unread` : `Marked ${ids.length} as read`,
      false,
    ).then((ok) => {
      if (!ok) revertOverrides(ids);
    });
  }, [revertOverrides, runBatch, selectedThreads]);

  const starSelected = useCallback(() => {
    const ids = selectedThreads.map((thread) => thread.threadId);
    if (ids.length === 0) return;
    const allFlagged = selectedThreads.every((thread) => thread.flagged);
    const nextFlagged = !allFlagged;
    setOverrides((current) => {
      const next = { ...current };
      ids.forEach((id) => {
        next[id] = { ...next[id], flagged: nextFlagged };
      });
      return next;
    });
    void runBatch(
      ids,
      (id) => patchThreadState(id, { flagged: nextFlagged }),
      nextFlagged ? `Starred ${ids.length}` : `Removed star from ${ids.length}`,
      false,
    ).then((ok) => {
      if (!ok) revertOverrides(ids);
    });
  }, [revertOverrides, runBatch, selectedThreads]);

  const moveIds = useCallback(
    (ids: string[], folder: MoveFolder, message: string, clearSelection: boolean) => {
      if (ids.length === 0) return;
      const folders = new Map(displayThreads.map((thread) => [thread.threadId, thread.folder] as const));
      const previousById = new Map<string, string | null | undefined>(
        ids.map((id) => [id, folders.get(id)] as const),
      );
      hideThreads(ids);
      void runBatch(ids, (id) => moveThread(id, folder), message, clearSelection, {
        target: folder,
        previousById,
      }).then((ok) => {
        if (!ok) unhideThreads(ids);
      });
    },
    [displayThreads, hideThreads, runBatch, unhideThreads],
  );

  const archiveSelected = useCallback(() => {
    const ids = selectedThreads.map((thread) => thread.threadId);
    moveIds(ids, 'ARCHIVE', ids.length === 1 ? 'Thread archived' : `${ids.length} threads archived`, true);
  }, [moveIds, selectedThreads]);

  const deleteSelected = useCallback(() => {
    const ids = selectedThreads.map((thread) => thread.threadId);
    moveIds(
      ids,
      'TRASH',
      ids.length === 1 ? 'Moved to Trash' : `${ids.length} threads moved to Trash`,
      true,
    );
  }, [moveIds, selectedThreads]);

  const snoozeSelected = useCallback(
    (preset: SnoozePreset) => {
      const ids = selectedThreads.map((thread) => thread.threadId);
      if (ids.length === 0) return;
      setOpenMenu(null);
      const until = snoozeTarget(preset);
      const label = until.toLocaleString(undefined, {
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
      });
      hideThreads(ids);
      const previousById = new Map<string, string | null | undefined>(
        selectedThreads.map((thread) => [thread.threadId, thread.folder] as const),
      );
      void runBatch(
        ids,
        (id) => snoozeThreadUntil(id, until.toISOString()),
        ids.length === 1 ? `Snoozed until ${label}` : `${ids.length} threads snoozed`,
        true,
        { groups: snoozeUndoGroups(previousById), doneMessage: 'Snooze undone' },
      ).then((ok) => {
        if (!ok) unhideThreads(ids);
      });
    },
    [hideThreads, runBatch, selectedThreads, unhideThreads],
  );

  const renderMoveMenu = (targets: MailThread[], singleRow = false) => (
    <div className={`batch-menu${singleRow ? ' row-menu' : ''}`} role="menu" aria-label="Move to category">
      <span className="batch-menu-label">Move to</span>
      {CATEGORY_META.map(({ value, icon: Icon, label }) => (
        <button
          key={value}
          type="button"
          role="menuitem"
          className="batch-menu-item"
          onClick={() => {
            const ids = targets.map((thread) => thread.threadId);
            setOpenMenu(null);
            setRowMenu(null);
            void runBatch(
              ids,
              (id) => reassignCategory(id, value, true),
              ids.length === 1 ? `Moved to ${label}` : `${ids.length} threads moved to ${label}`,
              !singleRow,
            );
          }}
        >
          <Icon size={13} aria-hidden />
          <span>{label}</span>
          {targets.length > 0 && targets.every((thread) => thread.category === value) ? (
            <Check size={13} className="batch-menu-check" aria-hidden />
          ) : null}
        </button>
      ))}
    </div>
  );

  const toggleThreadStar = useCallback(
    async (thread: MailThreadSummary) => {
      if (starPending.has(thread.threadId)) return;
      const id = thread.threadId;
      const nextFlagged = !thread.flagged;
      setStarPending((current) => new Set(current).add(id));
      setOverrides((current) => ({ ...current, [id]: { ...current[id], flagged: nextFlagged } }));
      try {
        await patchThreadState(id, { flagged: nextFlagged });
        rowsChanged();
      } catch (cause) {
        setOverrides((current) => {
          const next = { ...current };
          delete next[id];
          return next;
        });
        onNotify?.(apiErrorMessage(cause, 'Update star'), 'error');
      } finally {
        setStarPending((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }
    },
    [onNotify, rowsChanged, starPending],
  );

  const moveHighlight = useCallback(
    (delta: number) => {
      const next = nextRowIndex(highlightIndex, delta, displayThreads.length);
      if (next < 0) return;
      focusRow(next);
    },
    [displayThreads.length, focusRow, highlightIndex],
  );

  useEffect(() => {
    if (!keyboardEnabled) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase() ?? '';
      if (target && (target.isContentEditable || tag === 'input' || tag === 'textarea' || tag === 'select')) {
        return;
      }
      if (filterSheetOpen || event.isComposing || event.defaultPrevented ||
          target?.closest('.overlay, .palette-overlay, .qm-dock, .qm-quanty-drawer, [role="separator"], [role="dialog"]')) return;

      const rawKey = event.key;
      const key = rawKey.length === 1 ? rawKey.toLowerCase() : rawKey;
      const interactive = target?.closest('button, a, [role="button"], [role="checkbox"]');

      if (key === 'Escape') {
        if (rowMenu || openMenu) return; // Local menu handler restores its own opener.
        if (selectionCount === 0) return;
        event.preventDefault();
        event.stopPropagation();
        setSelectedIds(new Set());
        return;
      }

      const handled = ['j', 'k', 'x', 'e', 's', 'o', 'u', '#', 'Enter', 'ArrowDown', 'ArrowUp'];
      if (!handled.includes(key)) return;
      if (interactive && (!interactive.matches('.thread-trigger') || key === 'Enter')) return;
      // The trigger owns native arrow navigation even with single-key shortcuts switched off.
      if ((key === 'ArrowUp' || key === 'ArrowDown') && target !== document.body) return;

      const activeThread = highlightIndex >= 0 ? displayThreads[highlightIndex] : undefined;
      const keyboardIds = selectionCount > 0
        ? selectedThreads.map((thread) => thread.threadId)
        : activeThread
          ? [activeThread.threadId]
          : [];

      if (key === 'j' || key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        moveHighlight(1);
        return;
      }
      if (key === 'k' || key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        moveHighlight(-1);
        return;
      }
      if (key === 'x') {
        if (!activeThread) return;
        event.preventDefault();
        event.stopPropagation();
        toggleSelected(activeThread.threadId);
        return;
      }
      if (key === 'e') {
        if (keyboardIds.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        moveIds(
          keyboardIds,
          'ARCHIVE',
          keyboardIds.length === 1 ? 'Thread archived' : `${keyboardIds.length} threads archived`,
          true,
        );
        return;
      }
      if (key === '#') {
        if (keyboardIds.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        moveIds(
          keyboardIds,
          'TRASH',
          keyboardIds.length === 1 ? 'Moved to Trash' : `${keyboardIds.length} threads moved to Trash`,
          true,
        );
        return;
      }
      if (key === 'u') {
        if (keyboardIds.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        const chosen = displayThreads.filter((thread) => keyboardIds.includes(thread.threadId));
        const nextUnread = !chosen.some((thread) => thread.unread);
        setOverrides((current) => {
          const next = { ...current };
          keyboardIds.forEach((id) => {
            next[id] = { ...next[id], unread: nextUnread };
          });
          return next;
        });
        void runBatch(
          keyboardIds,
          (id) => patchThreadState(id, { unread: nextUnread }),
          nextUnread ? 'Marked as unread' : 'Marked as read',
          false,
        ).then((ok) => {
          if (!ok) revertOverrides(keyboardIds);
        });
        return;
      }
      if (key === 's') {
        if (keyboardIds.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        const chosen = displayThreads.filter((thread) => keyboardIds.includes(thread.threadId));
        const shouldStar = chosen.some((thread) => !thread.flagged);
        setOverrides((current) => {
          const next = { ...current };
          keyboardIds.forEach((id) => {
            next[id] = { ...next[id], flagged: shouldStar };
          });
          return next;
        });
        void runBatch(
          keyboardIds,
          (id) => patchThreadState(id, { flagged: shouldStar }),
          shouldStar ? 'Starred' : 'Removed star',
          false,
        ).then((ok) => {
          if (!ok) revertOverrides(keyboardIds);
        });
        return;
      }
      if (key === 'o' || key === 'Enter') {
        if (!activeThread) return;
        event.preventDefault();
        event.stopPropagation();
        onSelect(activeThread);
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    displayThreads,
    filterSheetOpen,
    highlightIndex,
    rowMenu,
    keyboardEnabled,
    moveHighlight,
    moveIds,
    onSelect,
    openMenu,
    revertOverrides,
    runBatch,
    selectedThreads,
    selectionCount,
    toggleSelected,
  ]);

  const threadLabelIds = useCallback(
    (thread: MailThread): string[] => thread.labels ?? [],
    [],
  );

  const applyLabels = useCallback(
    async (ids: string[], change: { add?: string[]; remove?: string[] }, message: string) => {
      if (ids.length === 0) return;
      const add = change.add ?? [];
      const remove = change.remove ?? [];
      setOverrides((current) => {
        const next = { ...current };
        ids.forEach((id) => {
          const base = displayThreads.find((thread) => thread.threadId === id);
          const existing = next[id]?.labels ?? base?.labels ?? [];
          const merged = existing.filter((label) => !remove.includes(label));
          add.forEach((label) => {
            if (!merged.includes(label)) merged.push(label);
          });
          next[id] = { ...next[id], labels: merged };
        });
        return next;
      });
      const ok = await runBatch(
        ids,
        async (id) => {
          await setThreadLabels(id, { add, remove });
        },
        message,
        false,
      );
      if (!ok) revertOverrides(ids);
    },
    [displayThreads, revertOverrides, runBatch],
  );

  const ensureSaveLabel = useCallback(async (): Promise<Label | null> => {
    const existing = labels.find((label) => label.name.toLowerCase() === SAVE_LABEL_NAME.toLowerCase());
    if (existing) return existing;
    try {
      const created = await createLabel({ name: SAVE_LABEL_NAME, color: 'accent' });
      onLabelsChanged?.();
      return created;
    } catch (cause) {
      onNotify?.(apiErrorMessage(cause, 'Create the Saved label'), 'error');
      return null;
    }
  }, [labels, onLabelsChanged, onNotify]);

  const saveThreads = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return;
      const label = await ensureSaveLabel();
      if (!label) return;
      const allSaved = ids.every((id) => {
        const thread = displayThreads.find((entry) => entry.threadId === id);
        return thread ? threadLabelIds(thread).some((value) => resolveLabel(value)?.id === label.id) : false;
      });
      if (allSaved) {
        await applyLabels(ids, { remove: [label.id] }, ids.length === 1 ? 'Removed from Saved' : `${ids.length} removed from Saved`);
      } else {
        await applyLabels(ids, { add: [label.id] }, ids.length === 1 ? 'Saved' : `${ids.length} threads saved`);
      }
    },
    [applyLabels, displayThreads, ensureSaveLabel, resolveLabel, threadLabelIds],
  );

  const toggleLabelOn = useCallback(
    (ids: string[], label: Label) => {
      const allHave = ids.every((id) => {
        const thread = displayThreads.find((entry) => entry.threadId === id);
        return thread ? threadLabelIds(thread).some((value) => resolveLabel(value)?.id === label.id) : false;
      });
      void applyLabels(
        ids,
        allHave ? { remove: [label.id] } : { add: [label.id] },
        allHave ? `Removed label ${label.name}` : `Labeled ${label.name}`,
      );
    },
    [applyLabels, displayThreads, resolveLabel, threadLabelIds],
  );

  const runHoverAction = useCallback(
    (action: HoverActionKey, thread: MailThread) => {
      const ids = [thread.threadId];
      switch (action) {
        case 'archive':
          moveIds(ids, 'ARCHIVE', 'Thread archived', false);
          return;
        case 'trash':
          moveIds(ids, 'TRASH', 'Moved to Trash', false);
          return;
        case 'read': {
          const nextUnread = !thread.unread;
          setOverrides((current) => ({ ...current, [thread.threadId]: { ...current[thread.threadId], unread: nextUnread } }));
          void runBatch(ids, (id) => patchThreadState(id, { unread: nextUnread }), nextUnread ? 'Marked as unread' : 'Marked as read', false).then(
            (ok) => {
              if (!ok) revertOverrides(ids);
            },
          );
          return;
        }
        case 'flag':
          void toggleThreadStar(thread);
          return;
        case 'snooze':
          setRowMenu((current) =>
            current?.threadId === thread.threadId && current.kind === 'snooze' ? null : { threadId: thread.threadId, kind: 'snooze' },
          );
          return;
        case 'label':
          setRowMenu((current) =>
            current?.threadId === thread.threadId && current.kind === 'label' ? null : { threadId: thread.threadId, kind: 'label' },
          );
          return;
        default:
          return;
      }
    },
    [moveIds, revertOverrides, runBatch, toggleThreadStar],
  );

  const snoozeOne = useCallback(
    (threadId: string, preset: SnoozePreset) => {
      setRowMenu(null);
      const until = snoozeTarget(preset);
      const label = until.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
      hideThreads([threadId]);
      const previous = displayThreads.find((thread) => thread.threadId === threadId)?.folder;
      const undo = { groups: snoozeUndoGroups(new Map([[threadId, previous]])), doneMessage: 'Snooze undone' };
      void runBatch([threadId], (id) => snoozeThreadUntil(id, until.toISOString()), `Snoozed until ${label}`, false, undo).then((ok) => {
        if (!ok) unhideThreads([threadId]);
      });
    },
    [displayThreads, hideThreads, runBatch, unhideThreads],
  );

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const cancelGesture = useCallback(() => {
    clearLongPress();
    if (!gestureRef.current) return;
    gestureRef.current = null;
    swipeSuppressClickRef.current = true;
    setPreview(null);
  }, [clearLongPress]);

  const chromeLocked = selectionCount > 0 || searchFocused || filterSheetOpen || !!openMenu || !!rowMenu;
  const scrollScope = JSON.stringify([title, subtitle, selectedId, query, focus, filters, page?.offset, displayThreads.length]);
  const canInteract = useMailScrollChrome(
    'list', listScrollRef, scrollScope, chromeLocked, onChromeHiddenChange, cancelGesture, chromeEpoch,
  );

  useEffect(() => {
    // A refresh, replacement row or preference change invalidates the old preview.
    cancelGesture();
  }, [batchBusy, cancelGesture, sides.left, sides.right, syncing, threads]);

  useEffect(() => {
    const el = listScrollRef.current;
    if (!el) return;
    const onTouchStart = (event: TouchEvent) => {
      // The second finger can land outside the list entirely.
      if (event.touches.length !== 1) cancelGesture();
    };
    const onTouchMove = (event: TouchEvent) => {
      const gesture = gestureRef.current;
      if (!gesture) return;
      const next = stepMailGesture(gesture, event.touches, el.scrollTop);
      if (!next || event.defaultPrevented || !event.cancelable) {
        cancelGesture();
        return;
      }
      const touch = event.touches[0];
      if (Math.abs(touch.clientX - gesture.start.clientX) > 8 || Math.abs(touch.clientY - gesture.start.clientY) > 8) {
        clearLongPress();
      }
      if (next.intent === 'pending') return;
      // Only consume an intentional swipe or pull at the top. Leave native scrolling and pinch zoom alone.
      event.preventDefault();
      if (next.intent === 'horizontal' && next.ready && !gesture.ready) {
        try { navigator.vibrate?.(8); } catch { /* Optional feedback must never interfere with release. */ }
      }
      gestureRef.current = next;
      setPreview(next);
    };
    window.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    window.addEventListener('blur', cancelGesture);
    document.addEventListener('visibilitychange', cancelGesture);
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      clearLongPress();
      window.removeEventListener('touchstart', onTouchStart, true);
      window.removeEventListener('blur', cancelGesture);
      document.removeEventListener('visibilitychange', cancelGesture);
      el.removeEventListener('touchmove', onTouchMove);
    };
  }, [cancelGesture, clearLongPress]);

  const handleListTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
    if (gestureRef.current || event.touches.length !== 1) {
      cancelGesture();
      return;
    }
    swipeSuppressClickRef.current = false;
    const target = event.target as Element;
    if (!canInteract.current || syncing || batchBusy || chromeLocked || event.defaultPrevented ||
        target.closest('button, input, textarea, select, a, [contenteditable], [role="menu"]')) return;
    const rowId = target.closest<HTMLElement>('.thread-row')?.dataset.threadId;
    const row = rowId && subtitle !== 'drafts' ? displayThreads.find((item) => item.threadId === rowId) : undefined;
    if (row && starPending.has(row.threadId)) return;
    const gesture = startMailGesture(event.touches, event.currentTarget.scrollTop, sides, row);
    gestureRef.current = gesture;
    const id = gesture?.threadId;
    if (!gesture || !id) return;
    longPressTimerRef.current = window.setTimeout(() => {
      if (gestureRef.current !== gesture) return;
      cancelGesture();
      if (!canInteract.current || listScrollRef.current?.scrollTop !== gesture.scrollTop || !rowRefs.current.has(id)) return;
      try {
        navigator.vibrate?.(12);
      } catch {
        // Vibration API is optional.
      }
      toggleSelected(id);
    }, 420);
  };

  const handleListTouchEnd = (event: React.TouchEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (!gesture) return;
    if (!canInteract.current || event.defaultPrevented || document.hidden || !event.currentTarget.clientHeight) {
      cancelGesture();
      return;
    }
    const top = event.currentTarget.scrollTop;
    const tap = gesture.intent === 'pending' && event.touches.length === 0 &&
      stepMailGesture(gesture, event.changedTouches, top)?.intent === 'pending';
    const commit = finishMailGesture(gesture, event.touches.length, event.changedTouches, top);
    cancelGesture();
    swipeSuppressClickRef.current = !tap;
    if (!tap && event.cancelable) event.preventDefault();
    if (!commit || syncing || batchBusy || chromeLocked) return;
    if (commit.action === 'refresh') {
      void refresh();
      return;
    }
    const row = displayThreads.find((item) => item.threadId === commit.threadId);
    if (!row || row.folder === 'DRAFTS' || subtitle === 'drafts' || commit.action === 'none') return;
    if (commit.action === 'move' || commit.action === 'snooze') {
      setRowMenu({ threadId: row.threadId, kind: commit.action, viaSwipe: true });
    } else {
      runHoverAction(commit.action, row);
    }
  };

  useEffect(() => {
    if (!rowMenu) return;
    const onEscape = (event: KeyboardEvent) => {
      // A click on blank space can move focus to body, outside the section's key handler.
      if (event.key !== 'Escape' || event.target !== document.body) return;
      event.preventDefault();
      event.stopPropagation();
      const opener = rowMenuRef.current?.querySelector<HTMLButtonElement>('button[aria-expanded="true"]');
      if (opener && !rowMenu.viaSwipe) opener.focus();
      else rowRefs.current.get(rowMenu.threadId)?.querySelector<HTMLButtonElement>('.thread-trigger')?.focus();
      setRowMenu(null);
    };
    if (rowMenu.viaSwipe) {
      // The last row may be flush with the bottom of the scrollport.
      rowMenuRef.current?.querySelector('.row-menu')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    const onPointerDown = (event: globalThis.MouseEvent) => {
      const target = event.target as Node | null;
      if (target && rowMenuRef.current?.contains(target)) return;
      setRowMenu(null);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onEscape, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onEscape, true);
    };
  }, [rowMenu]);

  useEffect(() => {
    if (!filterSheetOpen) return;
    const onPointerDown = (event: globalThis.MouseEvent) => {
      const target = event.target as Node | null;
      if (target && (filterWrapRef.current?.contains(target) || filterSheetRef.current?.contains(target))) return;
      setFilterSheetOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !(event.target instanceof Node) || !(event.target === document.body || sectionRef.current?.contains(event.target))) return;
      event.preventDefault();
      event.stopPropagation();
      setFilterSheetOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [filterSheetOpen]);

  // Desktop: anchor the popover under the Filter bar instead of a fixed offset. Phones use the bottom sheet.
  useLayoutEffect(() => {
    if (!filterSheetOpen) return;
    const place = () => {
      const section = sectionRef.current;
      const anchor = filterWrapRef.current;
      if (!section || !anchor || !window.matchMedia('(min-width: 768px)').matches) {
        setFilterPlacement(undefined);
        return;
      }
      const viewportTop = Math.ceil(anchor.getBoundingClientRect().bottom + 6);
      const top = viewportTop - section.getBoundingClientRect().top;
      const maxHeight = Math.max(0, window.innerHeight - viewportTop - 12);
      setFilterPlacement((prev) => prev?.top === top && prev.maxHeight === maxHeight ? prev : { top, maxHeight });
    };
    place();
    const scroll = listScrollRef.current;
    const resize = new ResizeObserver(place);
    if (filterWrapRef.current) resize.observe(filterWrapRef.current);
    if (sectionRef.current) resize.observe(sectionRef.current);
    window.addEventListener('resize', place);
    scroll?.addEventListener('scroll', place);
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', place);
      scroll?.removeEventListener('scroll', place);
    };
  }, [filterSheetOpen, selectionCount, filters]);

  // Move focus into the popover on open and back to the Filter button when it closes.
  useEffect(() => {
    if (filterSheetOpen) {
      filterSheetWasOpenRef.current = true;
      filterSheetRef.current?.querySelector<HTMLElement>('.filter-pill')?.focus();
      return;
    }
    if (!filterSheetWasOpenRef.current) return;
    filterSheetWasOpenRef.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) filterButtonRef.current?.focus();
  }, [filterSheetOpen]);

  const activeFilterCount =
    (filters.unread ? 1 : 0) +
    (filters.hasAttachment ? 1 : 0) +
    (filters.flagged ? 1 : 0) +
    (filters.pinned ? 1 : 0) +
    (filters.mentions ? 1 : 0) +
    (filters.from.trim().length > 0 ? 1 : 0) +
    (filters.label.length > 0 ? 1 : 0);

  const filtersActive = activeFilterCount > 0;

  const updateFilters = useCallback(
    (patch: Partial<ListFilters>) => {
      onFiltersChange?.({ ...filters, ...patch });
    },
    [filters, onFiltersChange],
  );

  const isSearching = query.trim().length > 0;
  const emptyKind:
    | 'filters'
    | 'search'
    | 'trash'
    | 'spam'
    | 'label'
    | 'inbox'
    | 'sent'
    | 'drafts'
    | 'flagged'
    | 'archive'
    | 'category'
    | 'quiet' = filtersActive
    ? 'filters'
    : isSearching
      ? 'search'
      : subtitle === 'trash'
        ? 'trash'
        : subtitle === 'spam'
          ? 'spam'
          : subtitle === 'label' || subtitle === 'view'
            ? 'label'
            : subtitle === 'inbox'
              ? 'inbox'
              : subtitle === 'sent'
                ? 'sent'
                : subtitle === 'drafts'
                  ? 'drafts'
                  : subtitle === 'flagged'
                    ? 'flagged'
                    : subtitle === 'archive'
                      ? 'archive'
                      : subtitle === 'category'
                        ? 'category'
                        : 'quiet';
  const emptyCopy: Record<typeof emptyKind, { title: string; text: string }> = {
    filters: { title: 'No mail matches these filters', text: 'Remove a filter to widen the results.' },
    search: { title: 'No matching mail', text: 'Try a different search term or clear any active filters.' },
    trash: { title: 'Trash is empty', text: 'Deleted threads appear here before they are removed.' },
    spam: { title: 'No spam', text: 'Suspicious mail QuantMail quarantines will show up here.' },
    label: { title: 'Nothing here yet', text: 'Threads you label or that match this view will appear here.' },
    inbox: { title: "You're all caught up", text: 'Enjoy your empty inbox.' },
    sent: { title: 'Nothing sent yet', text: 'Mail you send appears here.' },
    drafts: { title: 'No drafts', text: 'Unsent messages are saved here automatically while you write.' },
    flagged: { title: 'No flagged mail', text: 'Flag a message to keep it here until you are done with it.' },
    archive: { title: 'Archive is empty', text: 'Archived threads leave the inbox but stay searchable here.' },
    category: { title: 'Nothing in this category', text: 'Mail QuantMail sorts into this category will appear here.' },
    quiet: { title: "You're all caught up", text: 'Enjoy your empty inbox.' },
  };
  const emptyTitle = emptyCopy[emptyKind].title;
  const emptySubtext = emptyHint ?? emptyCopy[emptyKind].text;

  const isChromeHidden = chromeHidden && !chromeLocked;

  const renderPager = (className: string) =>
    page && onPageChange ? (
      <div className={className}>
        <span className="list-foot-range">
          {displayThreads.length === 0
            ? 'No threads'
            : `${page.offset + 1}–${page.offset + displayThreads.length}`}
        </span>
        <div className="list-foot-nav">
          <button
            type="button"
            className="row-act"
            aria-label="Previous page"
            title="Previous page"
            disabled={loading || page.offset === 0}
            onClick={() => onPageChange(Math.max(0, page.offset - page.limit))}
          >
            <ChevronLeft size={15} aria-hidden />
          </button>
          <button
            type="button"
            className="row-act"
            aria-label="Next page"
            title="Next page"
            disabled={loading || !page.hasMore}
            onClick={() => onPageChange(page.offset + page.limit)}
          >
            <ChevronRight size={15} aria-hidden />
          </button>
        </div>
      </div>
    ) : null;

  return (
    <section
      ref={sectionRef}
      className="pane list"
      aria-label="Thread list"
      onKeyDown={(event) => {
        // MailApp also has a bubbling window listener. A key on a secondary control must
        // never fall through to a destructive shortcut for the open reader thread.
        if (['e', '#', 'j', 'k'].includes(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.stopPropagation();
        }
        if (event.key !== 'Escape' || (!openMenu && !rowMenu)) return;
        event.preventDefault();
        event.stopPropagation();
        const owner = rowMenu ? rowMenuRef.current : toolbarRef.current;
        const opener = owner?.querySelector<HTMLButtonElement>('button[aria-expanded="true"]');
        if (opener) opener.focus();
        else if (rowMenu) focusRow(displayThreads.findIndex((item) => item.threadId === rowMenu.threadId));
        setOpenMenu(null);
        setRowMenu(null);
      }}
      data-chrome-hidden={isChromeHidden ? 'true' : undefined}
    >
      {selectionCount > 0 ? (
        <div className="list-head" data-chrome-hidden={isChromeHidden ? 'true' : undefined}>
          <div className="batch-bar">
            <div className="batch-head">
              <button
                type="button"
                role="checkbox"
                aria-checked={allSelected ? true : 'mixed'}
                className="select-check checked"
                aria-label={allSelected ? 'Clear selection' : 'Select all threads'}
                onClick={toggleSelectAll}
              >
                {allSelected ? <Check size={11} strokeWidth={3} aria-hidden /> : <Minus size={11} strokeWidth={3} aria-hidden />}
              </button>
              <span className="batch-count">{selectionCount} selected</span>
              <button type="button" className="batch-link" onClick={toggleSelectAll}>
                {allSelected ? 'Deselect all' : 'Select all'}
              </button>
              <button
                type="button"
                className="batch-close"
                aria-label="Clear selection"
                onClick={() => setSelectedIds(new Set())}
              >
                <X size={14} aria-hidden />
              </button>
            </div>

            <div className="batch-actions" ref={toolbarRef}>
              <button
                type="button"
                className="batch-act"
                title={selectedThreads.some((thread) => thread.unread) ? 'Mark as read' : 'Mark as unread'}
                aria-label={selectedThreads.some((thread) => thread.unread) ? 'Mark as read' : 'Mark as unread'}
                onClick={markSelectedReadState}
                disabled={batchBusy}
              >
                {selectedThreads.some((thread) => thread.unread) ? (
                  <MailOpen size={15} aria-hidden />
                ) : (
                  <Mail size={15} aria-hidden />
                )}
              </button>
              <button
                type="button"
                className={`batch-act${selectedThreads.length > 0 && selectedThreads.every((thread) => thread.flagged) ? ' active' : ''}`}
                title={selectedThreads.length > 0 && selectedThreads.every((thread) => thread.flagged) ? 'Remove star' : 'Add star'}
                aria-label={selectedThreads.length > 0 && selectedThreads.every((thread) => thread.flagged) ? 'Remove star' : 'Add star'}
                onClick={starSelected}
                disabled={batchBusy}
              >
                <Star
                  size={15}
                  fill={selectedThreads.length > 0 && selectedThreads.every((thread) => thread.flagged) ? 'currentColor' : 'none'}
                  aria-hidden
                />
              </button>
              <span className="batch-sep" aria-hidden />
              <button
                type="button"
                className="batch-act"
                title="Archive"
                aria-label="Archive selected threads"
                onClick={archiveSelected}
                disabled={batchBusy}
              >
                <Archive size={15} aria-hidden />
              </button>
              <button
                type="button"
                className="batch-act danger"
                title="Delete"
                aria-label="Delete selected threads"
                onClick={deleteSelected}
                disabled={batchBusy}
              >
                <Trash2 size={15} aria-hidden />
              </button>
              <div className="batch-pop-wrap">
                <button
                  type="button"
                  className="batch-act wide"
                  title="Snooze"
                  aria-label="Snooze selected threads"
                  aria-haspopup="menu"
                  aria-expanded={openMenu === 'snooze'}
                  onClick={() => setOpenMenu((current) => (current === 'snooze' ? null : 'snooze'))}
                  disabled={batchBusy}
                >
                  <Clock3 size={15} aria-hidden />
                  <ChevronDown size={10} className="batch-caret" aria-hidden />
                </button>
                {openMenu === 'snooze' ? (
                  <div className="batch-menu" role="menu" aria-label="Snooze presets">
                    <span className="batch-menu-label">Snooze until</span>
                    {SNOOZE_PRESETS.map((preset) => (
                      <button
                        key={preset.value}
                        type="button"
                        role="menuitem"
                        className="batch-menu-item"
                        onClick={() => snoozeSelected(preset.value)}
                      >
                        <Clock3 size={13} aria-hidden />
                        <span>{preset.label}</span>
                        <span className="batch-menu-meta">{snoozeHint(preset.value)}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
              <div className="batch-pop-wrap">
                <button
                  type="button"
                  className="batch-act wide"
                  title="Move to category"
                  aria-label="Move selected threads to a category"
                  aria-haspopup="menu"
                  aria-expanded={openMenu === 'move'}
                  onClick={() => setOpenMenu((current) => (current === 'move' ? null : 'move'))}
                  disabled={batchBusy}
                >
                  <FolderInput size={15} aria-hidden />
                  <ChevronDown size={10} className="batch-caret" aria-hidden />
                </button>
                {openMenu === 'move' ? renderMoveMenu(selectedThreads) : null}
              </div>
              <button
                type="button"
                className="batch-act"
                title="Save"
                aria-label="Save selected threads"
                onClick={() => void saveThreads(selectedThreads.map((thread) => thread.threadId))}
                disabled={batchBusy}
              >
                <Bookmark size={15} aria-hidden />
              </button>
              <div className="batch-pop-wrap">
                <button
                  type="button"
                  className="batch-act wide"
                  title="Labels"
                  aria-label="Label selected threads"
                  aria-haspopup="menu"
                  aria-expanded={openMenu === 'label'}
                  onClick={() => setOpenMenu((current) => (current === 'label' ? null : 'label'))}
                  disabled={batchBusy}
                >
                  <Tag size={15} aria-hidden />
                  <ChevronDown size={10} className="batch-caret" aria-hidden />
                </button>
                {openMenu === 'label' ? (
                  <div className="batch-menu" role="menu" aria-label="Apply label">
                    <span className="batch-menu-label">Label as</span>
                    {labels.length === 0 ? <span className="batch-menu-empty">No labels yet</span> : null}
                    {labels.map((label) => {
                      const ids = selectedThreads.map((thread) => thread.threadId);
                      const allHave =
                        selectedThreads.length > 0 &&
                        selectedThreads.every((thread) =>
                          threadLabelIds(thread).some((value) => resolveLabel(value)?.id === label.id),
                        );
                      return (
                        <button
                          key={label.id}
                          type="button"
                          role="menuitemcheckbox"
                          aria-checked={allHave}
                          className="batch-menu-item"
                          onClick={() => {
                            setOpenMenu(null);
                            toggleLabelOn(ids, label);
                          }}
                        >
                          <span className="label-dot" style={{ background: labelColorVar(label.color) }} aria-hidden />
                          <span>{label.name}</span>
                          {allHave ? <Check size={13} className="batch-menu-check" aria-hidden /> : null}
                        </button>
                      );
                    })}
                    {onCreateLabel ? (
                      <button
                        type="button"
                        role="menuitem"
                        className="batch-menu-item"
                        onClick={() => {
                          setOpenMenu(null);
                          onCreateLabel();
                        }}
                      >
                        <Plus size={13} aria-hidden />
                        <span>New label…</span>
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
              <span className="batch-sep" aria-hidden />
              <button
                type="button"
                className="batch-act"
                title="Cancel selection"
                aria-label="Cancel selection"
                onClick={() => setSelectedIds(new Set())}
              >
                <X size={15} aria-hidden />
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <div
        ref={listScrollRef}
        className="list-scroll"
        role="list"
        aria-label="Threads"
        onScroll={cancelGesture}
        onTouchStart={handleListTouchStart}
        onTouchEnd={handleListTouchEnd}
        onTouchCancel={cancelGesture}
        onPointerDownCapture={() => { swipeSuppressClickRef.current = false; }}
        onClickCapture={(event) => {
          if (swipeSuppressClickRef.current && event.detail !== 0) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      >
        {preview?.action === 'refresh' ? (
          <div
            className={`ptr-indicator${preview.ready ? ' ready' : ''}`}
            style={{ transform: `translateY(calc(${preview.offset}px - 100%))` }}
            aria-live="polite"
          >
            <RefreshCw size={14} className={preview.ready ? 'ptr-spin' : undefined} aria-hidden />
            <span>{preview.ready ? 'Release to sync' : 'Pull to refresh'}</span>
          </div>
        ) : null}

        {selectionCount === 0 ? (
          <>
            <div className="list-scroll-intro" data-phone-header={phoneHeader ? 'true' : undefined}>
              <div className="list-title-row">
                <h1 className="list-title">{title}</h1>
                <span className="list-count">
                  {syncing ? 'syncing' : `${threads.length} ${threads.length === 1 ? 'thread' : 'threads'}`}
                </span>
                <button
                  type="button"
                  className="list-refresh"
                  onClick={refresh}
                  disabled={syncing}
                  aria-label="Refresh"
                  title="Refresh"
                >
                  <RefreshCw size={14} aria-hidden />
                </button>
              </div>

              <div className="search">
                <Search size={15} aria-hidden />
                <input
                  id="mail-search"
                  type="search"
                  value={query}
                  onChange={(event) => onQueryChange(event.target.value)}
                  placeholder={`Search ${subtitle.toLowerCase()} - full text`}
                  aria-label="Search mail"
                  spellCheck={false}
                  autoComplete="off"
                  onFocus={() => setSearchFocused(true)}
                  onBlur={() => setSearchFocused(false)}
                />
                {query.length > 0 ? (
                  <button
                    type="button"
                    className="search-clear"
                    aria-label="Clear search"
                    onClick={() => onQueryChange('')}
                  >
                    <X size={13} aria-hidden />
                  </button>
                ) : null}
              </div>
              {/* The suite's phone pill already shows and clears the applied query. */}
              {!phoneHeader && searchChipText(query) ? (
                <div className="search-chip" role="status">
                  <Search size={13} aria-hidden />
                  <span className="search-chip-text">Results for “{searchChipText(query)}”</span>
                  <button
                    type="button"
                    className="search-chip-clear"
                    aria-label={searchChipClearLabel(query)}
                    onClick={() => onQueryChange('')}
                  >
                    <X size={13} aria-hidden />
                  </button>
                </div>
              ) : null}
            </div>

            <div className="focus-filter-sticky" ref={filterWrapRef}>
              {phoneHeader ? (
                <div className="mail-phone-head">
                  <div className="mail-phone-bar">
                    <button
                      type="button"
                      className="avatar mox mail-phone-avatar"
                      onClick={phoneHeader.onOpenFolders}
                      aria-label="Open folders and accounts"
                    >
                      {phoneHeader.avatarLabel}
                    </button>
                    <div className="mail-phone-title">
                      <div className="mail-phone-title-row">
                        <FolderTitleIcon folder={subtitle} />
                        <h1 className="mail-phone-title-text">{title}</h1>
                        <button
                          type="button"
                          className="mail-phone-folders"
                          onClick={phoneHeader.onOpenFolders}
                          aria-label="Open folders"
                        >
                          <ChevronDown size={18} aria-hidden />
                        </button>
                      </div>
                      {phoneHeader.account || updatedLabel(updatedAt, clock, syncing) ? (
                        <span className="mail-phone-account">
                          {[phoneHeader.account, updatedLabel(updatedAt, clock, syncing)].filter(Boolean).join(' \u00b7 ')}
                        </span>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      className="mail-phone-refresh"
                      onClick={refresh}
                      disabled={syncing}
                      aria-label="Refresh"
                      title="Refresh"
                    >
                      <RefreshCw size={18} aria-hidden />
                    </button>
                  </div>
                </div>
              ) : null}
              <div className="focus-filter-bar">
                <div
                  className="focus-tabs"
                  role="tablist"
                  aria-label="Inbox focus"
                  onKeyDown={(event) => {
                    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
                    const from = tabs.findIndex((node) => node === document.activeElement);
                    const to = from < 0 ? null : tabKeyTarget(event.key, from, tabs.length);
                    if (to === null) return;
                    event.preventDefault();
                    event.stopPropagation();
                    tabs[to]?.focus();
                    onFocusChange(FOCUS_TABS[to].value);
                  }}
                >
                  {FOCUS_TABS.map((tab) => {
                    const count =
                      tab.value === '' ? focusCounts?.all : tab.value === 'FOCUSED' ? focusCounts?.focused : focusCounts?.other;
                    return (
                      <button
                        key={tab.label}
                        type="button"
                        role="tab"
                        className="focus-tab"
                        tabIndex={focus === tab.value ? 0 : -1}
                        aria-selected={focus === tab.value}
                        onClick={() => onFocusChange(tab.value)}
                      >
                        <span>{tab.label}</span>
                        {compactCount(count) !== null ? (
                          <span className="focus-tab-count" aria-label={`${count} conversations`} title={`${count} conversations`}>
                            {compactCount(count)}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>

                {onFiltersChange ? (
                  <button
                    ref={filterButtonRef}
                    type="button"
                    className={`focus-filter-btn${filtersActive || filterSheetOpen ? ' active' : ''}`}
                    aria-expanded={filterSheetOpen}
                    aria-haspopup="dialog"
                    aria-label={filtersActive ? `Filter (${activeFilterCount} active)` : 'Filter'}
                    onClick={() => setFilterSheetOpen((open) => !open)}
                  >
                    <ListFilter size={15} aria-hidden />
                    <span>Filter</span>
                    {activeFilterCount > 0 ? (
                      <span className="focus-filter-badge" aria-hidden>{activeFilterCount}</span>
                    ) : null}
                  </button>
                ) : null}
              </div>

              {phoneHeader ? (
                <div className="mail-phone-chips" role="group" aria-label="Quick views">
                  {phoneHeader.chips.map((chip) => (
                    <button
                      key={chip.id}
                      type="button"
                      className="mail-phone-chip"
                      aria-pressed={phoneHeader.activeChip === chip.id}
                      onClick={() => phoneHeader.onChip(chip.id)}
                    >
                      <MailChipIcon id={chip.id} />
                      {chip.label}
                    </button>
                  ))}
                </div>
              ) : null}
              {onFiltersChange && filtersActive ? (
                <div className="active-filter-strip" role="group" aria-label="Active filters">
                  {filters.unread ? (
                    <button type="button" className="filter-chip on" aria-label="Remove Unread filter" onClick={() => updateFilters({ unread: false })}>
                      Unread <X size={11} aria-hidden />
                    </button>
                  ) : null}
                  {filters.hasAttachment ? (
                    <button type="button" className="filter-chip on" aria-label="Remove Has files filter" onClick={() => updateFilters({ hasAttachment: false })}>
                      Has files <X size={11} aria-hidden />
                    </button>
                  ) : null}
                  {filters.flagged ? (
                    <button type="button" className="filter-chip on" aria-label="Remove Flagged filter" onClick={() => updateFilters({ flagged: false })}>
                      Flagged <X size={11} aria-hidden />
                    </button>
                  ) : null}
                  {filters.pinned ? (
                    <button type="button" className="filter-chip on" aria-label="Remove Pinned filter" onClick={() => updateFilters({ pinned: false })}>
                      Pinned <X size={11} aria-hidden />
                    </button>
                  ) : null}
                  {filters.mentions ? (
                    <button type="button" className="filter-chip on" aria-label="Remove @Mentions filter" onClick={() => updateFilters({ mentions: false })}>
                      @Mentions <X size={11} aria-hidden />
                    </button>
                  ) : null}
                  {filters.from.trim() ? (
                    <button
                      type="button"
                      className="filter-chip on"
                      aria-label={`Remove From: ${filters.from.trim()} filter`}
                      onClick={() => {
                        setFromDraft('');
                        updateFilters({ from: '' });
                      }}
                    >
                      From: {filters.from.trim()} <X size={11} aria-hidden />
                    </button>
                  ) : null}
                  {filters.label ? (
                    <button type="button" className="filter-chip on" aria-label={`Remove ${resolveLabel(filters.label)?.name ?? filters.label} filter`} onClick={() => updateFilters({ label: '' })}>
                      {resolveLabel(filters.label)?.name ?? filters.label} <X size={11} aria-hidden />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="filter-clear"
                    onClick={() => {
                      setFromDraft('');
                      onFiltersChange(EMPTY_LIST_FILTERS);
                    }}
                  >
                    Clear all
                  </button>
                </div>
              ) : null}
            </div>
          </>
        ) : null}

      {onEmptyFolder && (subtitle === 'trash' || subtitle === 'spam') && displayThreads.length > 0 && !listError ? (
        <div className="list-empty-bar">
          <span>
            {subtitle === 'trash'
              ? 'Items in Trash can be deleted permanently.'
              : 'Messages in Spam can be deleted permanently.'}
          </span>
          <button type="button" className="list-empty-btn" onClick={onEmptyFolder}>
            <Trash2 size={14} aria-hidden />
            {subtitle === 'trash' ? 'Empty Trash' : 'Empty Spam'}
          </button>
        </div>
      ) : null}
        {listError ? (
          <div className={displayThreads.length ? 'inline-error list-refresh-error' : 'center-state'} role="alert">
            <ShieldAlert size={18} aria-hidden />
            <span>{listError}</span>
            <button type="button" className="btn sm ghost" disabled={syncing} onClick={refresh}>
              Retry
            </button>
          </div>
        ) : null}

        {!listError && syncing && threads.length === 0
          ? Array.from({ length: 7 }).map((_, index) => (
              <div key={`skeleton-${index}`} className="skeleton" style={{ height: 92 }} aria-hidden />
            ))
          : null}

        {!listError && !syncing && displayThreads.length === 0 ? (
          <div className={`empty-state empty-${emptyKind}`} role="status" aria-live="polite">
            <span className="empty-art" aria-hidden>
              {emptyKind === 'filters' || emptyKind === 'search' ? (
                <SearchX size={34} strokeWidth={1.5} />
              ) : emptyKind === 'trash' ? (
                <Trash2 size={34} strokeWidth={1.5} />
              ) : emptyKind === 'spam' ? (
                <ShieldCheck size={34} strokeWidth={1.5} />
              ) : emptyKind === 'label' ? (
                <Tag size={34} strokeWidth={1.5} />
              ) : (
                <svg width="88" height="88" viewBox="0 0 88 88" fill="none">
                  <rect className="empty-line" x="13" y="27" width="62" height="43" rx="11" strokeWidth="1.5" />
                  <path className="empty-line" d="M13 40h19l6.5 8h11L56 40h19" strokeWidth="1.5" strokeLinejoin="round" />
                  <circle className="empty-fill empty-line" cx="44" cy="50" r="13" strokeWidth="1.5" />
                  <path className="empty-accent" d="M38.5 50.2l3.8 3.8 7.6-8.2" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                  <path className="empty-faint" d="M26 19h36" strokeWidth="2" strokeLinecap="round" />
                  <path className="empty-faint" d="M32 13h24" strokeWidth="2" strokeLinecap="round" />
                </svg>
              )}
            </span>
            <span className="empty-title">{emptyTitle}</span>
            <span className="empty-subtext">{emptySubtext}</span>
            {emptyKind === 'filters' && onFiltersChange ? (
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => {
                  setFromDraft('');
                  onFiltersChange(EMPTY_LIST_FILTERS);
                }}
              >
                Clear filters
              </button>
            ) : null}
            {emptyKind === 'search' ? (
              <button type="button" className="btn sm ghost" onClick={() => onQueryChange('')}>
                Clear search
              </button>
            ) : null}
            {onCompose && (emptyKind === 'inbox' || emptyKind === 'quiet' || emptyKind === 'label' || emptyKind === 'archive') ? (
              <button type="button" className="btn primary sm empty-compose" onClick={onCompose}>
                <SquarePen size={13} aria-hidden />
                New mail
              </button>
            ) : null}
          </div>
        ) : null}

        {displayThreads.map((thread, index) => {
              const unread = thread.unread;
              const selected = selectedIds.has(thread.threadId);
              const active = highlightIndex === index;
              const tabIndex = rovingTabIndex(index, highlightIndex, displayThreads.length);
              const outgoing = subtitle === 'sent' || subtitle === 'drafts' || thread.folder === 'SENT' || thread.folder === 'DRAFTS';
              const recipients = outgoing ? recipientLabel(thread) : null;
              const sender = recipients ?? senderLabel(thread);
              const senderDisplay = recipients ? `To: ${recipients}` : sender;
              const participants = participantCount(thread);
              const messageCount = thread.messageCount || thread.messages?.length || 1;
              const security = securityState(thread);
              const SecurityIcon = security.Icon;
              const category = categoryMeta(thread.category);
              const CategoryIcon = category.icon;
              const groupHeader = groupHeaders[index];
              const swipe = preview?.threadId === thread.threadId && preview.intent === 'horizontal' ? preview : null;
              const rowOffsetX = swipe?.offset ?? 0;
              const menuOpen = rowMenu?.threadId === thread.threadId;
              return (
                <Fragment key={thread.threadId}>
                {groupHeader ? (
                  <div className="list-group-head" role="presentation">
                    {groupHeader}
                  </div>
                ) : null}
                <div className={`thread-swipe-wrap${menuOpen ? ' menu-open' : ''}`}>
                  {swipe && swipe.action !== 'refresh' && swipe.action !== 'none' ? (
                    <SwipePreview action={swipe.action} thread={thread} ready={swipe.ready} offset={rowOffsetX} />
                  ) : null}
                <div
                  role="listitem"
                  ref={(node) => {
                    if (node) rowRefs.current.set(thread.threadId, node);
                    else rowRefs.current.delete(thread.threadId);
                  }}
                  className={`thread-row${unread ? ' unread' : ''}${selected ? ' is-selected' : ''}${active ? ' is-active' : ''}${rowOffsetX !== 0 ? ' is-swiping' : ''}`}
                  style={rowOffsetX !== 0 ? { transform: `translate3d(${rowOffsetX}px, 0, 0)` } : undefined}
                  aria-current={active ? 'true' : undefined}
                  data-thread-id={thread.threadId}
                  onFocus={() => setHighlightIndex(index)}
                  onClick={() => {
                    if (selectionCount > 0) {
                      setHighlightIndex(index);
                      toggleSelected(thread.threadId);
                      return;
                    }
                    onSelect(thread);
                  }}
                  title={thread.subject || '(no subject)'}
                >
                  {/* A sibling button keeps selection and quick actions out of the trigger's accessible name.
                      Its click bubbles to the existing row delegate, including in batch mode. */}
                  <button
                    type="button"
                    className="thread-trigger"
                    tabIndex={tabIndex}
                    aria-label={`${selectionCount ? (selected ? 'Deselect' : 'Select') : 'Open'} ${unread ? 'unread ' : ''}${senderDisplay}: ${thread.subject || '(no subject)'}`}
                    aria-pressed={selectionCount ? selected : undefined}
                    onKeyDown={(event) => {
                      if (event.metaKey || event.altKey || event.ctrlKey || event.nativeEvent.isComposing) return;
                      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
                      event.preventDefault();
                      event.stopPropagation();
                      if (event.key === 'Home') focusRow(0);
                      else if (event.key === 'End') focusRow(displayThreads.length - 1);
                      else moveHighlight(event.key === 'ArrowDown' ? 1 : -1);
                    }}
                  />
                  {unread ? <span className="unread-dot" role="img" aria-label="Unread" /> : null}
                  <button
                    type="button"
                    tabIndex={tabIndex}
                    role="checkbox"
                    aria-checked={selected}
                    aria-label={selected ? `Deselect ${sender}` : `Select ${sender}`}
                    className={`select-check${selected ? ' checked' : ''}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      setHighlightIndex(index);
                      toggleSelected(thread.threadId);
                    }}
                  >
                    {selected ? <Check size={11} strokeWidth={3} aria-hidden /> : null}
                  </button>

                  <button
                    type="button"
                    tabIndex={tabIndex}
                    className={`thread-avatar tone-${avatarTone(sender)}${selected ? ' is-checked' : ''}`}
                    aria-label={selected ? `Deselect ${sender}` : `Select ${sender}`}
                    aria-pressed={selected}
                    onClick={(event) => {
                      event.stopPropagation();
                      setHighlightIndex(index);
                      toggleSelected(thread.threadId);
                    }}
                  >
                    {selected ? <Check size={15} strokeWidth={2.75} aria-hidden /> : avatarInitials(sender)}
                  </button>

                  <div className="thread-body">
                    <div className="thread-top">
                      <span className="thread-sender">{senderDisplay}</span>
                      {messageCount > 1 ? (
                        <span
                          className="participant-pill"
                          title={`${messageCount} messages, ${participants} participant${participants === 1 ? '' : 's'}`}
                        >
                          {messageCount}
                        </span>
                      ) : null}
                      <span className={`security-icon ${security.tone}`} title={security.label} aria-label={security.label}>
                        <SecurityIcon size={12} aria-hidden />
                      </span>
                      {thread.hasAttachments ? (
                        <span className="attach-icon" title="Has attachments" role="img" aria-label="Has attachments">
                          <Paperclip size={12} aria-hidden />
                        </span>
                      ) : null}
                      <span className="thread-time">{formatTimestamp(thread.lastMessageAt)}</span>
                    </div>

                    <div className="thread-subject-row">
                      <span className="thread-subject">
                        {thread.pinned ? (
                          <span className="thread-pin" role="img" aria-label="Pinned" title="Pinned">
                            <Pin size={12} aria-hidden />
                          </span>
                        ) : null}
                        {thread.importance === 'high' ? (
                          <span className="thread-importance" role="img" aria-label="High importance" title="High importance">
                            !
                          </span>
                        ) : null}
                        {thread.subject || '(no subject)'}
                      </span>
                    </div>

                    <p className="thread-snippet">{previewWithoutLinkQueries(thread.snippet) || 'No preview available.'}</p>

                    <div className="thread-bottom">
                      <span className="cat-chip" title={`Category: ${category.label}`}>
                        <CategoryIcon size={10} aria-hidden />
                        {category.label}
                      </span>
                      {thread.folder !== 'INBOX' ? (
                        <span className="cat-chip ghost">{thread.folder.toLowerCase()}</span>
                      ) : null}
                      {threadLabelIds(thread).map((value) => {
                        const label = resolveLabel(value);
                        const name = label?.name ?? value;
                        return (
                          <span
                            key={value}
                            className="label-chip"
                            style={{ color: labelColorVar(label?.color), background: labelSoftVar(label?.color) }}
                          >
                            {label?.name === SAVE_LABEL_NAME ? <Bookmark size={9} aria-hidden /> : null}
                            {name}
                          </span>
                        );
                      })}
                    </div>
                  </div>

                  {hoverActions.length > 0 || menuOpen ? (
                    <div
                      className={`row-actions${menuOpen ? ' pinned' : ''}${menuOpen && rowMenu.viaSwipe ? ' swipe-menu' : ''}`}
                      onClick={(event) => event.stopPropagation()}
                      ref={menuOpen ? rowMenuRef : undefined}
                    >
                      {hoverActions.map((action) => {
                        const meta = HOVER_META[action];
                        const labelText =
                          action === 'read'
                            ? thread.unread
                              ? 'Mark as read'
                              : 'Mark as unread'
                            : action === 'flag'
                              ? thread.flagged
                                ? 'Remove star'
                                : 'Add star'
                              : meta.label;
                        const icon =
                          action === 'archive' ? (
                            <Archive size={14} aria-hidden />
                          ) : action === 'trash' ? (
                            <Trash2 size={14} aria-hidden />
                          ) : action === 'read' ? (
                            thread.unread ? (
                              <MailOpen size={14} aria-hidden />
                            ) : (
                              <Mail size={14} aria-hidden />
                            )
                          ) : action === 'snooze' ? (
                            <Clock3 size={14} aria-hidden />
                          ) : action === 'label' ? (
                            <Tag size={14} aria-hidden />
                          ) : (
                            <Star size={14} fill={thread.flagged ? 'currentColor' : 'none'} aria-hidden />
                          );
                        return (
                          <button
                            key={action}
                            type="button"
                            tabIndex={tabIndex}
                            className={`row-act${action === 'trash' ? ' danger' : ''}`}
                            title={labelText}
                            aria-label={labelText}
                            aria-haspopup={action === 'snooze' || action === 'label' ? 'menu' : undefined}
                            aria-expanded={
                              action === 'snooze' || action === 'label'
                                ? rowMenu?.threadId === thread.threadId && rowMenu.kind === action
                                : undefined
                            }
                            onClick={() => runHoverAction(action, thread)}
                          >
                            {icon}
                          </button>
                        );
                      })}
                      {hoverActions.length > 0 && !hoverActions.includes('label') ? (
                        <button
                          type="button"
                          tabIndex={tabIndex}
                          className="row-act"
                          title="Save"
                          aria-label="Save"
                          onClick={() => void saveThreads([thread.threadId])}
                        >
                          <Bookmark size={14} aria-hidden />
                        </button>
                      ) : null}

                      {menuOpen && rowMenu.kind === 'move' ? renderMoveMenu([thread], true) : null}
                      {menuOpen && rowMenu.kind === 'snooze' ? (
                        <div className="batch-menu row-menu" role="menu" aria-label="Snooze presets">
                          <span className="batch-menu-label">Snooze until</span>
                          {SNOOZE_PRESETS.map((preset) => (
                            <button
                              key={preset.value}
                              type="button"
                              role="menuitem"
                              className="batch-menu-item"
                              onClick={() => snoozeOne(thread.threadId, preset.value)}
                            >
                              <Clock3 size={13} aria-hidden />
                              <span>{preset.label}</span>
                              <span className="batch-menu-meta">{snoozeHint(preset.value)}</span>
                            </button>
                          ))}
                        </div>
                      ) : null}

                      {rowMenu?.threadId === thread.threadId && rowMenu.kind === 'label' ? (
                        <div className="batch-menu row-menu" role="menu" aria-label="Labels">
                          <button
                            type="button"
                            role="menuitem"
                            className="batch-menu-item"
                            onClick={() => {
                              setRowMenu(null);
                              void saveThreads([thread.threadId]);
                            }}
                          >
                            <Bookmark size={13} aria-hidden />
                            <span>Save</span>
                          </button>
                          {labels.length > 0 ? <span className="batch-menu-label">Label as</span> : null}
                          {labels
                            .filter((label) => label.name !== SAVE_LABEL_NAME)
                            .map((label) => {
                              const has = threadLabelIds(thread).some((value) => resolveLabel(value)?.id === label.id);
                              return (
                                <button
                                  key={label.id}
                                  type="button"
                                  role="menuitemcheckbox"
                                  aria-checked={has}
                                  className="batch-menu-item"
                                  onClick={() => {
                                    setRowMenu(null);
                                    toggleLabelOn([thread.threadId], label);
                                  }}
                                >
                                  <span className="label-dot" style={{ background: labelColorVar(label.color) }} aria-hidden />
                                  <span>{label.name}</span>
                                  {has ? <Check size={13} className="batch-menu-check" aria-hidden /> : null}
                                </button>
                              );
                            })}
                          {onCreateLabel ? (
                            <button
                              type="button"
                              role="menuitem"
                              className="batch-menu-item"
                              onClick={() => {
                                setRowMenu(null);
                                onCreateLabel();
                              }}
                            >
                              <Plus size={13} aria-hidden />
                              <span>New label…</span>
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  <button
                    type="button"
                    tabIndex={tabIndex}
                    className={`thread-star${thread.flagged ? ' active' : ''}`}
                    aria-label={thread.flagged ? 'Remove star' : 'Add star'}
                    aria-pressed={thread.flagged}
                    onClick={(event) => {
                      event.stopPropagation();
                      void toggleThreadStar(thread);
                    }}
                  >
                    <Star size={15} fill={thread.flagged ? 'currentColor' : 'none'} className="thread-star-star" aria-hidden />
                    <Flag size={22} fill={thread.flagged ? 'currentColor' : 'none'} className="thread-star-flag" aria-hidden />
                  </button>
                </div>
                </div>
                </Fragment>
              );
            })}
        {/* Phones: the pager scrolls with the list, above the fixed search pill and FAB row.
            mail.css shows exactly one of the two pagers at each width. */}
        {page && onPageChange && (page.offset > 0 || page.hasMore) ? renderPager('list-foot list-foot-inline') : null}
      </div>

      {page && onPageChange && (page.offset > 0 || page.hasMore) ? renderPager('list-foot') : null}
      {onFiltersChange && filterSheetOpen ? (
        <div ref={filterSheetRef}>
          <div
            className="filter-sheet-scrim"
            role="presentation"
            onClick={() => setFilterSheetOpen(false)}
          />
          <div
            className="filter-sheet"
            role="dialog"
            aria-modal="false"
            aria-label="Filters"
            style={filterPlacement}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <span className="filter-sheet-handle" aria-hidden />
            <div className="filter-sheet-head">
              <button
                type="button"
                className="filter-sheet-icon-btn"
                aria-label="Close filters"
                onClick={() => setFilterSheetOpen(false)}
              >
                <X size={16} aria-hidden />
              </button>
              <h3>Filters</h3>
              {filtersActive ? (
                <button
                  type="button"
                  className="filter-sheet-action"
                  onClick={() => {
                    setFromDraft('');
                    onFiltersChange(EMPTY_LIST_FILTERS);
                  }}
                >
                  Reset
                </button>
              ) : (
                <button
                  type="button"
                  className="filter-sheet-action primary"
                  onClick={() => setFilterSheetOpen(false)}
                >
                  Done
                </button>
              )}
            </div>

            <div className="filter-sheet-chips" role="group" aria-label="Quick filters">
              <button
                type="button"
                className={`filter-pill${filters.unread ? ' on' : ''}`}
                aria-pressed={filters.unread}
                onClick={() => updateFilters({ unread: !filters.unread })}
              >
                <Mail size={13} aria-hidden />
                <span>Unread Emails</span>
                {filters.unread ? <X size={12} aria-hidden /> : <Plus size={12} aria-hidden />}
              </button>
              <button
                type="button"
                className={`filter-pill${filters.hasAttachment ? ' on' : ''}`}
                aria-pressed={filters.hasAttachment}
                onClick={() => updateFilters({ hasAttachment: !filters.hasAttachment })}
              >
                <Paperclip size={13} aria-hidden />
                <span>Has Attachments</span>
                {filters.hasAttachment ? <X size={12} aria-hidden /> : <Plus size={12} aria-hidden />}
              </button>
              <button
                type="button"
                className={`filter-pill${filters.flagged ? ' on' : ''}`}
                aria-pressed={Boolean(filters.flagged)}
                onClick={() => updateFilters({ flagged: !filters.flagged })}
              >
                <Flag size={13} aria-hidden />
                <span>Flagged</span>
                {filters.flagged ? <X size={12} aria-hidden /> : <Plus size={12} aria-hidden />}
              </button>
              <button
                type="button"
                className={`filter-pill${filters.pinned ? ' on' : ''}`}
                aria-pressed={Boolean(filters.pinned)}
                onClick={() => updateFilters({ pinned: !filters.pinned })}
              >
                <Pin size={13} aria-hidden />
                <span>Pinned</span>
                {filters.pinned ? <X size={12} aria-hidden /> : <Plus size={12} aria-hidden />}
              </button>
              <button
                type="button"
                className={`filter-pill${filters.mentions ? ' on' : ''}`}
                aria-pressed={Boolean(filters.mentions)}
                onClick={() => updateFilters({ mentions: !filters.mentions })}
              >
                <AtSign size={13} aria-hidden />
                <span>@Mentions Me</span>
                {filters.mentions ? <X size={12} aria-hidden /> : <Plus size={12} aria-hidden />}
              </button>
            </div>

            <div className="filter-sheet-fields">
              <label className="filter-sheet-field">
                <span><User size={13} aria-hidden /> From sender</span>
                <input
                  type="text"
                  value={fromDraft}
                  placeholder="name or email@example.com"
                  aria-label="Filter by sender"
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(event) => setFromDraft(event.target.value)}
                  onBlur={() => {
                    if (fromDraft.trim() !== filters.from.trim()) updateFilters({ from: fromDraft.trim() });
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      updateFilters({ from: fromDraft.trim() });
                      setFilterSheetOpen(false);
                    }
                  }}
                />
              </label>

              {labels.length > 0 ? (
                <label className="filter-sheet-field">
                  <span><Tag size={13} aria-hidden /> Label</span>
                  <select
                    value={filters.label}
                    aria-label="Filter by label"
                    onChange={(event) => updateFilters({ label: event.target.value })}
                  >
                    <option value="">Any label</option>
                    {labels.map((label) => (
                      <option key={label.id} value={label.id}>
                        {label.name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>

            <div className="filter-sheet-foot">
              <button
                type="button"
                className="btn primary filter-sheet-apply"
                onClick={() => {
                  if (fromDraft.trim() !== filters.from.trim()) updateFilters({ from: fromDraft.trim() });
                  setFilterSheetOpen(false);
                }}
              >
                Apply Filters
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
