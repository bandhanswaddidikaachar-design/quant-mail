import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Haptics from 'expo-haptics';
import {
  ActivityIndicator,
  Alert,
  AppState,
  BackHandler,
  FlatList,
  Modal,
  Platform,
  RefreshControl,
  ScrollView,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  AlertTriangle,
  Archive,
  Calendar,
  Check,
  CheckCheck,
  ChevronDown,
  Clock,
  FileText,
  Inbox,
  Info,
  Filter,
  Mail,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  SquarePen,
  Star,
  Tag,
  Trash2,
  X,
} from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { Account, Category, Draft, Focus, Folder, RootTabParamList, Thread, ThreadPatch } from '../types';
import { apiClient, isApiError } from '../lib/api-client';
import {
  emptyFolder,
  getPrefs,
  listLabels,
  listThreads,
  listViews,
  moveThread,
  patchThread,
  setThreadLabels,
} from '../lib/api-mail';
import { withDateHeaders } from '../lib/thread-groups';
import type { DateGroup } from '../lib/thread-groups';
import type { LabeledThread, MailLabel, MailView, MoveFolder, ThreadListQuery } from '../lib/api-mail';
import {
  applyLabelChange,
  batchLabel,
  buildUndoItems,
  dismissAnnouncement,
  dismissStatus,
  hasLabel,
  forgetStatus,
  isMoveTarget,
  isStatusDismissed,
  labelChange,
  labelNotice,
  labelState,
  loadDismissals,
  moveNotice,
  moveTargets,
  moveTargetTitle,
  saveDismissals,
  shouldStarAll,
  starNotice,
  labelChangeRemoves,
  mapBatch,
  createMutationLock,
  selectionAnnouncement,
  undoConflicts,
  updatedCaption,
  FOLDER_TITLES,
  inboxTitle,
} from '../lib/inbox-triage';
import type { InboxDismissals, MoveTarget } from '../lib/inbox-triage';
import { storage } from '../lib/storage';
import { useScrollChrome, useTabScrollChrome } from '../lib/scroll-chrome';
import { canSyncAccount, mapAccount } from '../lib/account-mapping';
import { needsReconnect } from '../lib/api-settings';
import { createInboxRefresh, type RefreshReason } from '../lib/inbox-refresh';
import { inboxSelectionBackAction } from '../lib/inbox-selection-back';
import { BOTTOM_SCRIM_BANDS, headerCaptionLines, inboxChromeLockedVisible } from '../lib/inbox-chrome';
import { inboxEmptyLayout, selectedFolderColors } from '../lib/inbox-presentation';
import { sendMail } from '../lib/api-compose';
import {
  countOutbox,
  flushOutbox,
  isOfflineError,
  loadCachedThreads,
  saveCachedThreads,
} from '../lib/offline-cache';
import type { OutboxItem } from '../lib/offline-cache';
import {
  avatarColor,
  errorMessage,
  formatScheduledAt,
  initialsFor,
  rn,
  snoozePresets,
} from '../lib/mail-utils';
import type { SnoozePreset } from '../lib/mail-utils';
import { FolderDrawer } from '../components/FolderDrawer';
import { quantyNavigation, type MailNavigator } from '../lib/quanty-navigation';
import { SearchPill } from '../components/SearchPill';
import { UnifiedResults } from '../components/UnifiedResults';
import {
  activeMailFilterCount,
  NO_MAIL_FILTERS,
  toggleMailFilter,
  type MailSearchFilter,
  type MailSearchFilters,
  type UnifiedTarget,
} from '../lib/unified-search';
import { QuantyChatModal } from '../components/QuantyChatModal';
import { QuantyPillButton } from '../components/QuantyPillButton';
import { FolderInputIcon, ListFilterIcon } from '../components/mail-icons';
import {
  DEFAULT_SWIPE_PREFS,
  DraftRow,
  SWIPE_PREFS_KEY,
  SwipePrefs,
  ThreadAction,
  ThreadCard,
  ThreadCardSkeleton,
  resolveSwipePrefs,
  swipeActionVerb,
} from '../components/ThreadCard';

export interface InboxScreenProps {
  route?: { params?: RootTabParamList['Mail'] };
  navigation: {
    setParams: (params: RootTabParamList['Mail']) => void;
    navigate: MailNavigator;
  };
}

type ViewFilter = 'ALL' | 'UNREAD' | 'STARRED';
type ViewChip = 'INBOX' | 'UNREAD' | 'STARRED' | 'DRAFTS' | 'SENT';
type CategoryFilter = Category | 'ALL';
type FocusFilter = Focus | 'ALL';

type ListRow =
  | { kind: 'header'; key: string; label: DateGroup }
  | { kind: 'thread'; key: string; thread: Thread }
  | { kind: 'draft'; key: string; draft: Draft };

const PAGE_SIZE = 50;
const SKELETON_COUNT = 8;
const UNREAD_COUNT_CAP = 100;
// Header chips invert the header pair. Keep pressed feedback visible without fading
// light-theme text below WCAG AA 4.5:1 (0.8 opacity drops it to 4.04:1).
const CHIP_PRESS_OPACITY = 0.9;

const FOLDER_ICONS: Record<Folder, any> = {
  INBOX: Inbox,
  SENT: Send,
  DRAFTS: FileText,
  SNOOZED: Clock,
  SCHEDULED: Calendar,
  ARCHIVE: Archive,
  SPAM: ShieldAlert,
  TRASH: Trash2,
};

const VIEW_CHIPS: Array<{ id: ViewChip; label: string; Icon: any }> = [
  { id: 'INBOX', label: 'Inbox', Icon: Inbox },
  { id: 'UNREAD', label: 'Unread', Icon: Mail },
  { id: 'STARRED', label: 'Starred', Icon: Star },
  { id: 'DRAFTS', label: 'Drafts', Icon: FileText },
  { id: 'SENT', label: 'Sent', Icon: Send },
];

const CATEGORY_OPTIONS: Array<{ id: CategoryFilter; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'PRIMARY', label: 'Primary' },
  { id: 'SOCIAL', label: 'Social' },
  { id: 'UPDATES', label: 'Updates' },
  { id: 'PROMOTIONS', label: 'Promotions' },
  { id: 'FORUMS', label: 'Forums' },
];

const FOCUS_OPTIONS: Array<{ id: FocusFilter; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'FOCUSED', label: 'Focused' },
  { id: 'OTHER', label: 'Other' },
];

const SHOW_OPTIONS: Array<{ id: ViewFilter; label: string }> = [
  { id: 'ALL', label: 'All mail' },
  { id: 'UNREAD', label: 'Unread' },
  { id: 'STARRED', label: 'Starred' },
];

function haptic(kind: 'select' | 'success' | 'warning'): void {
  try {
    const run = kind === 'select'
      ? Haptics.selectionAsync()
      : Haptics.notificationAsync(kind === 'success'
        ? Haptics.NotificationFeedbackType.Success
        : Haptics.NotificationFeedbackType.Warning);
    void run.catch(() => undefined);
  } catch {
    // Haptics are optional (web, simulators).
  }
}

// React 18 includes memo; the mobile workspace's minimal React declaration omits it.
const { memo } = React as typeof React & { memo<P>(component: React.FC<P>): React.FC<P> };
const InboxThread = memo(ThreadCard);
const InboxDraft = memo(DraftRow);
const rowKey = (row: ListRow): string => row.key;
const labelsOf = (thread: Thread): string[] => (thread as LabeledThread).labels ?? [];

function mergeThread(current: Thread, updated: Thread): Thread {
  return { ...current, ...updated, messages: updated.messages ?? current.messages };
}

function formatUnread(count: number): string {
  return count >= UNREAD_COUNT_CAP ? `${UNREAD_COUNT_CAP - 1}+` : String(count);
}

interface FilterPillProps {
  label: string;
  active: boolean;
  onPress: () => void;
  dotColor?: string;
}

function FilterPill({ label, active, onPress, dotColor }: FilterPillProps): React.ReactNode {
  const { colors } = useTheme();
  const styles = useStyles();
  const P = rn.Pressable;
  return (
    <P
      onPress={onPress}
      style={({ pressed }: { pressed: boolean }) => [
        styles.pill,
        active && styles.pillActive,
        pressed && styles.pillPressed,
        pressed && active && styles.pillActivePressed,
      ]}
      hitSlop={{ top: 5, bottom: 5, left: 0, right: 0 }}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      accessibilityLabel={label}
    >
      {dotColor ? <View style={[styles.pillDot, { backgroundColor: dotColor }]} /> : null}
      <Text style={[styles.pillText, active && styles.pillTextActive]}>{label}</Text>
      {active ? <Check size={13} color={colors.accentHover} /> : null}
    </P>
  );
}

export function InboxScreen({ navigation, route }: InboxScreenProps): React.ReactNode {
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const styles = useStyles();
  const { chromeAnim, chromeHidden, tabBarHeight } = useScrollChrome();
  const [headerHeight, setHeaderHeight] = useState(148);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [listHeaderHeight, setListHeaderHeight] = useState(0);
  const [barHeight, setBarHeight] = useState(56);
  const [keyboardLift, setKeyboardLift] = useState(0);
  const [searchFocused, setSearchFocused] = useState(false);
  const listRef = useRef<{ scrollToOffset(options: { offset: number; animated: boolean }): void } | null>(null);
  const selectedChip = selectedFolderColors(colors.headerBackground, colors.headerText);
  // Android resizes the screen itself. Only iOS needs the additional animated offset.
  const bottomClearance = tabBarHeight + barHeight + 2 * spacing.md + keyboardLift;
  const emptyLayout = inboxEmptyLayout(viewportHeight, headerHeight + listHeaderHeight, bottomClearance);

  const [accounts, setAccounts] = useState<Account[]>([]);
  const [activeAccountId, setActiveAccountId] = useState<string | null>(null);
  const [accountsReady, setAccountsReady] = useState(false);
  const [folder, setFolder] = useState<Folder>('INBOX');
  const [viewFilter, setViewFilter] = useState<ViewFilter>('ALL');
  const [category, setCategory] = useState<CategoryFilter>('ALL');
  const [focus, setFocus] = useState<FocusFilter>('ALL');
  const [query, setQuery] = useState('');
  const searchActive = searchFocused || !!query.trim();
  const [debouncedQuery, setDebouncedQuery] = useState('');
  // Extra mail filters offered under the search pill; they apply only while a query is active.
  const [searchFilters, setSearchFilters] = useState<MailSearchFilters>(NO_MAIL_FILTERS);
  const [searchCommit, setSearchCommit] = useState(0);
  const [filterOpen, setFilterOpen] = useState(false);
  const [quantyOpen, setQuantyOpen] = useState(false);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [inboxUnread, setInboxUnread] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchActing, setBatchActing] = useState(false);
  const [lastLoadedAt, setLastLoadedAt] = useState<number | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  const [snoozeTargets, setSnoozeTargets] = useState<Thread[]>([]);
  const [snoozing, setSnoozing] = useState(false);
  const [swipePrefs, setSwipePrefs] = useState<SwipePrefs>(DEFAULT_SWIPE_PREFS);
  // null until storage has been read, so a dismissed notice never flashes on a cold start.
  const [dismissals, setDismissals] = useState<InboxDismissals | null>(null);
  const [labelOpen, setLabelOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const busy = useMemo(() => createMutationLock(), []);
  // A large Select all spans multiple request windows; stop dispatching after logout/unmount.
  const signedOut = useRef(false);
  useEffect(() => storage.onAuthChange((token) => {
    if (!token) signedOut.current = true;
  }), []);
  const [labelBusy, setLabelBusy] = useState<string | null>(null);
  const [labels, setLabels] = useState<MailLabel[]>([]);
  const [views, setViews] = useState<MailView[]>([]);
  const [activeLabelId, setActiveLabelId] = useState<string | null>(null);
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [listsError, setListsError] = useState<string | null>(null);
  const [offlineMode, setOfflineMode] = useState(false);
  const [outboxCount, setOutboxCount] = useState(0);
  const [outboxNotice, setOutboxNotice] = useState<string | null>(null);
  const [undoBar, setUndoBar] = useState<{
    message: string;
    items: Array<{ threadId: string; previousFolder: Folder; snoozedUntil?: string }>;
  } | null>(null);
  // Read by timers and async completions, which would otherwise see a stale render's bar.
  const undoBarRef = useRef<typeof undoBar>(null);
  const setUndoBarNow = (next: typeof undoBar) => {
    undoBarRef.current = next;
    setUndoBar(next);
  };

  const requestSeq = useRef(0);
  const rawCountRef = useRef(0);
  const threadsRef = useRef<Thread[]>([]);
  threadsRef.current = threads;
  const dismissalsRef = useRef<InboxDismissals | null>(null);
  const lift = useRef(new rn.Animated.Value(0)).current;
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const outboxNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const outboxFlushing = useRef(false);
  const fetchingMore = useRef(false);
  const refreshGate = useMemo(() => createInboxRefresh(), []);
  const refreshRef = useRef<(reason: RefreshReason) => Promise<void>>(async () => {});
  const unreadSeq = useRef(0);
  const countedAccount = useRef<string | null | undefined>(undefined);
  const loadedScope = useRef('');
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestSeq.current++;
      unreadSeq.current++;
      if (undoTimer.current) clearTimeout(undoTimer.current);
      if (outboxNoticeTimer.current) clearTimeout(outboxNoticeTimer.current);
    };
  }, []);

  // Discard stale selections after a pull removes a thread or the active search changes.
  useEffect(() => {
    if (!selectedIds.size) {
      setLabelOpen(false);
      setMoveOpen(false);
      return;
    }
    const remaining = threads.filter((thread) => selectedIds.has(thread.threadId));
    if (remaining.length < selectedIds.size) setSelectedIds(new Set(remaining.map((thread) => thread.threadId)));
  }, [threads, selectedIds]);

  const presets: SnoozePreset[] = useMemo(() => snoozePresets(), []);

  // Keeps the "Updated N min ago" caption honest without re-rendering rows (rows are memoized).
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  /** Dismissals are per device: the tip is global; status keys include the mailbox and status. */
  const commitDismissals = (change: (current: InboxDismissals) => InboxDismissals): void => {
    const base = dismissalsRef.current;
    if (!base) return;
    const next = change(base);
    if (next === base) return;
    dismissalsRef.current = next;
    setDismissals(next);
    void saveDismissals(storage, next);
  };

  useEffect(() => {
    void loadDismissals(storage).then((loaded) => {
      if (!mounted.current || dismissalsRef.current) return;
      dismissalsRef.current = loaded;
      setDismissals(loaded);
    });
  }, []);

  const isDrafts = folder === 'DRAFTS';
  const filtersApply = folder === 'INBOX' && activeViewId === null && activeLabelId === null;
  const isSelectionMode = selectedIds.size > 0;
  const chromeLocked = isSelectionMode || searchFocused || !!query || drawerOpen || filterOpen || quantyOpen || snoozeTargets.length > 0;
  const scopeFor = (id: string | null) => JSON.stringify([
    id, folder, viewFilter, category, focus, isDrafts ? '' : debouncedQuery, activeLabelId, activeViewId,
    debouncedQuery ? searchFilters : null,
  ]);
  const scope = scopeFor(activeAccountId);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  // The Inbox list never retracts the header, chips, search pill or tab bar (lib/inbox-chrome.ts).
  // Chrome never retracts here, so the list needs no JS onScroll/onLayout/onContentSizeChange handlers
  // (they only fed the hide logic and cost a JS event every 16 ms while scrolling). The hook still
  // resets the shared chrome state on focus and keyboard changes.
  useTabScrollChrome(inboxChromeLockedVisible(chromeLocked), scope);

  useEffect(() => {
    if (!route?.params?.openQuanty) return;
    navigation.setParams({ openQuanty: undefined });
    setQuantyOpen(true);
  }, [route?.params?.openQuanty, navigation]);

  const activeAccount = accounts.find((account) => account.accountId === activeAccountId) ?? null;
  const activeFilterCount = filtersApply
    ? (category !== 'ALL' ? 1 : 0) + (focus !== 'ALL' ? 1 : 0)
    : 0;

  // --------------------------------------------------------------------------
  // Preferences, accounts, counts
  // --------------------------------------------------------------------------

  const applySwipePrefs = (next: SwipePrefs) => {
    setSwipePrefs((prev) => (prev.left.join() === next.left.join() && prev.right.join() === next.right.join() ? prev : next));
  };

  /** Server `swipeActions` win; the local mirror covers offline or a missing prefs route. */
  const loadSwipePrefs = async (current: () => boolean): Promise<void> => {
    try {
      const prefs = await getPrefs();
      if (!current()) return;
      if (prefs.swipeActions) {
        const next = resolveSwipePrefs(prefs.swipeActions);
        applySwipePrefs(next);
        await storage.setItem(SWIPE_PREFS_KEY, JSON.stringify(next));
        return;
      }
    } catch {
      // Fall through to the local mirror.
    }
    try {
      const raw = await storage.getItem(SWIPE_PREFS_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      if (current()) applySwipePrefs(resolveSwipePrefs(parsed));
    } catch {
      if (current()) applySwipePrefs(DEFAULT_SWIPE_PREFS);
    }
  };

  const loadLists = async (): Promise<void> => {
    const [labelResult, viewResult] = await Promise.allSettled([listLabels(), listViews()]);
    const problems: string[] = [];
    if (labelResult.status === 'fulfilled') setLabels(labelResult.value);
    else if (isApiError(labelResult.reason) && labelResult.reason.status === 404) setLabels([]);
    else problems.push('labels');
    if (viewResult.status === 'fulfilled') setViews(viewResult.value);
    else if (isApiError(viewResult.reason) && viewResult.reason.status === 404) setViews([]);
    else problems.push('views');
    setListsError(problems.length > 0 ? `Could not load ${problems.join(' and ')}.` : null);
  };

  const loadInboxUnread = async (accountId = activeAccountId): Promise<void> => {
    const seq = ++unreadSeq.current;
    countedAccount.current = accountId;
    try {
      const rows = await apiClient.getThreads({
        accountId: accountId ?? undefined,
        folder: 'INBOX', unreadOnly: true, limit: UNREAD_COUNT_CAP,
      });
      if (seq === unreadSeq.current) setInboxUnread(rows.length);
    } catch {
      // Keep the last known count when the request fails.
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 260);
    return () => clearTimeout(timer);
  }, [query]);

  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'ios') return undefined;
    const showSub = rn.Keyboard.addListener('keyboardWillChangeFrame', (event: any) => {
      const frame = event.endCoordinates;
      const screen = rn.Dimensions.get('screen');
      const height = Math.min(frame.height, Math.max(0, screen.height - frame.screenY));
      const offset = Math.max(0, height - tabBarHeight);
      setKeyboardLift(offset);
      rn.Animated.timing(lift, {
        toValue: -offset,
        duration: event?.duration ?? 250,
        useNativeDriver: true,
      }).start();
    });
    const hideSub = rn.Keyboard.addListener('keyboardWillHide', (event: any) => {
      setKeyboardLift(0);
      rn.Animated.timing(lift, {
        toValue: 0,
        duration: event?.duration ?? 250,
        useNativeDriver: true,
      }).start();
    });
    return () => {
      showSub.remove();
      hideSub.remove();
      setKeyboardLift(0);
      lift.setValue(0);
    };
  }, [lift, tabBarHeight]));

  // Android hardware Back leaves selection mode instead of leaving the tab. Subscribed only while the
  // Inbox is focused and selecting, so other tabs keep their own Back behavior.
  useFocusEffect(useCallback(() => {
    if (!isSelectionMode) return undefined;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      const action = inboxSelectionBackAction(selectedIds.size, batchActing);
      if (action === 'default') return false;
      if (action === 'clear-selection') setSelectedIds(new Set());
      return true;
    });
    return () => sub.remove();
  }, [isSelectionMode, selectedIds, batchActing]));

  // --------------------------------------------------------------------------
  // Loading rows
  // --------------------------------------------------------------------------

  const resetScope = () => {
    requestSeq.current += 1;
    loadedScope.current = '';
    setThreads([]);
    setDrafts([]);
    setHasMore(false);
    setError(null);
    setOfflineMode(false);
    setSelectedIds(new Set());
    setLastLoadedAt(null);
    setLabelOpen(false);
    setMoveOpen(false);
    dismissUndoBar();
    setLoading(true);
    rawCountRef.current = 0;
  };

  const activeView = activeViewId ? views.find((view) => view.id === activeViewId) ?? null : null;
  const activeLabel = activeLabelId ? labels.find((label) => label.id === activeLabelId) ?? null : null;
  const scopedByList = activeView !== null || activeLabelId !== null;

  const threadQuery = (offset: number, accountId: string | null, limit: number): ThreadListQuery => {
    const base: ThreadListQuery = {
      accountId: accountId ?? undefined,
      folder: viewFilter === 'STARRED' ? undefined : folder,
      category: filtersApply && category !== 'ALL' ? category : undefined,
      focus: filtersApply && focus !== 'ALL' ? focus : undefined,
      q: debouncedQuery || undefined,
      unread: viewFilter === 'UNREAD' ? true : undefined,
      ...(debouncedQuery
        ? {
            mentions: searchFilters.mentions || undefined,
            pinned: searchFilters.pinned || undefined,
            hasAttachment: searchFilters.hasAttachment || undefined,
          }
        : {}),
      limit,
      offset,
    };
    if (activeView) {
      const filters = activeView.filters ?? {};
      return {
        ...base,
        folder: filters.folder,
        category: undefined,
        focus: undefined,
        label: filters.label,
        from: filters.from,
        unread: filters.unread || undefined,
        hasAttachment: filters.hasAttachment || undefined,
        q: [filters.q, debouncedQuery].filter((part) => part && part.trim()).join(' ') || undefined,
      };
    }
    if (activeLabelId) {
      return { ...base, folder: undefined, category: undefined, focus: undefined, label: activeLabelId };
    }
    return base;
  };

  const fetchThreads = (offset: number, accountId = activeAccountId, limit = PAGE_SIZE): Promise<Thread[]> =>
    viewFilter === 'STARRED' && !scopedByList
      ? debouncedQuery && activeMailFilterCount(searchFilters) > 0
        ? // getThreads cannot send the search filters; listThreads sends flaggedOnly plus them.
          listThreads({ ...threadQuery(offset, accountId, limit), folder: undefined, flaggedOnly: true })
        : apiClient.getThreads({
            accountId: accountId ?? undefined, q: debouncedQuery || undefined, flaggedOnly: true, limit, offset,
          })
      : listThreads(threadQuery(offset, accountId, limit));

  const visibleInStarred = (rows: Thread[]): Thread[] =>
    viewFilter === 'STARRED'
      ? rows.filter((thread) => thread.folder !== 'TRASH' && thread.folder !== 'SPAM')
      : rows;

  /** Replaces the list. `silent` keeps current rows visible and on failure. */
  const loadRows = async (silent = false, accountId = activeAccountId): Promise<boolean> => {
    loadedScope.current = scopeFor(accountId);
    requestSeq.current += 1;
    const seq = requestSeq.current;
    if (!silent) setLoading(true);
    try {
      if (isDrafts) {
        const all = await apiClient.getDrafts();
        if (requestSeq.current !== seq) return false;
        const mine = all
          .filter((draft) => !accountId || draft.accountId === accountId)
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
        setDrafts(mine);
        setThreads([]);
        setHasMore(false);
        rawCountRef.current = 0;
      } else {
        const limit = silent ? Math.max(PAGE_SIZE, Math.min(500, rawCountRef.current)) : PAGE_SIZE;
        const rows = await fetchThreads(0, accountId, limit);
        if (requestSeq.current !== seq) return false;
        rawCountRef.current = rows.length;
        setThreads(visibleInStarred(rows));
        setDrafts([]);
        setHasMore(rows.length >= limit);
        if (viewFilter === 'ALL' && category === 'ALL' && focus === 'ALL' && !scopedByList && !debouncedQuery) {
          void saveCachedThreads(accountId, folder, rows);
        }
      }
      setOfflineMode(false);
      setError(null);
      setLastLoadedAt(Date.now());
      return true;
    } catch (cause) {
      if (requestSeq.current !== seq) return false;
      if (!silent && !isDrafts && !scopedByList && !debouncedQuery && viewFilter === 'ALL' &&
          category === 'ALL' && focus === 'ALL' && isOfflineError(cause)) {
        const cached = await loadCachedThreads(accountId, folder).catch(() => []);
        if (requestSeq.current !== seq) return false;
        if (cached.length > 0) {
          rawCountRef.current = cached.length;
          setThreads(visibleInStarred(cached));
          setDrafts([]);
          setHasMore(false);
          setError(errorMessage(cause));
          setOfflineMode(true);
          return false;
        }
      }
      if (!silent) {
        setThreads([]);
        setDrafts([]);
        setHasMore(false);
      }
      setOfflineMode(isOfflineError(cause) && silent && threadsRef.current.length > 0);
      setError(errorMessage(cause));
      return false;
    } finally {
      if (requestSeq.current === seq) setLoading(false);
    }
  };

  const loadMore = async (): Promise<void> => {
    if (busy.held || isDrafts || loading || loadingMore || refreshing || refreshGate.pending || fetchingMore.current || !hasMore) return;
    fetchingMore.current = true;
    const seq = requestSeq.current;
    setLoadingMore(true);
    try {
      const rows = await fetchThreads(rawCountRef.current);
      if (requestSeq.current !== seq) return;
      rawCountRef.current += rows.length;
      const incoming = visibleInStarred(rows);
      setThreads((current) => {
        const known = new Set(current.map((thread) => thread.threadId));
        return current.concat(incoming.filter((thread) => !known.has(thread.threadId)));
      });
      setHasMore(rows.length >= PAGE_SIZE);
    } catch (cause) {
      if (requestSeq.current === seq) setError(errorMessage(cause));
    } finally {
      fetchingMore.current = false;
      setLoadingMore(false);
    }
  };

  // Changes made within the tab use the normal scope loader. A focus pass already
  // loads its chosen account and must not trigger another request when state commits.
  useEffect(() => {
    if (!accountsReady || loadedScope.current === scope) return;
    void loadRows();
    if (countedAccount.current !== activeAccountId) void loadInboxUnread();
  }, [accountsReady, scope]);

  const flushQueuedOutbox = async (): Promise<void> => {
    if (outboxFlushing.current) return;
    outboxFlushing.current = true;
    try {
      const result = await flushOutbox(async (item: OutboxItem) => {
        await sendMail(item.payload);
      });
      const count = await countOutbox().catch(() => result.remaining);
      setOutboxCount(count);
      if (result.sent > 0) {
        const message =
          count > 0
            ? `Outbox: sent ${result.sent}, ${count} still waiting`
            : `Outbox: sent ${result.sent} ${result.sent === 1 ? 'message' : 'messages'}`;
        setOutboxNotice(message);
        if (outboxNoticeTimer.current) clearTimeout(outboxNoticeTimer.current);
        outboxNoticeTimer.current = setTimeout(() => {
          outboxNoticeTimer.current = null;
          setOutboxNotice(null);
        }, 4000);
      } else if (result.failed > 0 || count > 0) {
        const waiting = count > 0 ? count : result.remaining;
        setOutboxNotice(`${waiting} ${waiting === 1 ? 'message' : 'messages'} waiting — will retry when back online`);
      } else {
        setOutboxNotice(null);
      }
    } catch {
      // Best-effort; the next refresh/focus/foreground retries.
    } finally {
      outboxFlushing.current = false;
    }
  };

  const reconcile = async (reason: RefreshReason, current: () => boolean): Promise<boolean> => {
    const before = scope;
    const background = Promise.all([loadSwipePrefs(current), loadLists(), flushQueuedOutbox()]);
    const [saved, response] = await Promise.all([
      storage.getActiveAccountId().catch(() => null),
      apiClient.getAccounts().catch(() => null),
    ]);
    const available = response ?? (accountsReady ? accounts : await storage.getAccounts().catch(() => []));
    if (!mounted.current || !current() || (accountsReady && scopeRef.current !== before)) return false;
    const savedAccount = available.find((row) => row.accountId === saved);
    const previous = available.find((row) => row.accountId === activeAccountId);
    const id = saved === 'all' ? null : savedAccount?.accountId ?? previous?.accountId
      ?? available.find((row) => row.status !== 'PAUSED')?.accountId ?? null;
    const selected = available.find((row) => row.accountId === id);
    let problem = response ? null : 'Could not refresh accounts.';
    let updated = available;
    if (response && reason !== 'focus' && id === activeAccountId && canSyncAccount(selected)) {
      try {
        const result = await apiClient.syncAccount(selected.accountId);
        updated = available.map((row) => row !== selected ? row : result.account ?? mapAccount({
          ...row, status: result.status ?? row.status,
          syncCursor: { ...row.syncCursor, lastSyncedAt: result.syncedAt ?? row.syncCursor?.lastSyncedAt, hasMore: result.hasMore },
        }));
      } catch (cause) {
        if (!current()) return false;
        if (needsReconnect(cause)) {
          updated = available.map((row) => row !== selected ? row : { ...row, needsReauth: true, status: 'NEEDS_REAUTH' });
          commitDismissals((current) => forgetStatus(current, `${selected.accountId}:NEEDS_REAUTH`));
        } else {
          problem = 'Mailbox sync failed. New mail may be missing.';
        }
      }
    }
    await background;
    if (!mounted.current || !current() || (accountsReady && scopeRef.current !== before)) return false;
    const changed = id !== activeAccountId;
    if (changed) {
      resetScope();
      setInboxUnread(0);
      setActiveAccountId(id);
    }
    setAccounts(updated);
    if (response) void storage.saveAccounts(updated);
    setAccountsReady(true);
    // A query typed during bootstrap belongs to the scope effect, not this closure.
    if (before !== scopeRef.current) return false;
    if (!changed && busy.held) return false;
    const [loaded] = await Promise.all([loadRows(accountsReady && !changed, id), loadInboxUnread(id)]);
    if (loaded && problem && loadedScope.current === scopeFor(id)) setError(problem);
    return loaded && !problem;
  };

  const refresh = (reason: RefreshReason = 'pull'): Promise<void> => {
    if (reason === 'pull') setRefreshing(true);
    if (reason === 'sync') setSyncing(true);
    // A pending outbox must reconcile even on a brief foreground transition.
    const trigger = reason === 'foreground' && outboxCount > 0 ? 'focus' : reason;
    return refreshGate.run(trigger, (current) => reconcile(reason, current)).catch(() => {
      setError('Could not refresh mail. Try again.');
      setLoading(false);
    }).finally(() => {
      setRefreshing(false);
      setSyncing(false);
    });
  };
  refreshRef.current = refresh;

  useFocusEffect(useCallback(() => {
    void refreshRef.current('focus');
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refreshRef.current('foreground');
    });
    return () => {
      subscription.remove();
      refreshGate.invalidate();
      requestSeq.current++;
      unreadSeq.current++;
    };
  }, [refreshGate]));

  // --------------------------------------------------------------------------
  // Thread mutations
  // --------------------------------------------------------------------------

  const belongsInView = (thread: Thread): boolean => {
    const hidden = thread.folder === 'TRASH' || thread.folder === 'SPAM';
    if (activeView) {
      const filters = activeView.filters ?? {};
      if (filters.folder) {
        if (thread.folder !== filters.folder) return false;
      } else if (hidden) {
        return false;
      }
      if (filters.unread && !thread.unread) return false;
      return true;
    }
    if (activeLabelId) return !hidden;
    if (viewFilter === 'STARRED') {
      return thread.flagged && !hidden;
    }
    if (thread.folder !== folder) return false;
    if (viewFilter === 'UNREAD') return thread.unread;
    return true;
  };

  const applyLocal = (ids: string[], patch: ThreadPatch) => {
    const idSet = new Set(ids);
    const removed = threadsRef.current.filter(
      (thread) => idSet.has(thread.threadId) && !belongsInView({ ...thread, ...patch }),
    ).length;
    rawCountRef.current = Math.max(0, rawCountRef.current - removed);
    setThreads((current) => {
      const next: Thread[] = [];
      for (const thread of current) {
        if (!idSet.has(thread.threadId)) {
          next.push(thread);
          continue;
        }
        const updated: Thread = { ...thread, ...patch };
        if (belongsInView(updated)) next.push(updated);
      }
      return next;
    });
    setSelectedIds((current) => {
      if (current.size === 0) return current;
      const next = new Set(current);
      for (const id of ids) next.delete(id);
      return next.size === current.size ? current : next;
    });
  };

  /**
   * Optimistic update. Folder changes go through POST /move; read and flag state through PATCH.
   * Returns the number of threads the server rejected.
   */
  const updateThreads = async (ids: string[], patch: ThreadPatch, rejected?: Set<string>): Promise<number> => {
    applyLocal(ids, patch);
    const target = patch.folder;
    const isMove = target === 'INBOX' || target === 'ARCHIVE' || target === 'TRASH' || target === 'SPAM';
    const flags: { unread?: boolean; flagged?: boolean; pinned?: boolean } = {};
    if (patch.unread !== undefined) flags.unread = patch.unread;
    if (patch.flagged !== undefined) flags.flagged = patch.flagged;
    if (patch.pinned !== undefined) flags.pinned = patch.pinned;
    const results = await mapBatch(ids, async (id): Promise<Thread | 'ok' | null> => {
      if (!mounted.current || signedOut.current) {
        rejected?.add(id);
        return null;
      }
      try {
        let latest: Thread | undefined;
        if (target !== undefined && !isMove) return await apiClient.updateThread(id, patch);
        if (isMove) latest = await moveThread(id, target as MoveFolder);
        if (Object.keys(flags).length > 0) latest = await patchThread(id, flags);
        return latest ?? 'ok';
      } catch {
        rejected?.add(id);
        return null;
      }
    });
    const confirmed = new Map(results.filter((row): row is Thread => row !== null && row !== 'ok')
      .map((row) => [row.threadId, row] as const));
    const failed = results.filter((row) => row === null).length;
    if (!mounted.current || signedOut.current || scopeRef.current !== scope) return failed;
    if (failed > 0) {
      await loadRows(true);
      if (!mounted.current || signedOut.current || scopeRef.current !== scope) return failed;
      setError(
        failed === 1 ? 'One conversation could not be updated.' : `${failed} conversations could not be updated.`,
      );
    } else if (confirmed.size > 0) {
      setThreads((current) =>
        current.map((thread) => {
          const match = confirmed.get(thread.threadId);
          return match ? mergeThread(thread, match) : thread;
        }),
      );
    }
    return failed;
  };

  const dismissUndoBar = () => {
    if (undoTimer.current) clearTimeout(undoTimer.current);
    undoTimer.current = null;
    setUndoBarNow(null);
  };

  const showUndoBar = (message: string, ids: string[], snapshot = threadsRef.current) => {
    const items = buildUndoItems(snapshot, ids);
    if (items.length === 0) return;
    if (undoTimer.current) clearTimeout(undoTimer.current);
    setUndoBarNow({ message, items });
    undoTimer.current = setTimeout(() => {
      undoTimer.current = null;
      setUndoBarNow(null);
    }, 5000);
  };

  /** Same bar without an Undo button, announced through its live region. */
  const showNotice = (message: string) => {
    if (undoBarRef.current?.items.length) return;
    if (undoTimer.current) clearTimeout(undoTimer.current);
    setUndoBarNow({ message, items: [] });
    undoTimer.current = setTimeout(() => {
      undoTimer.current = null;
      setUndoBarNow(null);
    }, 3500);
  };

  const undoLastAction = async (): Promise<void> => {
    const bar = undoBarRef.current;
    if (!bar || bar.items.length === 0 || !busy.acquire()) return;
    dismissUndoBar();
    // A list read started before the restore must not paint the pre-Undo folders over it.
    requestSeq.current++;
    setLoading(false);
    setBatchActing(true);
    try {
      await restoreFolders(bar);
    } finally {
      busy.release();
      if (mounted.current) setBatchActing(false);
    }
  };

  const restoreFolders = async (bar: NonNullable<typeof undoBar>): Promise<void> => {
    const outcomes = await mapBatch(bar.items, async (entry) => {
      if (!mounted.current || signedOut.current) return false;
      try {
        const previous = entry.previousFolder;
        if (previous === 'SNOOZED') {
          if (entry.snoozedUntil && Date.parse(entry.snoozedUntil) > Date.now()) {
            await apiClient.snoozeThread(entry.threadId, entry.snoozedUntil);
          } else await moveThread(entry.threadId, 'INBOX');
        } else if (isMoveTarget(previous)) await moveThread(entry.threadId, previous);
        else await apiClient.updateThread(entry.threadId, { folder: previous });
        return true;
      } catch {
        return false;
      }
    });
    if (!mounted.current || signedOut.current || scopeRef.current !== scope) return;
    await Promise.all([loadRows(true), loadInboxUnread()]);
    if (mounted.current && scopeRef.current === scope && outcomes.some((ok) => !ok)) {
      setError('Could not undo that action for every conversation.');
    }
  };

  /**
   * Swipe archive/trash. Same lock as batch and Undo, so a swipe can never race an old Undo on the
   * same thread. The Undo bar opens after the server confirms the move (Gmail "1 archived · Undo").
   */
  const moveOne = async (thread: Thread, target: MoveTarget): Promise<void> => {
    if (!busy.acquire()) return;
    const ids = [thread.threadId];
    const snapshot = threadsRef.current;
    if (undoConflicts(undoBarRef.current, ids)) dismissUndoBar();
    requestSeq.current++;
    setLoading(false);
    setBatchActing(true);
    try {
      const failed = await updateThreads(ids, { folder: target });
      if (!mounted.current || signedOut.current || scopeRef.current !== scope) return;
      if (!failed) showUndoBar(moveNotice(1, target), ids, snapshot);
      haptic(failed ? 'warning' : 'success');
      void loadInboxUnread();
    } finally {
      busy.release();
      if (mounted.current) setBatchActing(false);
    }
  };

  const handleAction = (action: ThreadAction, thread: Thread): void => {
    if (busy.held || isSelectionMode) return;
    const ids = [thread.threadId];
    switch (action) {
      case 'snooze':
        setSnoozeTargets([thread]);
        return;
      case 'toggleRead':
        void updateThreads(ids, { unread: !thread.unread }).then(() => loadInboxUnread());
        return;
      case 'toggleFlag':
        void updateThreads(ids, { flagged: !thread.flagged });
        return;
      case 'togglePin':
        void updateThreads(ids, { pinned: !thread.pinned });
        return;
      case 'archive':
        if (thread.folder !== 'ARCHIVE') void moveOne(thread, 'ARCHIVE');
        return;
      case 'trash':
        if (thread.folder !== 'TRASH') void moveOne(thread, 'TRASH');
        return;
      default:
        return;
    }
  };

  const selectedThreads = useMemo(() => selectedIds.size
    ? threads.filter((thread) => selectedIds.has(thread.threadId)) : [], [threads, selectedIds]);
  const allSelectedRead = selectedThreads.length > 0 && selectedThreads.every((thread) => !thread.unread);
  const starAll = shouldStarAll(selectedThreads);
  const destinations = useMemo(() => moveTargets(selectedThreads.map((thread) => thread.folder)), [selectedThreads]);
  const labelSets = useMemo(() => selectedThreads.map(labelsOf), [selectedThreads]);

  const runBatch = async (patch: ThreadPatch, announce?: string): Promise<void> => {
    if (busy.held || !selectedThreads.length) return;
    const target = isMoveTarget(patch.folder) ? patch.folder : null;
    const ids = selectedThreads.filter((thread) => thread.folder !== target).map((thread) => thread.threadId);
    if (!ids.length) return;
    if (!busy.acquire()) return;
    // The old Undo would move these threads back over the new write.
    if (undoConflicts(undoBarRef.current, ids)) dismissUndoBar();
    setBatchActing(true);
    setSelectedIds(new Set());
    try {
      const rejected = new Set<string>();
      // A pre-mutation page/refresh must not replace the optimistic result when it finishes.
      requestSeq.current++;
      setLoading(false);
      const failed = await updateThreads(ids, patch, rejected);
      if (!mounted.current || signedOut.current || scopeRef.current !== scope) return;
      // Start the Undo window after server confirmation so a slow batch cannot race its reversal.
      const moved = ids.filter((id) => !rejected.has(id));
      if (target && moved.length) showUndoBar(moveNotice(moved.length, target), moved, selectedThreads);
      else if (!failed && announce) showNotice(announce);
      haptic(failed ? 'warning' : 'success');
      if (target || patch.unread !== undefined) void loadInboxUnread();
    } finally {
      busy.release();
      if (mounted.current) setBatchActing(false);
    }
  };

  const runMove = (target: MoveTarget): void => {
    setMoveOpen(false);
    void runBatch({ folder: target });
  };

  /** Commit only confirmed changes. Never replace unrelated labels or double-add a rule's name alias. */
  const toggleBatchLabel = async (label: MailLabel): Promise<void> => {
    if (busy.held || !selectedThreads.length) return;
    requestSeq.current++;
    setLoading(false);
    const state = labelState(labelSets, label);
    const change = labelChange(state, label);
    const targets = selectedThreads.filter((thread) => state === 'all' || !hasLabel(labelsOf(thread), label));
    if (!busy.acquire()) return;
    setBatchActing(true);
    setLabelBusy(label.id);
    try {
      const confirmed = new Map<string, string[]>();
      const failed = new Set<string>();
      await mapBatch(targets, async (thread) => {
        if (!mounted.current || signedOut.current) return;
        try {
          const updated = await setThreadLabels(thread.threadId, change);
          confirmed.set(thread.threadId, updated.labels ?? applyLabelChange(labelsOf(thread), change));
        } catch {
          failed.add(thread.threadId);
        }
      });
      if (!mounted.current || signedOut.current || scopeRef.current !== scope) return;
      const filter = activeLabelId ?? activeView?.filters?.label;
      const removeRows = !!filter && labelChangeRemoves(change, filter);
      if (removeRows) {
        const removed = threadsRef.current.filter((thread) => confirmed.has(thread.threadId)).length;
        rawCountRef.current = Math.max(0, rawCountRef.current - removed);
      }
      setThreads((current) => current.flatMap((thread) => {
        const applied = confirmed.get(thread.threadId);
        if (!applied) return [thread];
        return removeRows ? [] : [{ ...thread, labels: applied }];
      }));
      setLabelOpen(false);
      setSelectedIds(failed);
      if (failed.size) {
        setError(`${failed.size} of ${targets.length} label updates failed. Failed conversations remain selected.`);
        haptic('warning');
      } else {
        haptic('success');
        showNotice(labelNotice(state, label.name, confirmed.size));
      }
    } finally {
      busy.release();
      if (mounted.current) {
        setLabelBusy(null);
        setBatchActing(false);
      }
    }
  };

  const confirmSnooze = async (preset: SnoozePreset): Promise<void> => {
    if (snoozeTargets.length === 0 || snoozing) return;
    setSnoozing(true);
    const ids = snoozeTargets.map((thread) => thread.threadId);
    try {
      const outcomes = await Promise.all(
        ids.map(async (id): Promise<boolean> => {
          try {
            await apiClient.snoozeThread(id, preset.iso);
            return true;
          } catch {
            return false;
          }
        }),
      );
      const okIds = ids.filter((_id, index) => outcomes[index] === true);
      if (okIds.length > 0) applyLocal(okIds, { folder: 'SNOOZED', snoozedUntil: preset.iso });
      if (okIds.length < ids.length) {
        setError('Some conversations could not be snoozed.');
        void loadRows(true);
      }
      setSnoozeTargets([]);
      void loadInboxUnread();
    } finally {
      setSnoozing(false);
    }
  };

  // --------------------------------------------------------------------------
  // Drafts
  // --------------------------------------------------------------------------

  const openDraft = (draft: Draft) => {
    navigation.navigate('Compose', { draftId: draft.draftId, accountId: draft.accountId });
  };

  const deleteDraftNow = async (draft: Draft): Promise<void> => {
    setDrafts((current) => current.filter((row) => row.draftId !== draft.draftId));
    try {
      await apiClient.deleteDraft(draft.draftId);
    } catch (cause) {
      setDrafts((current) =>
        current
          .concat([draft])
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
      );
      setError(errorMessage(cause));
    }
  };

  const confirmDeleteDraft = (draft: Draft) => {
    Alert.alert('Delete draft?', 'This draft will be permanently removed.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => void deleteDraftNow(draft) },
    ]);
  };

  // --------------------------------------------------------------------------
  // Navigation between views
  // --------------------------------------------------------------------------

  const activeChip: ViewChip | null = scopedByList
    ? null
    : folder === 'INBOX'
      ? viewFilter === 'UNREAD'
        ? 'UNREAD'
        : viewFilter === 'STARRED'
          ? 'STARRED'
          : 'INBOX'
      : folder === 'DRAFTS'
        ? 'DRAFTS'
        : folder === 'SENT'
          ? 'SENT'
          : null;

  const clearListScope = () => {
    setActiveLabelId(null);
    setActiveViewId(null);
  };

  const selectChip = (chip: ViewChip) => {
    if (chip === activeChip) return;
    resetScope();
    clearListScope();
    if (chip === 'DRAFTS') {
      setFolder('DRAFTS');
      setViewFilter('ALL');
    } else if (chip === 'SENT') {
      setFolder('SENT');
      setViewFilter('ALL');
    } else {
      setFolder('INBOX');
      setViewFilter(chip === 'UNREAD' ? 'UNREAD' : chip === 'STARRED' ? 'STARRED' : 'ALL');
    }
  };

  const selectShowFilter = (next: ViewFilter) => {
    if (next === viewFilter && folder === 'INBOX' && !scopedByList) return;
    resetScope();
    clearListScope();
    setFolder('INBOX');
    setViewFilter(next);
  };

  const selectFolder = (next: Folder) => {
    setDrawerOpen(false);
    if (next === folder && viewFilter === 'ALL' && !scopedByList) return;
    resetScope();
    clearListScope();
    setFolder(next);
    setViewFilter('ALL');
  };

  const selectLabel = (label: MailLabel) => {
    setDrawerOpen(false);
    if (activeLabelId === label.id && !activeViewId) return;
    resetScope();
    setActiveViewId(null);
    setActiveLabelId(label.id);
    setFolder('INBOX');
    setViewFilter('ALL');
  };

  const selectView = (view: MailView | null) => {
    setDrawerOpen(false);
    if (view === null) {
      if (!activeViewId) return;
      resetScope();
      clearListScope();
      return;
    }
    if (activeViewId === view.id) return;
    resetScope();
    setActiveLabelId(null);
    setActiveViewId(view.id);
    setFolder('INBOX');
    setViewFilter('ALL');
  };

  const selectAccount = (account: Account) => {
    setDrawerOpen(false);
    if (account.status === 'PAUSED' || account.needsReauth) {
      navigation.navigate('Settings');
      return;
    }
    if (account.accountId === activeAccountId) return;
    resetScope();
    setInboxUnread(0);
    setActiveAccountId(account.accountId);
    void storage.setActiveAccountId(account.accountId);
  };

  const canResetFilters = activeFilterCount > 0 || viewFilter !== 'ALL' ||
    (!!debouncedQuery && !isDrafts && activeMailFilterCount(searchFilters) > 0);
  const resetFilters = () => {
    // Keep the query, account and folder. Only show filters (Unread/Starred) return to Inbox.
    if (viewFilter !== 'ALL') selectShowFilter('ALL');
    if (filtersApply) {
      setCategory('ALL');
      setFocus('ALL');
    }
    setSearchFilters(NO_MAIL_FILTERS);
  };

  const openThread = (thread: Thread) => {
    navigation.navigate('ThreadDetail', { threadId: thread.threadId, subject: thread.subject });
  };

  const toggleSelect = (threadId: string) => {
    if (busy.held) return;
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(threadId)) next.delete(threadId);
      else next.add(threadId);
      return next;
    });
  };

  const handleThreadPress = (thread: Thread) => {
    if (busy.held) return;
    if (isSelectionMode) toggleSelect(thread.threadId);
    else openThread(thread);
  };

  const handleThreadLongPress = (thread: Thread) => {
    if (isDrafts) return;
    if (!isSelectionMode) haptic('select');
    toggleSelect(thread.threadId);
  };

  const handleSelectAll = () => {
    if (selectedIds.size === threads.length) setSelectedIds(new Set());
    else setSelectedIds(new Set(threads.map((thread) => thread.threadId)));
  };

  // --------------------------------------------------------------------------
  // Derived rows
  // --------------------------------------------------------------------------

  const rows: ListRow[] = useMemo(() => {
    if (isDrafts) {
      const needle = debouncedQuery.toLowerCase();
      const visible = needle
        ? drafts.filter(
            (draft) =>
              draft.subject.toLowerCase().includes(needle) ||
              draft.body.toLowerCase().includes(needle) ||
              draft.to.join(' ').toLowerCase().includes(needle),
          )
        : drafts;
      return visible.map((draft): ListRow => ({ kind: 'draft', key: `d:${draft.draftId}`, draft }));
    }
    return withDateHeaders(threads, (thread) => thread.threadId).map(
      (row): ListRow =>
        row.kind === 'header'
          ? { kind: 'header', key: row.key, label: row.label }
          : { kind: 'thread', key: `t:${row.item.threadId}`, thread: row.item },
    );
  }, [isDrafts, drafts, threads, debouncedQuery]);

  const [emptying, setEmptying] = useState(false);
  const emptyableFolder: 'TRASH' | 'SPAM' | null =
    (folder === 'TRASH' || folder === 'SPAM') && !activeView && !activeLabel && !debouncedQuery ? folder : null;

  const confirmEmptyFolder = () => {
    if (!emptyableFolder || emptying) return;
    const target = emptyableFolder;
    const name = target === 'TRASH' ? 'Trash' : 'Spam';
    Alert.alert(`Empty ${name}?`, `Every conversation in ${name} is deleted permanently. This cannot be undone.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete all',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setEmptying(true);
            try {
              await emptyFolder(target);
              setThreads([]);
              await Promise.all([loadRows(true), loadInboxUnread()]);
            } catch (cause) {
              setError(errorMessage(cause));
            } finally {
              setEmptying(false);
            }
          })();
        },
      },
    ]);
  };

  const viewTitle = inboxTitle({
    viewName: activeView?.name,
    labelName: activeLabel?.name,
    viewFilter,
    folder,
  });
  const TitleIcon = activeView
    ? Filter
    : activeLabel
      ? Tag
      : viewFilter === 'UNREAD'
        ? Mail
        : viewFilter === 'STARRED'
          ? Star
          : FOLDER_ICONS[folder];

  // --------------------------------------------------------------------------
  // Render helpers
  // --------------------------------------------------------------------------

  const renderHeader = () => {
    if (isSelectionMode) {
      const canArchive = destinations.includes('ARCHIVE');
      const canTrash = destinations.includes('TRASH');
      return (
        <View style={[styles.selectionBar, {
          paddingTop: insets.top + spacing.sm,
          paddingLeft: insets.left + spacing.base,
          paddingRight: insets.right + spacing.base,
        }]}>
          <View style={styles.selectionTopRow}>
            <TouchableOpacity
              onPress={() => setSelectedIds(new Set())}
              disabled={batchActing}
              style={styles.selectionCancel}
              accessibilityRole="button"
              accessibilityLabel="Cancel selection"
            >
              <X size={22} color={colors.text} />
            </TouchableOpacity>
            <Text
              style={styles.selectionCount}
              accessibilityLiveRegion="polite"
              accessibilityLabel={selectionAnnouncement(selectedIds.size, threads.length)}
            >
              {selectedIds.size} selected
            </Text>
            <View style={styles.flexFill} />
            <TouchableOpacity
              onPress={handleSelectAll}
              disabled={batchActing}
              style={styles.selectAllButton}
              accessibilityRole="button"
              accessibilityLabel={selectedIds.size === threads.length ? 'Deselect all' : 'Select all'}
            >
              <Text style={styles.selectAllText}>
                {selectedIds.size === threads.length ? 'Deselect all' : 'Select all'}
              </Text>
            </TouchableOpacity>
          </View>
          <ScrollView
            horizontal
            style={styles.chipScroll}
            showsHorizontalScrollIndicator
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.selectionActions}
          >
            {canArchive ? (
              <TouchableOpacity
                style={styles.batchButton}
                onPress={() => void runBatch({ folder: 'ARCHIVE' })}
                disabled={batchActing}
                accessibilityRole="button"
                accessibilityState={{ disabled: batchActing }}
                accessibilityLabel={batchLabel('Archive', selectedIds.size)}
              >
                <Archive size={16} color={colors.success} />
                <Text style={[styles.batchText, { color: colors.success }]}>Archive</Text>
              </TouchableOpacity>
            ) : null}
            {canTrash ? (
              <TouchableOpacity
                style={styles.batchButton}
                onPress={() => void runBatch({ folder: 'TRASH' })}
                disabled={batchActing}
                accessibilityRole="button"
                accessibilityState={{ disabled: batchActing }}
                accessibilityLabel={batchLabel('Move to Trash', selectedIds.size)}
              >
                <Trash2 size={16} color={colors.danger} />
                <Text style={[styles.batchText, { color: colors.danger }]}>Trash</Text>
              </TouchableOpacity>
            ) : null}
            <TouchableOpacity
              style={styles.batchButton}
              onPress={() => void runBatch({ unread: allSelectedRead })}
              disabled={batchActing}
              accessibilityRole="button"
              accessibilityState={{ disabled: batchActing }}
              accessibilityLabel={batchLabel(allSelectedRead ? 'Mark unread' : 'Mark read', selectedIds.size)}
            >
              {allSelectedRead ? (
                <Mail size={16} color={colors.accent} />
              ) : (
                <CheckCheck size={16} color={colors.accent} />
              )}
              <Text style={[styles.batchText, { color: colors.accent }]}>
                {allSelectedRead ? 'Unread' : 'Read'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.batchButton}
              onPress={() => void runBatch({ flagged: starAll }, starNotice(starAll, selectedIds.size))}
              disabled={batchActing}
              accessibilityRole="button"
              accessibilityState={{ disabled: batchActing }}
              accessibilityLabel={batchLabel(starAll ? 'Star' : 'Remove star from', selectedIds.size)}
            >
              <Star size={16} color={colors.flag} fill={starAll ? 'transparent' : colors.flag} />
              <Text style={[styles.batchText, { color: colors.flag }]}>{starAll ? 'Star' : 'Unstar'}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.batchButton}
              onPress={() => setLabelOpen(true)}
              disabled={batchActing}
              accessibilityRole="button"
              accessibilityState={{ disabled: batchActing }}
              accessibilityLabel={batchLabel('Label', selectedIds.size)}
            >
              <Tag size={16} color={colors.accent} />
              <Text style={[styles.batchText, { color: colors.accent }]}>Label</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.batchButton}
              onPress={() => setMoveOpen(true)}
              disabled={batchActing || !destinations.length}
              accessibilityRole="button"
              accessibilityState={{ disabled: batchActing }}
              accessibilityLabel={batchLabel('Move', selectedIds.size)}
            >
              <FolderInputIcon size={16} color={colors.accent} />
              <Text style={[styles.batchText, { color: colors.accent }]}>Move</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.batchButton}
              onPress={() => setSnoozeTargets(selectedThreads)}
              disabled={batchActing || selectedThreads.length === 0}
              accessibilityRole="button"
              accessibilityState={{ disabled: batchActing }}
              accessibilityLabel={batchLabel('Snooze', selectedIds.size)}
            >
              <Clock size={16} color={colors.secondaryAccent} />
              <Text style={[styles.batchText, { color: colors.secondaryAccent }]}>Snooze</Text>
            </TouchableOpacity>
            {batchActing ? <ActivityIndicator size="small" color={colors.accent} /> : null}
          </ScrollView>
        </View>
      );
    }

    const showFocusToggle = filtersApply && viewFilter === 'ALL';
    const compactSearch = searchFocused && viewportHeight - keyboardLift - tabBarHeight < 460;
    const filterButton = (
      <TouchableOpacity
        style={[styles.headerFilter, activeFilterCount > 0 && styles.headerFilterActive]}
        onPress={() => setFilterOpen(true)}
        activeOpacity={CHIP_PRESS_OPACITY}
        disabled={isDrafts}
        accessibilityRole="button"
        accessibilityLabel={activeFilterCount > 0 ? `Filter, ${activeFilterCount} active` : 'Filter'}
      >
        <ListFilterIcon size={16} color={activeFilterCount > 0 ? selectedChip.color : colors.headerText} />
        {!compactSearch ? (
          <Text style={[styles.headerFilterText, activeFilterCount > 0 && styles.viewChipTextActive]}>
            {activeFilterCount > 0 ? `Filter (${activeFilterCount})` : 'Filter'}
          </Text>
        ) : null}
      </TouchableOpacity>
    );
    return (
      <View style={[styles.header, { paddingTop: insets.top + spacing.sm }]}>
        <View style={styles.headerTopRow}>
          <TouchableOpacity
            onPress={() => setDrawerOpen(true)}
            accessibilityRole="button"
            accessibilityLabel="Open folders and accounts"
            style={[
              styles.accountAvatar,
              { backgroundColor: avatarColor(activeAccount?.email ?? 'quantmail') },
            ]}
          >
            <Text style={styles.accountInitials}>
              {initialsFor(activeAccount?.displayName || activeAccount?.email || 'QM').slice(0, 2)}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.titleBlock}
            onPress={() => setDrawerOpen(true)}
            accessibilityRole="button"
            accessibilityLabel={`${viewTitle}. Open folders and accounts`}
          >
            <View style={styles.titleRow}>
              <TitleIcon size={18} color={colors.headerText} />
              <Text style={styles.title} numberOfLines={1}>
                {viewTitle}
              </Text>
              {folder === 'INBOX' && inboxUnread > 0 ? (
                <View style={styles.unreadPill}>
                  <Text style={styles.unreadPillText}>{formatUnread(inboxUnread)}</Text>
                </View>
              ) : null}
              <ChevronDown size={16} color={colors.headerTextSecondary} />
            </View>
            {headerCaptionLines(
              rn.Dimensions.get('window').width,
              activeAccount?.email ?? 'QuantMail',
              offlineMode ? 'Offline' : updatedCaption(lastLoadedAt, Math.max(clock, lastLoadedAt ?? 0)),
            ).map((line, index) => (
              <Text key={index} style={styles.accountCaption} numberOfLines={1}>
                {line}
              </Text>
            ))}
          </TouchableOpacity>

          <View style={styles.flexFill} />

          {compactSearch && !isDrafts ? filterButton : <TouchableOpacity
            style={styles.headerButton}
            onPress={() => void refresh('sync')}
            disabled={syncing || refreshing}
            accessibilityRole="button"
            accessibilityLabel="Sync mailbox"
            accessibilityHint={updatedCaption(lastLoadedAt, Math.max(clock, lastLoadedAt ?? 0)) ?? undefined}
          >
            {syncing ? (
              <ActivityIndicator size="small" color={colors.headerText} />
            ) : (
              <RefreshCw size={18} color={colors.headerText} />
            )}
          </TouchableOpacity>}
        </View>

        {!compactSearch && !isDrafts ? <View style={styles.headerBottomRow}>
          {showFocusToggle ? (
            <View style={styles.focusToggle} accessibilityRole="tablist">
              {FOCUS_OPTIONS.map((option) => {
                const active = focus === option.id;
                return (
                  <TouchableOpacity
                    key={option.id}
                    onPress={() => setFocus(option.id)}
                    activeOpacity={CHIP_PRESS_OPACITY}
                    style={[styles.focusTab, active && styles.focusTabActive]}
                    hitSlop={{ top: 8, bottom: 8, left: 0, right: 0 }}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={option.label}
                  >
                    <Text style={[styles.focusTabText, active && styles.focusTabTextActive]}>
                      {option.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          ) : null}
          <View style={styles.flexFill} />
          {filterButton}
        </View> : null}
      </View>
    );
  };

  const renderChips = () => (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.chipScroll}
      contentContainerStyle={styles.chipRow}
      keyboardShouldPersistTaps="handled"
    >
      {VIEW_CHIPS.map((chip) => {
        const active = activeChip === chip.id;
        return (
          <TouchableOpacity
            key={chip.id}
            onPress={() => selectChip(chip.id)}
            activeOpacity={CHIP_PRESS_OPACITY}
            style={[styles.viewChip, active && styles.viewChipActive]}
            hitSlop={{ top: 6, bottom: 6, left: 0, right: 0 }}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={chip.label}
          >
            {active ? <Check size={15} color={selectedChip.color} /> : <chip.Icon size={15} color={colors.headerText} />}
            <Text style={[styles.viewChipText, active && styles.viewChipTextActive]}>{chip.label}</Text>
          </TouchableOpacity>
        );
      })}
      {activeLabel ? (
        <TouchableOpacity
          key={`label:${activeLabel.id}`}
          onPress={() => selectChip('INBOX')}
          activeOpacity={CHIP_PRESS_OPACITY}
          style={[styles.viewChip, styles.viewChipActive]}
          accessibilityRole="button"
          accessibilityState={{ selected: true }}
          accessibilityLabel={`Label ${activeLabel.name}, tap to clear`}
        >
          <Check size={15} color={selectedChip.color} />
          <Text style={[styles.viewChipText, styles.viewChipTextActive]}>{activeLabel.name}</Text>
          <X size={14} color={selectedChip.color} />
        </TouchableOpacity>
      ) : null}
      {views.map((view) => {
        const active = activeViewId === view.id;
        return (
          <TouchableOpacity
            key={`view:${view.id}`}
            onPress={() => selectView(active ? null : view)}
            activeOpacity={CHIP_PRESS_OPACITY}
            style={[styles.viewChip, active && styles.viewChipActive]}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={`View ${view.name}`}
          >
            {active ? (
              <Check size={15} color={selectedChip.color} />
            ) : view.icon ? (
              <Text style={styles.viewChipEmoji}>{view.icon}</Text>
            ) : (
              <Filter size={15} color={colors.headerText} />
            )}
            <Text style={[styles.viewChipText, active && styles.viewChipTextActive]}>{view.name}</Text>
          </TouchableOpacity>
        );
      })}
    </ScrollView>
  );

  const statusKey = activeAccount ? `${activeAccount.accountId}:${activeAccount.needsReauth ? 'NEEDS_REAUTH' : activeAccount.status}` : null;
  const showStatusBanner =
    dismissals !== null &&
    activeAccount !== null &&
    (activeAccount.needsReauth || activeAccount.status === 'ERROR' || activeAccount.status === 'PAUSED') &&
    !(statusKey !== null && isStatusDismissed(dismissals, statusKey, Date.now()));

  const leftVerb = swipeActionVerb(swipePrefs.left[0] ?? null);
  const rightVerb = swipeActionVerb(swipePrefs.right[0] ?? null);
  const announcementBody = (() => {
    const parts: string[] = [];
    if (leftVerb) parts.push(`swipe left to ${leftVerb}`);
    if (rightVerb) parts.push(`swipe right to ${rightVerb}`);
    const swipeText = parts.length > 0 ? `${parts.join(', ')}. ` : '';
    const lead = swipeText ? swipeText.charAt(0).toUpperCase() + swipeText.slice(1) : '';
    return `${lead}Press and hold a message to select several, and pull down to refresh.`;
  })();
  /** Clearing the query also clears the search-only filters, so a later search starts unfiltered. */
  const changeSearch = (value: string) => {
    // The unified results are in the list header. A previous mail scroll position
    // must not leave them offscreen when a new query replaces the visible rows.
    if (query.trim() !== value.trim()) listRef.current?.scrollToOffset({ offset: 0, animated: false });
    setQuery(value);
    if (!value.trim()) setSearchFilters(NO_MAIL_FILTERS);
  };
  const toggleSearchFilter = (key: MailSearchFilter) => setSearchFilters((current) => toggleMailFilter(current, key));
  const openUnifiedTarget = (target: UnifiedTarget) => {
    setSearchCommit((n) => n + 1);
    if (target.screen === 'ThreadDetail') navigation.navigate('ThreadDetail', target.params);
    else if (target.screen === 'EventDetail') navigation.navigate('EventDetail', target.params);
    else if (target.screen === 'ContactDetail') navigation.navigate('ContactDetail', target.params);
    else navigation.navigate('FileViewer', target.params);
  };
  /** Quanty sits at the right end of the search pill (Gmail Gemini pattern); the pill never opens it itself. */
  const searchPillTrailing: React.ReactNode = <QuantyPillButton onPress={() => setQuantyOpen(true)} />;

  const showAnnouncement =
    dismissals !== null && !dismissals.announcement && folder === 'INBOX' && viewFilter === 'ALL' && !debouncedQuery && rows.length > 0;

  const renderListHeader = () => (
    <View onLayout={(event: any) => setListHeaderHeight(Math.ceil(event.nativeEvent.layout.height))}>
      <UnifiedResults
        query={query}
        focused={searchFocused}
        filters={searchFilters}
        onToggleFilter={toggleSearchFilter}
        onPickRecent={changeSearch}
        onOpen={openUnifiedTarget}
        commitToken={searchCommit}
      />

      {offlineMode ? (
        <View style={styles.offlineBanner} accessibilityLiveRegion="polite">
          <Info size={15} color={colors.headerText} />
          <Text style={styles.offlineBannerText}>Offline — showing cached mail</Text>
        </View>
      ) : null}

      {outboxCount > 0 || outboxNotice ? (
        <View style={styles.outboxBanner} accessibilityLiveRegion="polite">
          <Send size={14} color={colors.accent} />
          <Text style={styles.outboxBannerText} numberOfLines={2}>
            {outboxNotice ??
              `${outboxCount} ${outboxCount === 1 ? 'message' : 'messages'} in outbox — will send when back online`}
          </Text>
          {outboxCount > 0 ? (
            <TouchableOpacity
              onPress={() => void refresh('focus')}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel="Send queued mail now"
            >
              <Text style={styles.errorBannerAction}>Send now</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      ) : null}

      {error && rows.length > 0 ? (
        <View style={styles.errorBanner} accessibilityLiveRegion="polite">
          <AlertTriangle size={16} color={colors.warning} />
          <Text style={styles.errorBannerText} numberOfLines={2}>
            {error}
          </Text>
          <TouchableOpacity
            onPress={() => void refresh()}
            accessibilityRole="button"
            accessibilityLabel="Retry loading"
          >
            <Text style={styles.errorBannerAction}>Retry</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => setError(null)}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
            accessibilityLabel="Dismiss error"
          >
            <X size={14} color={colors.muted} />
          </TouchableOpacity>
        </View>
      ) : null}

      {showStatusBanner && activeAccount ? (
        <View style={styles.statusBanner}>
          {activeAccount.status === 'ERROR' ? (
            <AlertTriangle size={18} color={colors.secondaryAccent} />
          ) : (
            <Info size={18} color={colors.secondaryAccent} />
          )}
          <View style={styles.bannerTextBlock}>
            <Text style={styles.bannerTitle}>
              {activeAccount.needsReauth ? 'Needs reconnect' : activeAccount.status === 'ERROR' ? 'Sync issue' : 'Disconnected'}
            </Text>
            <Text style={styles.bannerBody}>
              {activeAccount.status === 'ERROR'
                ? 'This account could not be synced. New mail may be missing.'
                : 'Reconnect this account to receive new mail.'}
            </Text>
            {activeAccount.status === 'ERROR' ? (
              <TouchableOpacity
                onPress={() => void refresh('sync')}
                disabled={syncing}
                style={styles.bannerAction}
                accessibilityRole="button"
                accessibilityLabel="Sync now"
              >
                <Text style={styles.bannerActionText}>{syncing ? 'Syncing' : 'Sync now'}</Text>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity onPress={() => navigation.navigate('Settings')} accessibilityRole="button" style={styles.bannerAction}>
                <Text style={styles.bannerActionText}>Reconnect</Text>
              </TouchableOpacity>
            )}
          </View>
          <TouchableOpacity
            onPress={() => {
              if (statusKey) commitDismissals((current) => dismissStatus(current, statusKey, Date.now()));
            }}
            style={styles.headerButton}
            accessibilityRole="button"
            accessibilityLabel="Dismiss account notice"
          >
            <X size={16} color={colors.muted} />
          </TouchableOpacity>
        </View>
      ) : null}

      {showAnnouncement ? (
        <View style={styles.announcement}>
          <View style={styles.announcementIcon}>
            <Sparkles size={16} color={colors.accent} />
          </View>
          <View style={styles.bannerTextBlock}>
            <Text style={styles.bannerTitle}>Quick actions</Text>
            <Text style={styles.bannerBody}>{announcementBody}</Text>
          </View>
          <TouchableOpacity
            onPress={() => commitDismissals(dismissAnnouncement)}
            style={styles.headerButton}
            accessibilityRole="button"
            accessibilityLabel="Dismiss announcement"
          >
            <X size={16} color={colors.muted} />
          </TouchableOpacity>
        </View>
      ) : null}

      {emptyableFolder && threads.length > 0 && !isSelectionMode ? (
        <View style={styles.emptyFolderBar}>
          <Text style={styles.emptyFolderText} numberOfLines={1}>
            {emptyableFolder === 'TRASH' ? 'Items in Trash can be deleted permanently.' : 'Spam can be deleted permanently.'}
          </Text>
          <TouchableOpacity
            style={styles.emptyFolderButton}
            onPress={confirmEmptyFolder}
            disabled={emptying}
            accessibilityRole="button"
            accessibilityLabel={emptyableFolder === 'TRASH' ? 'Empty Trash' : 'Empty Spam'}
          >
            {emptying ? (
              <ActivityIndicator size="small" color={colors.danger} />
            ) : (
              <Trash2 size={14} color={colors.danger} />
            )}
            <Text style={styles.emptyFolderButtonText}>
              {emptyableFolder === 'TRASH' ? 'Empty Trash' : 'Empty Spam'}
            </Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {loading && rows.length > 0 ? (
        <View style={styles.inlineLoading}>
          <ActivityIndicator size="small" color={colors.accent} />
        </View>
      ) : null}
    </View>
  );

  const renderEmpty = () => {
    if (loading) {
      const placeholders: number[] = [];
      for (let index = 0; index < SKELETON_COUNT; index += 1) placeholders.push(index);
      return (
        <View>
          {placeholders.map((index) => (
            <ThreadCardSkeleton key={`skeleton-${index}`} index={index} />
          ))}
        </View>
      );
    }

    // A minimum, not a fixed height: large text and long errors must still scroll.
    const emptyStyle = [styles.empty, { minHeight: emptyLayout.available }, emptyLayout.compact && styles.emptyCompact];
    if (error) {
      return (
        <View style={emptyStyle}>
          {!emptyLayout.compact ? <View style={styles.emptyIcon}>
            <AlertTriangle size={26} color={colors.warning} />
          </View> : null}
          <Text style={styles.emptyTitle}>Could not load mail</Text>
          <Text style={styles.emptyBody}>{error}</Text>
          <TouchableOpacity
            style={styles.emptyButton}
            onPress={() => void refresh()}
            accessibilityRole="button"
            accessibilityLabel="Retry loading mail"
          >
            <RefreshCw size={15} color={colors.textInverse} />
            <Text style={styles.emptyButtonText}>Retry</Text>
          </TouchableOpacity>
        </View>
      );
    }

    let Icon: any = FOLDER_ICONS[folder];
    let title = `Nothing in ${FOLDER_TITLES[folder].toLowerCase()}`;
    let body = 'Messages will appear here.';

    if (debouncedQuery) {
      Icon = Search;
      title = 'No results';
      body = `No matches for “${debouncedQuery}” in ${viewTitle}.`;
    } else if (activeFilterCount > 0) {
      Icon = SlidersHorizontal;
      title = 'No matching mail';
      body = 'Nothing in your inbox matches the current filters.';
    } else if (viewFilter === 'UNREAD') {
      Icon = CheckCheck;
      title = 'No unread mail';
      body = 'You have read everything in your inbox.';
    } else if (viewFilter === 'STARRED') {
      Icon = Star;
      title = 'No starred mail';
      body = 'Star a conversation to find it here later.';
    } else if (folder === 'DRAFTS') {
      title = 'No drafts';
      body = 'Messages you start writing are saved here.';
    } else if (folder === 'SENT') {
      title = 'Nothing sent yet';
      body = 'Messages you send will appear here.';
    } else if (folder === 'INBOX') {
      title = 'All caught up!';
      body = 'There is no new mail in your inbox.';
    }

    return (
      <View style={emptyStyle}>
        {!emptyLayout.compact ? <View style={styles.emptyIcon}>
          <Icon size={26} color={colors.muted} />
        </View> : null}
        <Text style={styles.emptyTitle} accessibilityRole="header">{title}</Text>
        <Text style={styles.emptyBody}>{body}</Text>
        {canResetFilters ? (
          <TouchableOpacity
            style={styles.emptyButton}
            onPress={resetFilters}
            accessibilityRole="button"
            accessibilityLabel="Reset filters"
          >
            <Text style={styles.emptyButtonText}>Reset filters</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    );
  };

  // The row callbacks close over screen state. Routing them through a ref keeps their identity stable, so a
  // memoized row only re-renders when its own props change, and never calls a stale closure.
  const rowActions = useRef({ handleAction, handleThreadPress, handleThreadLongPress, openDraft, confirmDeleteDraft });
  rowActions.current = { handleAction, handleThreadPress, handleThreadLongPress, openDraft, confirmDeleteDraft };
  const onRowAction = useCallback((action: ThreadAction, thread: Thread) => rowActions.current.handleAction(action, thread), []);
  const onRowPress = useCallback((thread: Thread) => rowActions.current.handleThreadPress(thread), []);
  const onRowLongPress = useCallback((thread: Thread) => rowActions.current.handleThreadLongPress(thread), []);
  const onDraftPress = useCallback((draft: Draft) => rowActions.current.openDraft(draft), []);
  const onDraftDelete = useCallback((draft: Draft) => rowActions.current.confirmDeleteDraft(draft), []);

  const renderRow = useCallback(({ item }: { item: ListRow }) => {
    if (item.kind === 'header') {
      return (
        <View style={styles.groupHeader} accessibilityRole="header">
          <Text style={styles.groupHeaderText}>{item.label}</Text>
        </View>
      );
    }
    if (item.kind === 'draft') {
      return <InboxDraft draft={item.draft} onPress={onDraftPress} onDelete={onDraftDelete} />;
    }
    return (
      <InboxThread
        thread={item.thread}
        onPress={onRowPress}
        onAction={onRowAction}
        onLongPress={onRowLongPress}
        selected={selectedIds.has(item.thread.threadId)}
        selectionMode={isSelectionMode}
        swipeLeft={swipePrefs.left}
        swipeRight={swipePrefs.right}
        recipientMode={folder === 'SENT'}
        labels={labels}
      />
    );
  }, [styles, selectedIds, isSelectionMode, swipePrefs, folder, labels,
    onRowAction, onRowPress, onRowLongPress, onDraftPress, onDraftDelete]);

  const topChromeTranslateY = chromeAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0, -Math.max(headerHeight, 120)],
  });
  const searchPillTranslateY = chromeAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0, tabBarHeight + barHeight + 2 * spacing.md],
  });
  const composeDropY = chromeAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0, Math.max(0, tabBarHeight - insets.bottom)],
  });

  return (
    <View style={styles.screen} onLayout={(event: any) => setViewportHeight(event.nativeEvent.layout.height)}>
      <FlatList
        ref={listRef}
        data={rows}
        extraData={selectedIds}
        keyExtractor={rowKey}
        renderItem={renderRow}
        ListHeaderComponent={renderListHeader()}
        ListEmptyComponent={renderEmpty()}
        ListFooterComponent={
          loadingMore ? (
            <View style={styles.inlineLoading}>
              <ActivityIndicator size="small" color={colors.accent} />
            </View>
          ) : null
        }
        onEndReached={() => void loadMore()}
        onEndReachedThreshold={0.4}
        // Label chips, dynamic type, dates and drafts vary in height: keep FlatList's measured layout.
        alwaysBounceVertical
        removeClippedSubviews={false}
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        updateCellsBatchingPeriod={50}
        windowSize={9}
        refreshControl={
          <RefreshControl
            enabled={!batchActing}
            refreshing={refreshing}
            onRefresh={() => {
              if (!refreshGate.pending) haptic('select');
              void refreshRef.current('pull');
            }}
            tintColor={colors.accent}
            colors={[colors.accent]}
            progressBackgroundColor={colors.surfaceElevated}
            progressViewOffset={headerHeight}
          />
        }
        // While searching, clip scrolling content above the fixed controls instead of drawing underneath.
        style={searchActive ? { marginBottom: bottomClearance } : undefined}
        contentContainerStyle={{ paddingTop: headerHeight, paddingBottom: searchActive ? 0 : bottomClearance }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
      />

      <rn.Animated.View
        pointerEvents={chromeHidden && !chromeLocked ? 'none' : 'auto'}
        onLayout={(event: any) => {
          const h = Math.round(event?.nativeEvent?.layout?.height ?? 0);
          if (h > 40 && Math.abs(h - headerHeight) > 2) setHeaderHeight(h);
        }}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          zIndex: 12,
          backgroundColor: colors.headerBackground,
          transform: [{ translateY: topChromeTranslateY }],
        }}
      >
        {renderHeader()}
        {!isSelectionMode ? renderChips() : null}
      </rn.Animated.View>

      {undoBar ? (
        <View
          style={[styles.undoBar, { bottom: isSelectionMode ? insets.bottom + 16 : 84 + tabBarHeight }]}
          accessibilityLiveRegion="polite"
        >
          <Text style={styles.undoText} numberOfLines={1}>
            {undoBar.message}
          </Text>
          {undoBar.items.length > 0 ? (
            <TouchableOpacity
              onPress={() => void undoLastAction()}
              disabled={batchActing}
              accessibilityState={{ disabled: batchActing }}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              style={styles.undoButton}
              accessibilityRole="button"
              accessibilityLabel="Undo"
            >
              <Text style={styles.undoAction}>Undo</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      ) : null}

      {!isSelectionMode && !searchActive ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: tabBarHeight,
            height: barHeight + 2 * spacing.md,
            zIndex: 9,
          }}
        >
          {BOTTOM_SCRIM_BANDS.map((band, index) => (
            <View
              key={index}
              style={{ flex: band.heightShare, backgroundColor: colors.background, opacity: band.opacity }}
            />
          ))}
        </View>
      ) : null}

      {!isSelectionMode ? (
        <rn.Animated.View
          onLayout={(event: any) => setBarHeight(Math.ceil(event.nativeEvent.layout.height))}
          style={[styles.bottomBar, {
            left: Math.max(spacing.md, insets.left),
            right: Math.max(spacing.md, insets.right),
            bottom: tabBarHeight + spacing.md,
            transform: [{ translateY: lift }],
          }]}
        >
          <rn.Animated.View
            pointerEvents={chromeHidden && !chromeLocked ? 'none' : 'auto'}
            style={[
              styles.searchPill,
              {
                transform: [{ translateY: searchPillTranslateY }],
              },
            ]}
          >
            {/* The one search on this screen: mail filters live below, other apps are grouped in the list header. */}
            <SearchPill
              value={query}
              onChangeText={changeSearch}
              onFocusChange={setSearchFocused}
              onSubmit={() => setSearchCommit((n) => n + 1)}
              placeholder={`Search ${viewTitle.toLowerCase()}`}
              accessibilityHint={
                activeMailFilterCount(searchFilters) > 0 && query.trim()
                  ? `${activeMailFilterCount(searchFilters)} search filters on`
                  : undefined
              }
              trailing={searchPillTrailing}
            />
          </rn.Animated.View>

          <rn.Animated.View style={{ transform: [{ translateY: composeDropY }] }}>
            <TouchableOpacity
              activeOpacity={0.85}
              style={styles.composeButton}
              onPress={() => navigation.navigate('Compose', { accountId: activeAccountId ?? undefined })}
              accessibilityRole="button"
              accessibilityLabel="Compose new message"
            >
              <SquarePen size={22} color={colors.onBrand} />
            </TouchableOpacity>
          </rn.Animated.View>
        </rn.Animated.View>
      ) : null}

      <FolderDrawer
        visible={drawerOpen}
        accounts={accounts}
        activeAccountId={activeAccountId}
        activeFolder={folder}
        unreadCounts={{ INBOX: inboxUnread }}
        onSelectAccount={selectAccount}
        onSelectFolder={selectFolder}
        labels={labels}
        views={views}
        activeLabelId={activeLabelId}
        activeViewId={activeViewId}
        onSelectLabel={selectLabel}
        onSelectView={(view) => selectView(view)}
        listsError={listsError}
        onRetryLists={() => void loadLists()}
        onOpenSettings={() => navigation.navigate('Settings')}
        onClose={() => setDrawerOpen(false)}
      />

      <Modal
        visible={filterOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setFilterOpen(false)}
      >
        <View style={styles.sheetOverlay}>
          <TouchableOpacity
            style={styles.sheetBackdrop}
            activeOpacity={1}
            onPress={() => setFilterOpen(false)}
            accessibilityLabel="Close filters"
          />
          <View style={styles.sheet}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHeader}>
              <Text style={styles.sheetTitle}>Filters</Text>
              <View style={styles.flexFill} />
              <TouchableOpacity
                onPress={resetFilters}
                disabled={!canResetFilters}
                accessibilityRole="button"
                accessibilityLabel="Reset filters"
              >
                <Text
                  style={[
                    styles.sheetReset,
                    !canResetFilters && styles.sheetResetDisabled,
                  ]}
                >
                  Reset
                </Text>
              </TouchableOpacity>
            </View>

            <ScrollView showsVerticalScrollIndicator={false}>
              <Text style={styles.sectionLabel}>Show</Text>
              <View style={styles.pillRow}>
                {SHOW_OPTIONS.map((option) => (
                  <FilterPill
                    key={option.id}
                    label={option.label}
                    active={folder === 'INBOX' && viewFilter === option.id}
                    onPress={() => selectShowFilter(option.id)}
                  />
                ))}
              </View>

              {filtersApply ? (
                <View>
                  <Text style={styles.sectionLabel}>Focus</Text>
                  <View style={styles.pillRow}>
                    {FOCUS_OPTIONS.map((option) => (
                      <FilterPill
                        key={option.id}
                        label={option.label}
                        active={focus === option.id}
                        onPress={() => setFocus(option.id)}
                      />
                    ))}
                  </View>

                  <Text style={styles.sectionLabel}>Category</Text>
                  <View style={styles.pillRow}>
                    {CATEGORY_OPTIONS.map((option) => (
                      <FilterPill
                        key={option.id}
                        label={option.label}
                        active={category === option.id}
                        dotColor={option.id === 'ALL' ? undefined : colors.categories[option.id]}
                        onPress={() => setCategory(option.id)}
                      />
                    ))}
                  </View>
                </View>
              ) : (
                <Text style={styles.sheetHint}>Focus and category filters apply to the inbox.</Text>
              )}
            </ScrollView>

            <TouchableOpacity
              style={styles.sheetDone}
              onPress={() => setFilterOpen(false)}
              accessibilityRole="button"
              accessibilityLabel="Done"
            >
              <Text style={styles.sheetDoneText}>Done</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal
        visible={snoozeTargets.length > 0}
        transparent
        animationType="slide"
        onRequestClose={() => setSnoozeTargets([])}
      >
        <View style={styles.sheetOverlay}>
          <TouchableOpacity
            style={styles.sheetBackdrop}
            activeOpacity={1}
            onPress={() => setSnoozeTargets([])}
            accessibilityLabel="Dismiss snooze options"
          />
          <View style={styles.sheet}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHeader}>
              <Clock size={18} color={colors.secondaryAccent} />
              <Text style={styles.sheetTitleInline}>
                {snoozeTargets.length > 1 ? `Snooze ${snoozeTargets.length} conversations` : 'Snooze conversation'}
              </Text>
            </View>
            <Text style={styles.sheetSubject} numberOfLines={1}>
              {snoozeTargets.length === 1 ? (snoozeTargets[0]?.subject ?? '') : ''}
            </Text>
            <ScrollView>
              {presets.map((preset) => (
                <TouchableOpacity
                  key={preset.id}
                  style={styles.presetRow}
                  onPress={() => void confirmSnooze(preset)}
                  disabled={snoozing}
                  accessibilityRole="button"
                  accessibilityLabel={`Snooze until ${preset.label}`}
                >
                  <Text style={styles.presetLabel}>{preset.label}</Text>
                  <Text style={styles.presetTime}>{formatScheduledAt(preset.iso)}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
            {snoozing ? <ActivityIndicator color={colors.accent} style={styles.sheetSpinner} /> : null}
          </View>
        </View>
      </Modal>

      <Modal
        visible={moveOpen && isSelectionMode}
        transparent
        animationType="slide"
        onRequestClose={() => setMoveOpen(false)}
      >
        <View style={styles.sheetOverlay}>
          <TouchableOpacity
            accessibilityRole="button"
            style={styles.sheetBackdrop}
            activeOpacity={1}
            onPress={() => setMoveOpen(false)}
            accessibilityLabel="Dismiss move options"
          />
          <View style={[styles.sheet, {
            paddingBottom: Math.max(insets.bottom, spacing.lg),
            paddingLeft: insets.left + spacing.lg,
            paddingRight: insets.right + spacing.lg,
          }]}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHeader}>
              <FolderInputIcon size={18} color={colors.accent} />
              <Text style={styles.sheetTitleInline}>Move {selectedIds.size} to</Text>
            </View>
            <ScrollView>
              {destinations.map((target) => (
                <TouchableOpacity
                  key={target}
                  style={styles.targetRow}
                  onPress={() => runMove(target)}
                  disabled={batchActing}
                  accessibilityRole="button"
                  accessibilityLabel={`Move ${selectedIds.size} selected ${selectedIds.size === 1 ? 'conversation' : 'conversations'} to ${moveTargetTitle(target)}`}
                >
                  <Text style={styles.presetLabel}>{moveTargetTitle(target)}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
            <TouchableOpacity style={styles.sheetDone} onPress={() => setMoveOpen(false)}
              accessibilityRole="button" accessibilityLabel="Cancel move">
              <Text style={styles.sheetDoneText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal
        visible={labelOpen && isSelectionMode}
        transparent
        animationType="slide"
        onRequestClose={() => { if (!busy.held) setLabelOpen(false); }}
      >
        <View style={styles.sheetOverlay}>
          <TouchableOpacity
            style={styles.sheetBackdrop}
            activeOpacity={1}
            disabled={batchActing}
            onPress={() => setLabelOpen(false)}
            accessibilityRole="button"
            accessibilityLabel="Dismiss label options"
          />
          <View style={[styles.sheet, {
            paddingBottom: Math.max(insets.bottom, spacing.lg),
            paddingLeft: insets.left + spacing.lg,
            paddingRight: insets.right + spacing.lg,
          }]}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHeader}>
              <Tag size={18} color={colors.accent} />
              <Text style={styles.sheetTitleInline}>Label {selectedIds.size} selected</Text>
            </View>
            {labels.length === 0 ? (
              <View>
                <Text style={styles.sheetHint}>{listsError ?? 'You have no labels yet. Create one in Settings.'}</Text>
                <TouchableOpacity
                  style={styles.sheetDone}
                  onPress={() => {
                    setLabelOpen(false);
                    if (listsError) void loadLists();
                    else navigation.navigate('Settings');
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={listsError ? 'Retry loading labels' : 'Open settings to create a label'}
                >
                  <Text style={styles.sheetDoneText}>{listsError ? 'Retry' : 'Open Settings'}</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <ScrollView keyboardShouldPersistTaps="handled">
                {labelOpen && labels.map((label) => {
                  const state = labelState(labelSets, label);
                  return (
                    <TouchableOpacity
                      key={label.id}
                      style={styles.targetRow}
                      onPress={() => void toggleBatchLabel(label)}
                      disabled={labelBusy !== null}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: state === 'all' ? true : state === 'some' ? 'mixed' : false, busy: labelBusy === label.id }}
                      accessibilityLabel={`${label.name}, ${state === 'all' ? 'on all selected' : state === 'some' ? 'on some selected' : 'on none'}`}
                    >
                      <View style={[styles.pillDot, { backgroundColor: label.color || colors.accent }]} />
                      <Text style={[styles.presetLabel, styles.flexFill]} numberOfLines={1}>{label.name}</Text>
                      {labelBusy === label.id ? (
                        <ActivityIndicator size="small" color={colors.accent} />
                      ) : state === 'all' ? (
                        <Check size={18} color={colors.accent} />
                      ) : state === 'some' ? (
                        <Text style={styles.presetTime}>Some</Text>
                      ) : null}
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            )}
            <TouchableOpacity
              style={styles.sheetDone}
              disabled={batchActing}
              onPress={() => setLabelOpen(false)}
              accessibilityRole="button"
              accessibilityLabel="Close label picker"
            >
              <Text style={styles.sheetDoneText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      <QuantyChatModal
        visible={quantyOpen}
        {...quantyNavigation({
          screen: 'Mail',
          navigate: navigation.navigate,
          subjectFor: (id) => threads.find((item) => item.threadId === id)?.subject,
        }, () => {
          setQuantyOpen(false);
          void loadRows(true);
          void loadInboxUnread();
        }, activeAccountId ?? undefined)}
      />
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  flexFill: {
    flex: 1,
  },

  // Header
  header: {
    backgroundColor: colors.headerBackground,
    paddingHorizontal: spacing.base,
    paddingBottom: spacing.sm,
    gap: spacing.sm,
  },
  headerTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  headerBottomRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.sm,
  },
  focusToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 2,
    borderRadius: radii.full,
    // Solid header fill instead of the translucent headerChip track: light-theme white
    // inactive tab text on the old composited track measured 3.85:1 (below AA 4.5:1).
    backgroundColor: colors.headerBackground,
    borderWidth: 1,
    borderColor: colors.headerTextSecondary,
  },
  focusTab: {
    paddingHorizontal: spacing.md,
    paddingVertical: 5,
    borderRadius: radii.full,
  },
  focusTabActive: {
    backgroundColor: colors.headerText,
  },
  focusTabText: {
    color: colors.headerText,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  focusTabTextActive: {
    color: colors.headerBackground,
  },
  headerFilter: {
    minWidth: 44,
    minHeight: 44,
    justifyContent: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radii.full,
  },
  headerFilterActive: {
    backgroundColor: colors.headerText,
  },
  headerFilterText: {
    color: colors.headerText,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  titleBlock: {
    flexShrink: 1,
  },
  accountCaption: {
    color: colors.headerTextSecondary,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.medium,
    marginTop: 1,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  title: {
    color: colors.headerText,
    fontSize: typography.fontSizes.lg,
    fontWeight: typography.fontWeights.bold,
    flexShrink: 1,
  },
  unreadPill: {
    minWidth: 22,
    minHeight: 20,
    paddingHorizontal: 7,
    paddingVertical: spacing.xxs,
    borderRadius: radii.full,
    backgroundColor: colors.headerBackground,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unreadPillText: {
    color: colors.headerText,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.bold,
  },
  headerButton: {
    width: 44,
    height: 44,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  accountAvatar: {
    width: 40,
    height: 40,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
    borderColor: colors.headerChip,
  },
  accountInitials: {
    color: colors.text,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.heavy,
  },

  // Selection header
  selectionBar: {
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    paddingBottom: spacing.sm,
    paddingHorizontal: spacing.base,
    gap: spacing.sm,
  },
  selectionTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  selectionCount: {
    color: colors.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.bold,
  },
  selectAllText: {
    color: colors.accent,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  selectionActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingRight: spacing.base,
  },
  selectionCancel: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: -spacing.sm,
  },
  selectAllButton: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.sm,
  },
  batchButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radii.full,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
  },
  batchText: {
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },

  // View switcher
  chipScroll: {
    flexGrow: 0,
  },
  chipRow: {
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  viewChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.md,
    minHeight: 36,
    paddingVertical: spacing.xs,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.headerTextSecondary,
  },
  viewChipActive: {
    backgroundColor: colors.headerText,
    borderColor: colors.headerText,
  },
  viewChipText: {
    color: colors.headerText,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
  viewChipTextActive: {
    color: colors.headerBackground,
    fontWeight: typography.fontWeights.semibold,
  },
  viewChipEmoji: {
    fontSize: typography.fontSizes.sm,
  },

  // Banners
  groupHeader: {
    paddingHorizontal: spacing.base,
    paddingTop: spacing.md,
    paddingBottom: spacing.xs,
    backgroundColor: colors.background,
  },
  groupHeaderText: {
    color: colors.textSecondary,
    fontSize: 12,
    fontWeight: typography.fontWeights.semibold,
  },
  emptyFolderBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  emptyFolderText: {
    flex: 1,
    color: colors.textSecondary,
    fontSize: 12,
  },
  emptyFolderButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.border,
  },
  emptyFolderButtonText: {
    color: colors.danger,
    fontSize: 12,
    fontWeight: typography.fontWeights.semibold,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.base,
    marginBottom: spacing.sm,
    padding: spacing.sm,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.warning,
    backgroundColor: colors.warningSubtle,
  },
  offlineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.base,
    marginTop: spacing.xs,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.surface,
  },
  offlineBannerText: {
    flex: 1,
    color: colors.textSecondary,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.medium,
  },
  outboxBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.base,
    marginTop: spacing.xs,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.accentSubtle,
  },
  outboxBannerText: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.xs,
    lineHeight: typography.lineHeights.xs,
  },
  errorBannerText: {
    flex: 1,
    color: colors.textSecondary,
    fontSize: typography.fontSizes.xs,
  },
  errorBannerAction: {
    color: colors.warning,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.bold,
  },
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.md,
    marginHorizontal: spacing.base,
    marginBottom: spacing.sm,
    padding: spacing.md,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.secondaryAccent,
    backgroundColor: colors.secondaryAccentSubtle,
  },
  announcement: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.md,
    marginHorizontal: spacing.base,
    marginBottom: spacing.sm,
    padding: spacing.md,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.accent,
    backgroundColor: colors.surface,
  },
  announcementIcon: {
    width: 30,
    height: 30,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accentSubtle,
  },
  bannerTextBlock: {
    flex: 1,
    gap: 2,
  },
  bannerTitle: {
    color: colors.text,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.bold,
  },
  bannerBody: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.sm,
  },
  bannerAction: {
    alignSelf: 'flex-start',
    marginTop: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radii.full,
    backgroundColor: colors.brand,
  },
  bannerActionText: {
    color: colors.onBrand,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.bold,
  },
  inlineLoading: {
    paddingVertical: spacing.md,
    alignItems: 'center',
  },

  // Empty and error states
  empty: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.base,
    paddingHorizontal: spacing.xl,
    gap: spacing.sm,
  },
  emptyCompact: {
    paddingVertical: spacing.xs,
    gap: spacing.xs,
  },
  emptyIcon: {
    width: 64,
    height: 64,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    marginBottom: spacing.sm,
  },
  emptyTitle: {
    color: colors.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.bold,
  },
  emptyBody: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.sm,
    textAlign: 'center',
  },
  emptyButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 44,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderRadius: radii.full,
    backgroundColor: colors.accent,
  },
  emptyButtonText: {
    color: colors.textInverse,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.bold,
  },

  // Bottom bar
  bottomBar: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    bottom: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    zIndex: 10,
  },
  undoBar: {
    position: 'absolute',
    left: spacing.md,
    right: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 48,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.xs,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
    shadowColor: '#000000',
    shadowOpacity: 0.3,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 8,
    zIndex: 20,
  },
  undoText: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
  undoButton: {
    minHeight: 44,
    minWidth: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.sm,
  },
  undoAction: {
    color: colors.accent,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.bold,
  },
  barButton: {
    width: 46,
    height: 46,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  barButtonActive: {
    borderColor: colors.accent,
    backgroundColor: colors.accentSubtle,
  },
  badge: {
    position: 'absolute',
    top: -3,
    right: -3,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 4,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accent,
  },
  badgeText: {
    color: colors.textInverse,
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.bold,
  },
  searchPill: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
  },
  composeButton: {
    width: 56,
    height: 56,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.brand,
    borderWidth: 1,
    borderColor: colors.brand,
    shadowColor: '#000000',
    shadowOpacity: 0.3,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 8,
  },

  // Sheets
  sheetOverlay: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: colors.overlay,
  },
  sheetBackdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  sheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: radii.xl,
    borderTopRightRadius: radii.xl,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.xxl,
    maxHeight: '80%',
  },
  sheetHandle: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: radii.full,
    backgroundColor: colors.border,
    marginBottom: spacing.md,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginBottom: spacing.sm,
  },
  sheetTitle: {
    color: colors.text,
    fontSize: typography.fontSizes.lg,
    fontWeight: typography.fontWeights.heavy,
  },
  sheetTitleInline: {
    color: colors.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.bold,
  },
  sheetReset: {
    color: colors.accent,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.semibold,
  },
  sheetResetDisabled: {
    color: colors.textDisabled,
  },
  sheetHint: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    marginTop: spacing.base,
  },
  sheetSubject: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    marginBottom: spacing.sm,
  },
  sheetSpinner: {
    marginTop: spacing.sm,
  },
  sectionLabel: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.bold,
    letterSpacing: typography.letterSpacing.wider,
    textTransform: 'uppercase',
    marginTop: spacing.base,
    marginBottom: spacing.sm,
  },
  pillRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.md,
    height: 34,
    borderRadius: radii.full,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
  },
  pillActive: {
    backgroundColor: colors.accentSubtle,
    borderColor: colors.accentHover,
  },
  pillPressed: {
    backgroundColor: colors.surfaceHover,
  },
  pillActivePressed: {
    backgroundColor: colors.surfaceHover,
    borderColor: colors.accentHover,
  },
  pillDot: {
    width: 8,
    height: 8,
    borderRadius: radii.full,
  },
  pillText: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
  pillTextActive: {
    color: colors.accentHover,
    fontWeight: typography.fontWeights.semibold,
  },
  sheetDone: {
    marginTop: spacing.lg,
    height: 46,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accent,
  },
  sheetDoneText: {
    color: colors.textInverse,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.bold,
  },
  presetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  presetLabel: {
    color: colors.text,
    fontSize: typography.fontSizes.base,
  },
  presetTime: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  targetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 48,
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
}));
