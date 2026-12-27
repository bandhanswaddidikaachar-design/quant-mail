'use client';

import {
  Archive,
  Bell,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clapperboard,
  Clock3,
  ExternalLink,
  Eye,
  EyeOff,
  FileEdit,
  Flag,
  GitBranch,
  Inbox,
  Loader2,
  LogOut,
  Mail,
  MessageSquare,
  MessagesSquare,
  PanelLeft,
  Plus,
  RefreshCw,
  Reply,
  Search,
  Send,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Tag,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import {
  MAIL_CATEGORIES,
  ApiError,
  connectAccount,
  createDraft,
  deleteDraft,
  UNAUTHORIZED_EVENT,
  getAccountProviders,
  getMe,
  getActiveAccountId,
  getOwnerId,
  getThread,
  hydrateIdentity,
  listAccounts,
  listDrafts,
  listThreads,
  reassignCategory,
  sendMail,
  setActiveAccountId,
  setOwnerId,
  startAccountOAuth,
  syncAccount,
  testAccountConnection,
  updateDraft,
  type AccountCredentials,
  type AuthSession,
  type ExternalProviderInfo,
  type MailAccount,
  type MailCategory,
  type MailDraft,
  type MailFolder,
  type MailProviderType,
  type MailThreadSummary,
} from '@/lib/api';
import { onDeepLink, parseAccountDeepLink, setUnreadBadge } from '@/lib/desktop-bridge';
import { fetchAttachmentBase64 } from '@/lib/api-files';
import {
  LABEL_COLORS,
  apiErrorMessage,
  createLabel,
  createView,
  deleteThreadPermanently,
  emptyFolder,
  getPrefs,
  labelColorVar,
  listLabels,
  listViews,
  moveThread,
  patchThreadState,
  putPrefs,
  resolveHoverActions,
  searchThreadsPage,
  searchThreadsWithCounts,
  shortcutsEnabled,
  snoozeThreadUntil,
  updateLabel,
  type FocusCounts,
  type Label,
  type LabelColor,
  type MailDensity,
  type MailPrefs,
  type MailThread,
  type MailView,
  type MoveFolder,
  type ReadingPanePosition,
  type ThreadFilters,
  type ViewSort,
} from '@/lib/api-mail';
import {
  composeErrorMessage,
  isUndoWindowClosed,
  sendJobFailureMessage,
  undoPendingSend,
  waitForSendJob,
} from '@/lib/api-compose';
import { moveTargetFor, undoFolderFor } from '@/lib/mail-undo';
import {
  accountHealth,
  createRefreshGate,
  needsReconnect,
  readAccountReturn,
  syncFailure,
  syncNotice,
} from '@/lib/mail-refresh';
import {
  chromeAttribute,
  chromeSuppressed,
  createChromeVisibilityState,
  forceChromeShown,
  isChromeStale,
  syncChromeSuppression,
  type ChromeVisibilityState,
} from '@/lib/scroll-chrome';
import { KEYBOARD_CHROME_FOCUS_SELECTOR, keyboardChromeFocusHoldsVisible, reportChromeHiddenWithFocus } from '@/lib/chrome-focus';
import { useDialogFocus } from '@/lib/use-dialog-focus';
import { useDrawerModal } from '@/lib/use-drawer-modal';
import { pickActionMessage, type MessageAction } from '@/lib/thread-reader';
import ConfirmDialog from './ConfirmDialog';
import ComposeModal, { type ComposePrefill, type ComposeUndo } from './ComposeModal';
import CommandPalette from './CommandPalette';
import MailList, { EMPTY_LIST_FILTERS, type FocusFilter, type ListFilters } from './MailList';
import { MAIL_CHIPS, activeMailChip, chipAction, mailViewTitle, type MailChipId, type MailScope } from '@/lib/mail-header';

const PAGE_SIZE = 50;

type MailDialog = { kind: 'label' } | { kind: 'view' } | null;
import AuthFlow from './AuthFlow';
import { quantIdContinueUrl } from '@/lib/quantid-continue';
import AccountSwitcher from './AccountSwitcher';
import { logout } from '@/lib/api-settings';
import { avatarInitials } from '@/lib/avatar';
import SettingsModal, { type SettingsPage } from './SettingsModal';
import QuantyDrawer from './QuantyDrawer';
import ThreadView, { type NotifyKind } from './ThreadView';
import AppRail from './shell/AppRail';
import PaneSplitter, { useDockLayout } from './shell/PaneSplitter';
import MobileTabBar from './shell/MobileTabBar';
import AppsSheet from './shell/AppsSheet';
import MobileSearch from './shell/MobileSearch';
import QuantyPillButton from './quanty/QuantyPillButton';
import { dropStaleQuery, nextModuleQuery, scopedQuery, type ModuleQuery } from '@/lib/search-pill';
import TopBar from './shell/TopBar';
import MailRibbon from './shell/MailRibbon';
import { ComposeIcon } from './shell/icons';
import CalendarApp from './calendar/CalendarApp';
import PeopleApp from './people/PeopleApp';
import FilesApp from './files/FilesApp';
import { QUANTRINITY_APPS, SUITE_MODULES, type EcosystemApp, type SuiteAppProps, type SuiteModule, type SuiteTarget } from '@/lib/app-shell';

const ECOSYSTEM_DRAWER_ICON: Record<EcosystemApp['id'], typeof Sparkles> = {
  quantmail: Mail,
  quanty: Sparkles,
  quantgit: GitBranch,
  quantzing: MessageSquare,
  quantcooks: Clapperboard,
  quantid: ShieldCheck,
};

type View = SuiteModule;

const VIEW_STORAGE_KEY = 'quantmail.view';
const DENSITY_ORDER: readonly MailDensity[] = ['roomy', 'comfortable', 'cozy', 'compact'];

function moduleFromHash(): SuiteModule {
  if (typeof window === 'undefined') return 'mail';
  const raw = window.location.hash.replace(/^#\/?/, '').split(/[/?]/)[0].toLowerCase();
  return (SUITE_MODULES as readonly string[]).includes(raw) ? (raw as SuiteModule) : 'mail';
}

const FOLDERS = [
  { key: 'INBOX', label: 'Inbox', short: 'inbox', icon: Inbox },
  { key: 'FLAGGED', label: 'Flagged', short: 'flagged', icon: Flag },
  { key: 'SENT', label: 'Sent', short: 'sent', icon: Send },
  { key: 'DRAFTS', label: 'Drafts', short: 'drafts', icon: FileEdit },
  { key: 'SNOOZED', label: 'Snoozed', short: 'snoozed', icon: Clock3 },
  { key: 'ARCHIVE', label: 'Archive', short: 'archive', icon: Archive },
  { key: 'SPAM', label: 'Spam', short: 'spam', icon: ShieldAlert },
  { key: 'TRASH', label: 'Trash', short: 'trash', icon: Trash2 },
] as const;

type FolderKey = (typeof FOLDERS)[number]['key'];

const CATEGORY_META: Array<{ value: MailCategory; label: string; icon: typeof Mail }> = [
  { value: 'PRIMARY', label: 'Primary', icon: Mail },
  { value: 'UPDATES', label: 'Updates', icon: Bell },
  { value: 'SOCIAL', label: 'Social', icon: Users },
  { value: 'PROMOTIONS', label: 'Promotions', icon: Tag },
  { value: 'FORUMS', label: 'Forums', icon: MessagesSquare },
];

const PROVIDERS: Array<{ value: MailProviderType; label: string }> = [
  { value: 'QUANT_MOX', label: 'QuantMail' },
  { value: 'GMAIL_OAUTH', label: 'Gmail OAuth' },
  { value: 'OUTLOOK_GRAPH', label: 'Outlook Graph' },
  { value: 'CUSTOM_IMAP', label: 'Custom IMAP / SMTP' },
];

interface ToastAction {
  label: string;
  run: () => void | Promise<void>;
}

interface Toast {
  id: number;
  message: string;
  kind: NotifyKind;
  action?: ToastAction;
}

function folderToFolder(key: FolderKey): MailFolder {
  switch (key) {
    case 'FLAGGED':
      return 'INBOX';
    case 'INBOX':
      return 'INBOX';
    case 'SENT':
      return 'SENT';
    case 'DRAFTS':
      return 'DRAFTS';
    case 'SNOOZED':
      return 'SNOOZED';
    case 'ARCHIVE':
      return 'ARCHIVE';
    case 'SPAM':
      return 'SPAM';
    case 'TRASH':
      return 'TRASH';
    default:
      return 'INBOX';
  }
}

function draftToThread(draft: MailDraft): MailThreadSummary {
  return {
    threadId: draft.draftId,
    ownerId: draft.ownerId,
    accountIds: [draft.accountId],
    subject: draft.subject || '(no subject)',
    snippet: draft.body.slice(0, 160),
    participants: [draft.from, ...draft.to],
    primarySender: draft.from,
    folder: 'DRAFTS',
    category: 'PRIMARY',
    focus: 'FOCUSED',
    unread: false,
    flagged: false,
    messageCount: 1,
    lastMessageAt: draft.updatedAt,
    snoozedUntil: null,
    highestPhishingRiskScore: 0,
    phishingVerdict: 'SAFE',
    messages: [],
  };
}

function replySubject(subject: string): string {
  return /^re:/i.test(subject) ? subject : `Re: ${subject || '(no subject)'}`;
}

/** Newest draft linked to a conversation, by threadId or as a reply to one of its messages. */
function findThreadDraft(items: MailDraft[], thread: MailThreadSummary): MailDraft | null {
  const messageIds = new Set(thread.messages.map((message) => message.messageId).filter(Boolean));
  const matches = items.filter(
    (draft) =>
      (draft.threadId && draft.threadId === thread.threadId) ||
      (draft.inReplyTo && messageIds.has(draft.inReplyTo)),
  );
  if (matches.length === 0) return null;
  return [...matches].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0] ?? null;
}

/**
 * Who a reply goes to. Replying to your own sent message addresses its original
 * recipients (so a reply from Sent never lands back in your inbox); otherwise the
 * sender's Reply-To wins over From.
 */
function replyRecipients(
  last: { from: { address: string }; to: { address: string }[]; replyTo?: { address: string }[] },
  ownAddresses: Set<string>,
): string[] {
  const norm = (value: string) => value.trim().toLowerCase();
  const fromSelf = ownAddresses.has(norm(last.from.address));
  if (fromSelf) {
    const others = last.to.map((entry) => entry.address).filter((address) => address && !ownAddresses.has(norm(address)));
    if (others.length > 0) return Array.from(new Set(others));
  }
  const replyTo = (last.replyTo ?? []).map((entry) => entry.address).filter(Boolean);
  return replyTo.length > 0 ? replyTo : [last.from.address];
}

export default function MailApp() {
  // Data effects run only while a server-validated session exists.
  const [identityReady, setIdentityReady] = useState(false);
  const [authState, setAuthState] = useState<'checking' | 'anon' | 'authed'>('checking');
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [owner, setOwner] = useState('');
  const [userName, setUserName] = useState('');
  const [userHandle, setUserHandle] = useState('');
  const [userEmail, setUserEmail] = useState('');
  const [view, setViewState] = useState<View>('mail');
  const [topSearch, setTopSearch] = useState('');
  // Text typed into the phone search pill for Calendar, People or Files. Mail keeps its own applied query.
  const [moduleQuery, setModuleQuery] = useState<ModuleQuery | null>(null);
  // Item picked in the suite search; the destination module opens it, then clears it.
  const [suiteTarget, setSuiteTarget] = useState<SuiteTarget | null>(null);

  // The active suite module mirrors location.hash (#mail, #calendar, #people, #files).
  const setView = useCallback((next: View) => {
    setViewState(next);
    if (typeof window !== 'undefined' && moduleFromHash() !== next) {
      window.history.replaceState(null, '', `#${next}`);
    }
  }, []);

  useEffect(() => {
    setViewState(moduleFromHash());
    const onHash = () => setViewState(moduleFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Each module starts unfiltered: text typed for another module is dropped when the view changes.
  useEffect(() => {
    setModuleQuery((current) => dropStaleQuery(current, view));
  }, [view]);

  const [folderKey, setFolderKey] = useState<FolderKey>('INBOX');
  const [category, setCategory] = useState<MailCategory | ''>('');
  const [focus, setFocus] = useState<FocusFilter>('');
  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [workspaceRefreshNonce, setWorkspaceRefreshNonce] = useState(0);
  const [listFilters, setListFilters] = useState<ListFilters>(EMPTY_LIST_FILTERS);
  const [pageOffset, setPageOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [activeLabelId, setActiveLabelId] = useState<string | null>(null);
  const [activeViewId, setActiveViewId] = useState<string | null>(null);

  const [labels, setLabels] = useState<Label[]>([]);
  const [views, setViews] = useState<MailView[]>([]);
  const [prefs, setPrefs] = useState<MailPrefs | null>(null);
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [density, setDensityState] = useState<MailDensity>('comfortable');
  const [readingPane, setReadingPaneState] = useState<ReadingPanePosition>('right');
  const [collapsedLabels, setCollapsedLabels] = useState<Set<string>>(() => new Set());
  const [labelMenu, setLabelMenu] = useState<{ labelId: string; x: number; y: number } | null>(null);
  const [labelsOpen, setLabelsOpen] = useState(true);
  const [viewsOpen, setViewsOpen] = useState(true);
  const [dialog, setDialog] = useState<MailDialog>(null);

  const [threads, setThreads] = useState<MailThread[]>([]);
  const [drafts, setDrafts] = useState<MailDraft[]>([]);
  const [focusCounts, setFocusCounts] = useState<FocusCounts | undefined>(undefined);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [thread, setThread] = useState<MailThreadSummary | null>(null);
  const [threadDraft, setThreadDraft] = useState<MailDraft | null>(null);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadError, setThreadError] = useState<string | null>(null);
  const [readerOpen, setReaderOpen] = useState(false);

  const [accounts, setAccounts] = useState<MailAccount[]>([]);
  const [activeAccountId, setActiveAccount] = useState<string | undefined>(undefined);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [navDrawerOpen, setNavDrawerOpen] = useState(false);
  // Below 1024px the folder pane is a modal sheet: it traps Tab, closes on Escape and returns focus to the opener.
  const navRef = useRef<HTMLElement | null>(null);
  const drawerModal = useDrawerModal();
  const drawerDialog = navDrawerOpen && drawerModal;
  useDialogFocus(navRef, () => setNavDrawerOpen(false), '.nav-item', drawerDialog);
  useEffect(() => {
    // Growing past the breakpoint turns the sheet back into the page's folder column.
    if (!drawerModal) setNavDrawerOpen(false);
  }, [drawerModal]);
  const [connectOpen, setConnectOpen] = useState(false);

  const [counts, setCounts] = useState<{ inboxUnread: number; flagged: number }>({ inboxUnread: 0, flagged: 0 });

  const [composeOpen, setComposeOpen] = useState(false);
  const [composePrefill, setComposePrefill] = useState<ComposePrefill | null>(null);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [paletteIndex, setPaletteIndex] = useState(0);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialPage, setSettingsInitialPage] = useState<SettingsPage | undefined>(undefined);
  const [quantyOpen, setQuantyOpen] = useState(false);
  const [appsOpen, setAppsOpen] = useState(false);
  const dockable = useDockLayout();
  const docked = quantyOpen && dockable;
  const suppressed = chromeSuppressed({
    navDrawerOpen,
    accountMenuOpen,
    switcherOpen,
    composeOpen,
    settingsOpen,
    quantyOverlayOpen: quantyOpen && !docked,
    appsOpen,
    paletteOpen,
    connectOpen,
    dialogOpen: Boolean(dialog),
  });
  // One atomic record for the reported hide, the forced-reveal epoch and the open-suppressor flag.
  // Transitions are pure helpers in scroll-chrome.ts, so opening and closing a sheet can never leave a
  // stale hide or bump the epoch twice for one close.
  const [chrome, setChrome] = useState<ChromeVisibilityState>(() => createChromeVisibilityState(suppressed));
  if (chrome.suppressed !== suppressed) {
    setChrome(syncChromeSuppression(chrome, suppressed));
  }
  const chromeEpoch = chrome.epoch;
  const chromeAttr = chromeAttribute(chrome.hidden, suppressed);
  // Safety net: hidden chrome must always have a scroller that can bring it back. Opening a detail
  // pane that does not overflow, or any scroller that unmounts, would otherwise strand it hidden.
  const lastScrollerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const remember = (event: Event) => {
      const el = event.target;
      // Only a pane-sized scroller can bring the chrome back; ignore dropdowns and nested boxes.
      if (el instanceof HTMLElement && el.clientHeight >= 200) lastScrollerRef.current = el;
    };
    document.addEventListener('scroll', remember, true);
    return () => document.removeEventListener('scroll', remember, true);
  }, []);
  const forceShowChrome = useCallback(() => {
    setChrome(forceChromeShown);
  }, []);
  useEffect(() => {
    if (!chrome.hidden) return;
    const timer = window.setInterval(() => {
      if (isChromeStale(lastScrollerRef.current, true)) setChrome(forceChromeShown);
    }, 400);
    return () => window.clearInterval(timer);
  }, [chrome.hidden]);

  const openSettings = useCallback((initial?: SettingsPage) => {
    setSettingsInitialPage(initial);
    setSettingsOpen(true);
  }, []);

  useEffect(() => {
    // Any force-show path uses the same idempotent transition: report, plain re-render and repeated
    // force-show are identity no-ops, so a controller is never reset mid-scroll.
    forceShowChrome();
  }, [view, folderKey, readerOpen, selectedId, forceShowChrome]);

  const reportChrome = useCallback((hidden: boolean) => {
    // A hide event while keyboard-visible focus sits on a phone chrome control keeps that focused
    // button visible and bumps the epoch so the controller rebases. Pointer focus never holds.
    // Read the live DOM once here, at event time, not inside React's replayable updater.
    const holdFocus = hidden && keyboardChromeFocusHoldsVisible(document.activeElement);
    setChrome((current) => reportChromeHiddenWithFocus(current, hidden, holdFocus));
  }, []);
  const handleSuiteChromeHidden = useCallback(
    (hidden: boolean) => {
      if (view !== 'mail') reportChrome(hidden);
    },
    [reportChrome, view],
  );
  const handleListChromeHidden = useCallback(
    (hidden: boolean) => {
      if (view === 'mail' && !readerOpen) reportChrome(hidden);
    },
    [readerOpen, reportChrome, view],
  );
  const handleReaderChromeHidden = useCallback(
    (hidden: boolean) => {
      if (view === 'mail' && readerOpen) reportChrome(hidden);
    },
    [readerOpen, reportChrome, view],
  );

  // Browser Back / a #module link changes the app behind the modal; close Settings so it doesn't linger over it.
  useEffect(() => {
    const onHash = () => setSettingsOpen(false);
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastsRef = useRef<Toast[]>([]);
  const toastSeq = useRef(0);
  const listSeq = useRef(0);
  const countsSeq = useRef(0);
  const loadedScopeRef = useRef<string | null>(null);
  const loadListRef = useRef<() => Promise<boolean>>(async () => false);
  const refreshGate = useRef(createRefreshGate());
  const accountInitRef = useRef(false);
  const activeAccountRef = useRef<string | undefined>(undefined);
  const oauthReturnHandled = useRef(false);
  // Bumped on every thread open; a response from an older open is ignored.
  const threadSeq = useRef(0);
  const toastTimers = useRef(new Map<number, number>());

  useEffect(() => {
    const timers = toastTimers.current;
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
    };
  }, []);

  const commitToasts = useCallback((next: Toast[]) => {
    toastsRef.current = next;
    setToasts(next);
  }, []);

  const clearToastTimer = useCallback((id: number) => {
    const timer = toastTimers.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimers.current.delete(id);
    }
  }, []);

  const dismissToast = useCallback(
    (id: number) => {
      clearToastTimer(id);
      commitToasts(toastsRef.current.filter((toast) => toast.id !== id));
    },
    [clearToastTimer, commitToasts],
  );

  const notify = useCallback(
    (message: string, kind: NotifyKind = 'info', action?: ToastAction, ttlMs = 3800) => {
      const arm = (id: number) => {
        clearToastTimer(id);
        toastTimers.current.set(id, window.setTimeout(() => dismissToast(id), ttlMs));
      };
      // The same plain message shown again extends the visible toast instead of stacking a copy.
      const duplicate = action
        ? undefined
        : toastsRef.current.find((toast) => !toast.action && toast.kind === kind && toast.message === message);
      if (duplicate) {
        arm(duplicate.id);
        return;
      }
      toastSeq.current += 1;
      const id = toastSeq.current;
      const kept = toastsRef.current.slice(-2);
      for (const toast of toastsRef.current) if (!kept.includes(toast)) clearToastTimer(toast.id);
      commitToasts([...kept, { id, message, kind, action }]);
      arm(id);
    },
    [clearToastTimer, commitToasts, dismissToast],
  );

  const resetMailboxState = useCallback(() => {
    setIdentityReady(false);
    setOwner('');
    setUserName('');
    setUserHandle('');
    setUserEmail('');
    setAccounts([]);
    setActiveAccount(undefined);
    setThreads([]);
    setDrafts([]);
    setFocusCounts(undefined);
    setThreadDraft(null);
    setLabels([]);
    setViews([]);
    refreshGate.current.invalidate();
    loadedScopeRef.current = null;
    accountInitRef.current = false;
    listSeq.current += 1;
    countsSeq.current += 1;
    setListLoading(false);
    setListError(null);
    threadSeq.current += 1;
    setSelectedId(null);
    setThread(null);
    setThreadError(null);
    setThreadLoading(false);
    setReaderOpen(false);
    setAccountMenuOpen(false);
    setSettingsOpen(false);
    setComposeOpen(false);
    setConnectOpen(false);
    setCounts({ inboxUnread: 0, flagged: 0 });
  }, []);

  // Sign-in gate. A stored token is trusted only after /v1/auth/me accepts it;
  // without one the user sees AuthFlow and no mailbox request is made.
  useEffect(() => {
    let cancelled = false;
    const identity = hydrateIdentity();
    // "Create account" from Quant ID shows sign-up even when an account is already signed in here.
    if (!identity.sessionToken || quantIdContinueUrl(window.location.search)) {
      setAuthState('anon');
      return;
    }
    getMe()
      .then(({ user }) => {
        if (cancelled) return;
        if (!user) {
          setAuthNotice('Your session ended. Sign in again.');
          setAuthState('anon');
          return;
        }
        const raw = user as typeof user & { displayName?: string };
        const nextOwner = user.id || user.handle || identity.ownerId;
        const nextHandle = user.handle || '';
        const nextEmail = user.email || (nextHandle ? `${nextHandle}@quantmail.in` : '');
        setOwnerId(nextOwner);
        setOwner(nextOwner);
        setUserHandle(nextHandle);
        setUserEmail(nextEmail);
        setUserName(raw.displayName || user.name || user.handle);
        setActiveAccount(identity.accountId);
        setAuthState('authed');
        setIdentityReady(true);
      })
      .catch(() => {
        if (cancelled) return;
        // Network or server error: keep the stored session and let the mailbox show its own errors.
        setOwner(identity.ownerId);
        setActiveAccount(identity.accountId);
        setAuthState('authed');
        setIdentityReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onUnauthorized = () => {
      resetMailboxState();
      setAuthNotice('Your session ended. Sign in again.');
      setAuthState('anon');
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, [resetMailboxState]);

  activeAccountRef.current = activeAccountId;

  const refreshAccounts = useCallback(async (): Promise<MailAccount[] | null> => {
    const requestOwner = getOwnerId();
    try {
      const list = await listAccounts();
      // A response for a signed-out or switched user must not repopulate this session.
      if (getOwnerId() !== requestOwner) return null;
      setAccounts(list);
      const active = activeAccountRef.current;
      if (active && !list.some((entry) => entry.accountId === active)) {
        setActiveAccount(undefined);
        setActiveAccountId(undefined);
      } else if (!accountInitRef.current) {
        // Pick the first mailbox once per session; later refreshes never undo a deliberate "All inboxes".
        const first = list[0];
        if (!active && !getActiveAccountId() && first) {
          setActiveAccount(first.accountId);
          setActiveAccountId(first.accountId);
        }
      }
      accountInitRef.current = true;
      return list;
    } catch {
      // Keep the last known accounts; clearing them would also hide the account switcher.
      return null;
    }
  }, []);

  const refreshCounts = useCallback(async () => {
    const seq = ++countsSeq.current;
    const requestOwner = getOwnerId();
    try {
      const [unread, flagged] = await Promise.all([
        searchThreadsWithCounts({ folder: 'INBOX', unread: true, limit: 1 }),
        searchThreadsWithCounts({ folder: 'INBOX', flaggedOnly: true, limit: 1 }),
      ]);
      if (seq !== countsSeq.current || getOwnerId() !== requestOwner) return;
      if (unread.total !== undefined && flagged.total !== undefined) {
        setCounts({ inboxUnread: unread.total, flagged: flagged.total });
        return;
      }
      const inbox = await listThreads({ folder: 'INBOX' });
      if (seq !== countsSeq.current || getOwnerId() !== requestOwner) return;
      setCounts({
        inboxUnread: inbox.filter((item) => item.unread).length,
        flagged: inbox.filter((item) => item.flagged).length,
      });
    } catch {
      setCounts((current) => current);
    }
  }, []);

  useEffect(() => {
    if (!identityReady) return;
    void refreshAccounts();
    void refreshCounts();
  }, [identityReady, refreshAccounts, refreshCounts, owner]);

  // Desktop shell only. These are no-ops in a browser (desktop-bridge checks __TAURI_INTERNALS__).
  useEffect(
    () =>
      onDeepLink((raw) => {
        const link = parseAccountDeepLink(raw);
        if (!link) return;
        if (link.status === 'connected' && link.accountId) {
          void refreshAccounts();
          setActiveAccount(link.accountId);
        } else if (link.status === 'error') {
          notify(`Could not connect ${link.provider}: ${link.code ?? 'unknown error'}`, 'error');
        }
      }),
    [notify, refreshAccounts],
  );

  useEffect(() => {
    void setUnreadBadge(counts.inboxUnread);
  }, [counts.inboxUnread]);



  const refreshLabels = useCallback(async () => {
    try {
      setLabels(await listLabels());
    } catch {
      setLabels([]);
    }
  }, []);

  const refreshViews = useCallback(async () => {
    try {
      setViews(await listViews());
    } catch {
      setViews([]);
    }
  }, []);

  useEffect(() => {
    if (!identityReady) return;
    void refreshLabels();
    void refreshViews();
    getPrefs()
      .then((loaded) => {
        setPrefs(loaded);
        setSidebarHidden(Boolean(loaded.sidebarHidden));
        if (loaded.density) setDensityState(loaded.density);
        if (loaded.readingPane) setReadingPaneState(loaded.readingPane);
      })
      .catch(() => setPrefs(null));
  }, [identityReady, owner, refreshLabels, refreshViews]);

  // Local view cache so density / reading pane apply before prefs load.
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(VIEW_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { density?: string; readingPane?: string };
      if (parsed.density && (DENSITY_ORDER as readonly string[]).includes(parsed.density)) {
        setDensityState(parsed.density as MailDensity);
      }
      if (parsed.readingPane === 'right' || parsed.readingPane === 'bottom' || parsed.readingPane === 'off') {
        setReadingPaneState(parsed.readingPane);
      }
    } catch {
      /* ignore malformed cache */
    }
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(VIEW_STORAGE_KEY, JSON.stringify({ density, readingPane }));
    } catch {
      /* storage unavailable */
    }
  }, [density, readingPane]);

  const saveViewPref = useCallback(
    (patch: Partial<Pick<MailPrefs, 'density' | 'readingPane'>>) => {
      putPrefs(patch)
        .then((saved) => setPrefs(saved))
        .catch((cause: unknown) => notify(apiErrorMessage(cause, 'Save view preference'), 'error'));
    },
    [notify],
  );

  const changeDensity = useCallback(
    (next: MailDensity) => {
      setDensityState(next);
      saveViewPref({ density: next });
    },
    [saveViewPref],
  );

  const changeReadingPane = useCallback(
    (next: ReadingPanePosition) => {
      setReadingPaneState(next);
      saveViewPref({ readingPane: next });
    },
    [saveViewPref],
  );

  const toggleSidebar = useCallback(() => {
    const next = !sidebarHidden;
    setSidebarHidden(next);
    // Server merges partial prefs, so send only the changed key.
    putPrefs({ sidebarHidden: next })
      .then((saved) => setPrefs(saved))
      .catch((cause: unknown) => notify(apiErrorMessage(cause, 'Save sidebar preference'), 'error'));
  }, [notify, sidebarHidden]);

  const hoverActions = useMemo(() => resolveHoverActions(prefs), [prefs]);
  const shortcutsOn = useMemo(() => shortcutsEnabled(prefs), [prefs]);
  const activeView = useMemo(() => views.find((entry) => entry.id === activeViewId) ?? null, [activeViewId, views]);
  const activeLabel = useMemo(() => labels.find((entry) => entry.id === activeLabelId) ?? null, [activeLabelId, labels]);

  // Reset to the first page whenever the query shape changes.
  useEffect(() => {
    setPageOffset(0);
  }, [activeAccountId, activeLabelId, activeViewId, category, focus, folderKey, listFilters, query]);

  const folder = useMemo(() => FOLDERS.find((item) => item.key === folderKey) ?? FOLDERS[0], [folderKey]);
  const flaggedOnly = folderKey === 'FLAGGED';
  // Server default for prefs.search.defaultScope is 'all'; only an explicit 'current' keeps search in the folder.
  const searchScopeAll = prefs?.search?.defaultScope !== 'current';
  const searchIncludeDeleted = prefs?.search?.includeDeleted === true;
  // Searching from inside Trash or Spam keeps looking there, like Outlook.
  const searchingEverywhere =
    searchScopeAll &&
    Boolean(query.trim()) &&
    !activeLabelId &&
    !activeView &&
    folderKey !== 'TRASH' &&
    folderKey !== 'SPAM' &&
    folderKey !== 'DRAFTS';

  const loadedIdentityRef = useRef<string | null>(null);
  const listScope = [owner, activeAccountId ?? '', folderKey, activeLabelId ?? '', activeViewId ?? '', category, focus, query, pageOffset, JSON.stringify(listFilters), searchIncludeDeleted ? 1 : 0].join('|');

  /**
   * One awaitable loader for the visible list. It keeps the rows already on screen when the same
   * scope is refreshed (or fails), and drops them when the owner or account changes so one
   * mailbox can never show another's mail.
   */
  const loadList = useCallback(async (): Promise<boolean> => {
    if (!identityReady) return false;
    const seq = ++listSeq.current;
    const identity = `${owner}|${activeAccountId ?? ''}`;
    const sameIdentity = loadedIdentityRef.current === identity;
    setListLoading(true);
    setListError(null);
    if (!sameIdentity) {
      setThreads([]);
      setDrafts([]);
      setHasMore(false);
      setFocusCounts(undefined);
    }
    try {
      if (folderKey === 'DRAFTS') {
        const items = await listDrafts();
        if (seq !== listSeq.current) return false;
        setDrafts(activeAccountId ? items.filter((item) => !item.accountId || item.accountId === activeAccountId) : items);
        setThreads([]);
        setFocusCounts(undefined);
      } else {
        const viewFilters: ThreadFilters = activeView?.filters ?? {};
        const labelFilter = activeLabelId ?? (listFilters.label || viewFilters.label || undefined);
        const scoped = Boolean(activeLabelId || activeView);
        // A typed query searches every folder unless the user chose "Current folder" in Settings > Search.
        const searchEverywhere = searchingEverywhere;
        const page = await searchThreadsPage({
          ...viewFilters,
          folder: scoped ? viewFilters.folder : searchEverywhere ? undefined : folderToFolder(folderKey),
          // All-folder search skips Trash and Spam unless Settings > Search > Include deleted items is on.
          excludeFolders: searchEverywhere && !searchIncludeDeleted ? ['TRASH', 'SPAM'] : undefined,
          focus: (focus || viewFilters.focus) || undefined,
          category: (category || viewFilters.category) || undefined,
          q: query || viewFilters.q,
          flaggedOnly: Boolean(listFilters.flagged) || (scoped ? viewFilters.flaggedOnly : flaggedOnly),
          label: labelFilter,
          from: listFilters.from || viewFilters.from,
          unread: listFilters.unread || viewFilters.unread,
          hasAttachment: listFilters.hasAttachment || viewFilters.hasAttachment,
          pinned: Boolean(listFilters.pinned) || viewFilters.pinned,
          mentions: Boolean(listFilters.mentions) || viewFilters.mentions,
          accountId: activeAccountId,
          limit: PAGE_SIZE,
          offset: pageOffset,
        });
        if (seq !== listSeq.current) return false;
        setThreads(page.threads);
        setHasMore(page.hasMore);
        setFocusCounts(page.focusCounts);
        setDrafts([]);
      }
      loadedIdentityRef.current = identity;
      loadedScopeRef.current = listScope;
      return true;
    } catch (cause) {
      if (seq !== listSeq.current) return false;
      setListError(apiErrorMessage(cause, folderKey === 'DRAFTS' ? 'Load drafts' : 'Load threads'));
      // A failed refresh of what is already shown keeps those rows; a different scope shows none.
      if (loadedScopeRef.current !== listScope) {
        setThreads([]);
        setDrafts([]);
        setHasMore(false);
        setFocusCounts(undefined);
      }
      return false;
    } finally {
      if (seq === listSeq.current) setListLoading(false);
    }
  }, [
    activeAccountId,
    activeLabelId,
    activeView,
    category,
    flaggedOnly,
    focus,
    folderKey,
    identityReady,
    listFilters,
    listScope,
    owner,
    pageOffset,
    query,
    searchIncludeDeleted,
    searchingEverywhere,
  ]);
  loadListRef.current = loadList;

  useEffect(() => {
    // Leaving this scope also drops a refresh that is still running for it.
    refreshGate.current.invalidate();
    void loadList();
  }, [loadList]);

  const displayThreads = useMemo(
    () => (folderKey === 'DRAFTS' ? drafts.map(draftToThread) : threads),
    [drafts, folderKey, threads],
  );

  /** Silent reload after an edit (archive, flag, send). It never syncs a provider or shows a success toast. */
  const reloadAll = useCallback(() => {
    void loadListRef.current();
    void refreshCounts();
    void refreshAccounts();
  }, [refreshAccounts, refreshCounts]);

  const refreshJobs = useRef(0);
  /** Explicit Refresh: syncs the one selected linked mailbox (never "All" or the QuantMail mailbox), then reloads. */
  const refreshMailbox = useCallback((): Promise<void> => {
    const selected = accounts.find((entry) => entry.accountId === activeAccountId);
    const linked = selected && selected.provider !== 'QUANT_MOX' ? selected : undefined;
    const scope = `${owner}|${activeAccountId ?? ''}|${linked ? 'sync' : 'list'}`;
    return refreshGate.current.run(scope, async (isCurrent) => {
      refreshJobs.current += 1;
      setRefreshing(true);
      try {
        let summary: ReturnType<typeof syncNotice> | null = null;
        let failure: string | null = null;
        if (linked && needsReconnect(linked)) {
          failure = 'Reconnect this mailbox in Settings → Accounts.';
        } else if (linked) {
          try {
            summary = syncNotice(await syncAccount(linked.accountId));
          } catch (cause) {
            failure = syncFailure(cause);
          }
        }
        if (!isCurrent()) return;
        const [listed] = await Promise.all([loadListRef.current(), refreshCounts(), refreshAccounts()]);
        if (!isCurrent()) return;
        if (failure) notify(failure, 'error');
        else if (!listed) notify('Could not refresh this list.', 'error');
        else notify(summary ?? 'Inbox refreshed.', 'ok');
      } finally {
        refreshJobs.current -= 1;
        if (refreshJobs.current === 0) setRefreshing(false);
      }
    });
  }, [accounts, activeAccountId, notify, owner, refreshAccounts, refreshCounts]);

  const handleAuthenticated = useCallback(
    (session: AuthSession) => {
      // Came from Quant ID: go back to the app's sign-in instead of opening the mailbox.
      const quantIdReturn = quantIdContinueUrl(window.location.search);
      if (quantIdReturn) {
        window.location.replace(quantIdReturn);
        return;
      }
      const newOwner = session.user.id || session.user.handle;
      const nextHandle = session.user.handle || '';
      const nextEmail = session.user.email || (nextHandle ? `${nextHandle}@quantmail.in` : '');
      setOwner(newOwner);
      setOwnerId(newOwner);
      setUserHandle(nextHandle);
      setUserEmail(nextEmail);
      setUserName(
        (session.user as AuthSession['user'] & { displayName?: string }).displayName?.trim() ||
          session.user.name?.trim() ||
          session.user.handle ||
          '',
      );
      if (session.account) {
        setActiveAccount(session.account.accountId);
        setActiveAccountId(session.account.accountId);
      }
      setAuthNotice(null);
      setAuthState('authed');
      setIdentityReady(true);
      notify(`Signed in as ${session.account?.email || session.user.name}`, 'ok');
      reloadAll();
    },
    [notify, reloadAll],
  );

  const signOut = useCallback(async () => {
    await logout();
    resetMailboxState();
    setAuthNotice(null);
    setAuthState('anon');
  }, [resetMailboxState]);

  const openThread = useCallback(
    async (item: MailThreadSummary) => {
      if (folderKey === 'DRAFTS') {
        const draft = drafts.find((entry) => entry.draftId === item.threadId);
        if (draft) {
          setComposePrefill({
            accountId: draft.accountId,
            from: draft.from || accounts.find((entry) => entry.accountId === draft.accountId)?.email,
            to: draft.to,
            cc: draft.cc,
            bcc: draft.bcc,
            subject: draft.subject,
            body: draft.body,
            draftId: draft.draftId,
            inReplyTo: draft.inReplyTo,
            references: draft.references,
            threadId: draft.threadId,
            attachments: (draft.attachments ?? []).map((attachment) => ({
              filename: attachment.filename,
              contentType: attachment.contentType,
              sizeBytes: attachment.sizeBytes,
              contentBase64: attachment.contentBase64 ?? '',
            })),
          });
          setComposeOpen(true);
        }
        return;
      }

      const seq = ++threadSeq.current;
      setSelectedId(item.threadId);
      setReaderOpen(true);
      setThread(null);
      setThreadDraft(null);
      setThreadLoading(true);
      setThreadError(null);
      let loaded: MailThreadSummary | null;
      try {
        loaded = await getThread(item.threadId);
      } catch (cause) {
        if (seq === threadSeq.current) {
          setThreadError(apiErrorMessage(cause, 'Load conversation'));
          setThreadLoading(false);
        }
        return;
      }
      if (seq !== threadSeq.current) return;
      const loadedThread = loaded;
      setThread(loadedThread);
      setThreadLoading(false);
      void listDrafts()
        .then((items) => {
          if (seq === threadSeq.current && loadedThread) setThreadDraft(findThreadDraft(items, loadedThread));
        })
        .catch(() => {
          // Draft lookup is best effort; the thread still renders without an inline draft.
        });
      if (!item.unread) return;
      // Marking read is best effort: a failure must not hide a thread that loaded fine.
      try {
        await patchThreadState(item.threadId, { unread: false });
      } catch {
        return;
      }
      setThreads((current) =>
        current.map((entry) => (entry.threadId === item.threadId ? { ...entry, unread: false } : entry)),
      );
      if (seq === threadSeq.current) {
        setThread((current) =>
          current && current.threadId === item.threadId ? { ...current, unread: false } : current,
        );
      }
      void refreshCounts();
    },
    [drafts, folderKey, refreshCounts],
  );

  const openThreadById = useCallback(
    async (threadId: string) => {
      const match = threads.find((entry) => entry.threadId === threadId);
      if (match) {
        await openThread(match);
        return;
      }
      const seq = ++threadSeq.current;
      setSelectedId(threadId);
      setReaderOpen(true);
      setThread(null);
      setThreadDraft(null);
      setThreadLoading(true);
      setThreadError(null);
      try {
        const loaded = await getThread(threadId);
        if (seq === threadSeq.current) {
          setThread(loaded);
          if (loaded) {
            const loadedThread: MailThreadSummary = loaded;
            void listDrafts()
              .then((items) => {
                if (seq === threadSeq.current) setThreadDraft(findThreadDraft(items, loadedThread));
              })
              .catch(() => {
                // Draft lookup is best effort; the thread still renders without an inline draft.
              });
          }
        }
      } catch (cause) {
        if (seq === threadSeq.current) setThreadError(apiErrorMessage(cause, 'Load conversation'));
      } finally {
        if (seq === threadSeq.current) setThreadLoading(false);
      }
    },
    [threads, openThread],
  );

  const closeReader = useCallback(() => {
    threadSeq.current += 1;
    setReaderOpen(false);
    setSelectedId(null);
    setThread(null);
    setThreadDraft(null);
    setThreadLoading(false);
  }, []);

  const refreshThread = useCallback(async () => {
    if (!selectedId) return;
    const seq = threadSeq.current;
    try {
      const loaded = await getThread(selectedId);
      if (seq === threadSeq.current) setThread(loaded);
    } catch {
      // Keep showing the copy already on screen; the next open retries.
    }
  }, [selectedId]);

  // Guards reader actions against double clicks while a request is in flight.
  const mutatingRef = useRef(false);

  const mutateThread = useCallback(
    async (patch: { unread?: boolean; flagged?: boolean; pinned?: boolean; folder?: MailFolder }, message: string) => {
      if (!thread || mutatingRef.current) return;
      mutatingRef.current = true;
      const threadId = thread.threadId;
      const previousFolder = thread.folder;
      try {
        const { folder: nextFolder, ...state } = patch;
        let target: MoveFolder | null = null;
        if (nextFolder) {
          target = moveTargetFor(nextFolder);
          await moveThread(threadId, target);
        }
        if (state.unread !== undefined || state.flagged !== undefined || state.pinned !== undefined) {
          await patchThreadState(threadId, state);
        }
        const undoFolder = undoFolderFor(previousFolder, target);
        notify(
          message,
          'ok',
          undoFolder
            ? {
                label: 'Undo',
                run: async () => {
                  try {
                    await moveThread(threadId, undoFolder);
                    notify('Move undone', 'ok');
                    reloadAll();
                  } catch (cause) {
                    notify(apiErrorMessage(cause, 'Undo'), 'error');
                  }
                },
              }
            : undefined,
          undoFolder ? 6000 : undefined,
        );
        if (nextFolder) {
          threadSeq.current += 1;
          setSelectedId(null);
          setThread(null);
          setThreadDraft(null);
          setReaderOpen(false);
        } else {
          await refreshThread();
        }
        reloadAll();
      } catch (cause) {
        notify(apiErrorMessage(cause, message), 'error');
      } finally {
        mutatingRef.current = false;
      }
    },
    [notify, reloadAll, refreshThread, thread],
  );

  const archiveCurrent = useCallback(() => {
    void mutateThread({ folder: 'ARCHIVE' }, 'Archived');
  }, [mutateThread]);

  // A thread already in Trash is deleted for good, after confirmation.
  const [purgeTarget, setPurgeTarget] = useState<string | null>(null);

  const deleteCurrent = useCallback(() => {
    if (thread?.folder === 'TRASH') {
      setPurgeTarget(thread.threadId);
      return;
    }
    void mutateThread({ folder: 'TRASH' }, 'Moved to Trash');
  }, [mutateThread, thread]);

  const purgeConfirmed = useCallback(async () => {
    const threadId = purgeTarget;
    if (!threadId || mutatingRef.current) return;
    mutatingRef.current = true;
    try {
      await deleteThreadPermanently(threadId);
      notify('Deleted permanently', 'ok');
      threadSeq.current += 1;
      setSelectedId(null);
      setThread(null);
      setThreadDraft(null);
      setReaderOpen(false);
      reloadAll();
    } catch (cause) {
      notify(apiErrorMessage(cause, 'Delete'), 'error');
    } finally {
      mutatingRef.current = false;
      setPurgeTarget(null);
    }
  }, [notify, purgeTarget, reloadAll]);

  const [emptyTarget, setEmptyTarget] = useState<'TRASH' | 'SPAM' | null>(null);

  const emptyConfirmed = useCallback(async () => {
    const target = emptyTarget;
    if (!target || mutatingRef.current) return;
    mutatingRef.current = true;
    try {
      const deleted = await emptyFolder(target);
      notify(
        `${target === 'TRASH' ? 'Trash' : 'Spam'} emptied${deleted ? ` (${deleted} deleted)` : ''}`,
        'ok',
      );
      threadSeq.current += 1;
      setSelectedId(null);
      setThread(null);
      setThreadDraft(null);
      setReaderOpen(false);
      reloadAll();
    } catch (cause) {
      notify(apiErrorMessage(cause, 'Empty folder'), 'error');
    } finally {
      mutatingRef.current = false;
      setEmptyTarget(null);
    }
  }, [emptyTarget, notify, reloadAll]);

  const snoozeCurrent = useCallback(
    async (minutes: number) => {
      if (!thread) return;
      const until =
        minutes < 0
          ? (() => {
              const date = new Date();
              date.setDate(date.getDate() + 1);
              date.setHours(9, 0, 0, 0);
              return date;
            })()
          : new Date(Date.now() + minutes * 60_000);
      try {
        await snoozeThreadUntil(thread.threadId, until.toISOString());
        notify(`Snoozed until ${until.toLocaleString()}`, 'ok');
        setSelectedId(null);
        setThread(null);
        setThreadDraft(null);
        setReaderOpen(false);
        reloadAll();
      } catch (cause) {
        notify(apiErrorMessage(cause, 'Snooze'), 'error');
      }
    },
    [notify, reloadAll, thread],
  );

  const changeCategory = useCallback(
    async (next: MailCategory) => {
      if (!thread) return;
      try {
        await reassignCategory(thread.threadId, next, true);
        notify(`Smart Inbox trained: ${next.toLowerCase()}`, 'ok');
        await refreshThread();
        reloadAll();
      } catch (cause) {
        notify(apiErrorMessage(cause, 'Category update'), 'error');
      }
    },
    [notify, reloadAll, refreshThread, thread],
  );

  const ownAddresses = useMemo(
    () => new Set(accounts.map((account) => (account.email || '').trim().toLowerCase()).filter(Boolean)),
    [accounts],
  );

  const replyPayload = useCallback(
    (body: string) => {
      if (!thread) return null;
      const last = thread.messages[thread.messages.length - 1];
      if (!last) return null;
      const references = [...last.references, last.messageId];
      return {
        accountId: thread.accountIds[0],
        from: accounts.find((account) => account.accountId === thread.accountIds[0])?.email,
        to: replyRecipients(last, ownAddresses),
        subject: replySubject(thread.subject),
        body,
        inReplyTo: last.messageId,
        references,
      };
    },
    [accounts, ownAddresses, thread],
  );

  const sendReply = useCallback(
    async (body: string) => {
      const payload = replyPayload(body);
      if (!payload) {
        notify('Nothing to reply to.', 'error');
        return;
      }
      try {
        await sendMail(payload);
        notify('Email sent', 'ok');
        await refreshThread();
        reloadAll();
      } catch (cause) {
        notify(cause instanceof Error ? cause.message : 'Reply failed', 'error');
      }
    },
    [notify, reloadAll, refreshThread, replyPayload],
  );

  const saveReplyDraft = useCallback(
    async (body: string) => {
      const payload = replyPayload(body);
      if (!payload || !thread) {
        notify('Nothing to save.', 'error');
        return;
      }
      const seq = threadSeq.current;
      try {
        const draft = await createDraft({ ...payload, threadId: thread.threadId });
        if (seq === threadSeq.current) setThreadDraft(draft);
        notify('Reply saved to Drafts.', 'ok');
        void refreshCounts();
      } catch (cause) {
        notify(cause instanceof Error ? cause.message : 'Draft save failed', 'error');
      }
    },
    [notify, refreshCounts, replyPayload, thread],
  );

  const sendThreadDraft = useCallback(
    async (draftId: string, body: string) => {
      const payload = replyPayload(body);
      if (!payload) {
        notify('Nothing to reply to.', 'error');
        return;
      }
      try {
        await sendMail({ ...payload, draftId });
        setThreadDraft((current) => (current?.draftId === draftId ? null : current));
        notify('Email sent', 'ok');
        await refreshThread();
        reloadAll();
      } catch (cause) {
        notify(cause instanceof Error ? cause.message : 'Reply failed', 'error');
      }
    },
    [notify, reloadAll, refreshThread, replyPayload],
  );

  const saveThreadDraft = useCallback(
    async (draftId: string, body: string) => {
      const payload = replyPayload(body);
      if (!payload) {
        notify('Nothing to save.', 'error');
        return;
      }
      try {
        const updated = await updateDraft(draftId, payload);
        setThreadDraft((current) => (current?.draftId === draftId ? updated : current));
        notify('Draft saved', 'ok');
        void refreshCounts();
      } catch (cause) {
        notify(apiErrorMessage(cause, 'Save draft'), 'error');
      }
    },
    [notify, refreshCounts, replyPayload],
  );

  const discardThreadDraft = useCallback(
    async (draftId: string) => {
      try {
        await deleteDraft(draftId);
        setThreadDraft((current) => (current?.draftId === draftId ? null : current));
        notify('Draft discarded', 'ok');
        void refreshCounts();
      } catch (cause) {
        notify(apiErrorMessage(cause, 'Discard draft'), 'error');
      }
    },
    [notify, refreshCounts],
  );

  const openCompose = useCallback((prefill: ComposePrefill | null = null) => {
    setComposePrefill(prefill);
    setComposeOpen(true);
  }, []);

  const focusSearch = useCallback(() => {
    setView('mail');
    window.setTimeout(() => {
      const top = document.getElementById('qm-top-search');
      const list = document.getElementById('mail-search');
      const visible = [top, list].find((node) => node && node.offsetParent !== null);
      if (visible) {
        visible.focus();
      } else if (window.matchMedia('(max-width: 767px)').matches) {
        window.dispatchEvent(new CustomEvent('qm:open-mobile-search'));
      } else {
        (top ?? list)?.focus();
      }
    }, 0);
  }, [setView]);

  // Shell search is mail-scoped: SuiteAppProps has no query input for the other modules yet.
  const submitTopSearch = useCallback(
    (value: string) => {
      setQuery(value);
      if (view !== 'mail') setView('mail');
    },
    [setView, view],
  );

  const handleMailQueryChange = useCallback((value: string) => {
    setQuery(value);
    setTopSearch(value);
  }, []);

  // The phone search pill applies typed text to whichever module is showing.
  const handlePillApply = useCallback(
    (value: string) => {
      if (view === 'mail') handleMailQueryChange(value);
      else setModuleQuery(nextModuleQuery(view, value));
    },
    [handleMailQueryChange, view],
  );

  const navigateModule = useCallback(
    (next: SuiteModule, options?: { query?: string; folder?: string; target?: SuiteTarget }) => {
      setView(next);
      setNavDrawerOpen(false);
      if (options?.target) {
        if (options.target.kind === 'mail') {
          setSuiteTarget(null);
          void openThreadById(options.target.threadId);
          return;
        }
        setSuiteTarget(options.target);
      } else {
        setSuiteTarget(null);
      }
      if (next === 'mail' && options?.folder) {
        setFolderKey(options.folder.toUpperCase() as FolderKey);
        setCategory('');
        setFocus('');
        setActiveLabelId(null);
        setActiveViewId(null);
        setSelectedId(null);
        setThread(null);
        setReaderOpen(false);
      }
      if (options?.query !== undefined && next === 'mail') {
        setQuery(options.query);
        setTopSearch(options.query);
      }
    },
    [openThreadById, setView],
  );

  const pickSearchResult = useCallback(
    (target: SuiteTarget) => {
      if (target.kind === 'mail') {
        setView('mail');
        setNavDrawerOpen(false);
        void openThreadById(target.threadId);
        return;
      }
      setSuiteTarget(target);
      setView(target.kind === 'event' ? 'calendar' : target.kind === 'person' ? 'people' : 'files');
      setNavDrawerOpen(false);
    },
    [openThreadById, setView],
  );

  const clearSuiteTarget = useCallback(() => setSuiteTarget(null), []);

  const toggleNavFromTopBar = useCallback(() => {
    if (view !== 'mail') {
      setView('mail');
      // The folder drawer only exists in the mail pane, so open it on the way there on phones and
      // tablets instead of dropping the tap. Desktop already shows the pane, so it just switches.
      if (!window.matchMedia('(min-width: 1024px)').matches) setNavDrawerOpen(true);
      return;
    }
    if (window.matchMedia('(min-width: 1024px)').matches) {
      toggleSidebar();
    } else {
      setNavDrawerOpen((open) => !open);
    }
  }, [setView, toggleSidebar, view]);

  // `target` is a message id; anything else (such as a click event) means the latest message.
  const openComposeReply = useCallback((target?: unknown) => {
    if (!thread) return;
    const last = pickActionMessage(thread.messages, typeof target === 'string' ? target : undefined);
    const replyAccountId = thread.accountIds[0];
    openCompose({
      accountId: replyAccountId,
      from: accounts.find((account) => account.accountId === replyAccountId)?.email,
      to: last ? replyRecipients(last, ownAddresses) : [],
      subject: replySubject(thread.subject),
      inReplyTo: last?.messageId,
      references: last ? [...last.references, last.messageId] : undefined,
      threadId: thread.threadId,
    });
  }, [accounts, openCompose, ownAddresses, thread]);

  const handleQuantyReply = useCallback(
    (threadId: string, body: string, attachments: NonNullable<ComposePrefill['attachments']>) => {
      if (!thread || thread.threadId !== threadId || (activeAccountId && !thread.accountIds.includes(activeAccountId))) {
        notify('Open the thread again before creating a reply.', 'error');
        return;
      }
      const last = thread.messages[thread.messages.length - 1];
      const replyAccountId = thread.accountIds[0];
      setQuantyOpen(false);
      openCompose({
        accountId: replyAccountId,
        from: accounts.find((account) => account.accountId === replyAccountId)?.email,
        to: last ? replyRecipients(last, ownAddresses) : [],
        subject: replySubject(thread.subject),
        body,
        inReplyTo: last?.messageId,
        references: last ? [...last.references, last.messageId] : undefined,
        threadId: thread.threadId,
        attachments,
      });
    },
    [accounts, activeAccountId, notify, openCompose, ownAddresses, thread],
  );

  const openComposeReplyAll = useCallback((target?: unknown) => {
    if (!thread) return;
    const last = pickActionMessage(thread.messages, typeof target === 'string' ? target : undefined);
    if (!last) return;
    const norm = (value: string) => value.trim().toLowerCase();
    const to = replyRecipients(last, ownAddresses);
    const taken = new Set(to.map(norm));
    const cc: string[] = [];
    for (const entry of [...last.to, ...last.cc]) {
      const key = norm(entry.address || '');
      if (!key || ownAddresses.has(key) || taken.has(key)) continue;
      taken.add(key);
      cc.push(entry.address);
    }
    const replyAccountId = thread.accountIds[0];
    openCompose({
      accountId: replyAccountId,
      from: accounts.find((account) => account.accountId === replyAccountId)?.email,
      to,
      cc,
      subject: replySubject(thread.subject),
      inReplyTo: last.messageId,
      references: [...last.references, last.messageId],
      threadId: thread.threadId,
    });
  }, [accounts, openCompose, ownAddresses, thread]);

  const openComposeForward = useCallback(async (target?: unknown) => {
    if (!thread) return;
    const last = pickActionMessage(thread.messages, typeof target === 'string' ? target : undefined);
    if (!last) return;
    const person = (entry: { name?: string; address: string }) =>
      entry.name && entry.name.trim() ? `${entry.name.trim()} <${entry.address}>` : entry.address;
    const sent = new Date(last.date);
    const header = [
      '---------- Forwarded message ----------',
      `From: ${person(last.from)}`,
      `Date: ${Number.isNaN(sent.getTime()) ? last.date : sent.toLocaleString()}`,
      `Subject: ${last.subject || thread.subject || '(no subject)'}`,
      `To: ${last.to.map(person).join(', ')}`,
      ...(last.cc.length > 0 ? [`Cc: ${last.cc.map(person).join(', ')}`] : []),
    ];
    // Thread payloads may carry attachment metadata only; fetch missing bytes from the Files API.
    const fetched = await Promise.all(
      (last.attachments ?? []).map(async (file) => {
        let contentBase64 = typeof file.contentBase64 === 'string' ? file.contentBase64 : '';
        if (!contentBase64 && file.id) {
          try {
            contentBase64 = await fetchAttachmentBase64(last.id, file);
          } catch {
            contentBase64 = '';
          }
        }
        return contentBase64
          ? { filename: file.filename, contentType: file.contentType, sizeBytes: file.sizeBytes, contentBase64 }
          : null;
      }),
    );
    const attachments = fetched.filter((file): file is NonNullable<typeof file> => file !== null);
    const skipped = (last.attachments?.length ?? 0) - attachments.length;
    if (skipped > 0) notify(`${skipped} attachment${skipped === 1 ? '' : 's'} could not be included. Download and attach manually.`, 'info');
    const subject = thread.subject || '(no subject)';
    openCompose({
      to: [],
      subject: /^(fwd?|fw):/i.test(subject) ? subject : `Fwd: ${subject}`,
      body: `\n\n${header.join('\n')}\n\n${last.body || ''}`,
      attachments,
    });
  }, [notify, openCompose, thread]);

  const handleMessageAction = useCallback(
    (action: MessageAction, messageId: string) => {
      if (action === 'reply') openComposeReply(messageId);
      else if (action === 'replyAll') openComposeReplyAll(messageId);
      else void openComposeForward(messageId);
    },
    [openComposeForward, openComposeReply, openComposeReplyAll],
  );

  const replyToLabel = useMemo(() => {
    const last = thread?.messages[thread.messages.length - 1];
    if (!last) return undefined;
    const known = new Map<string, string>();
    for (const entry of [last.from, ...last.to, ...last.cc, ...(last.replyTo ?? [])]) {
      if (entry?.address && entry.name?.trim()) known.set(entry.address.trim().toLowerCase(), entry.name.trim());
    }
    const names = replyRecipients(last, ownAddresses).map((address) => known.get(address.trim().toLowerCase()) || address);
    return names.length > 0 ? names.join(', ') : undefined;
  }, [ownAddresses, thread]);

  const handlePaletteCompose = useCallback(() => {
    openCompose(null);
  }, [openCompose]);

  const handlePaletteOpenSettings = useCallback(() => {
    openSettings();
  }, [openSettings]);

  const handlePaletteOpenMcpSettings = useCallback(() => {
    openSettings('general-quanty-mcp');
  }, [openSettings]);

  const handlePaletteOpenQuanty = useCallback(() => {
    setQuantyOpen(true);
  }, []);

  const handlePaletteToggleDensity = useCallback(() => {
    const next = DENSITY_ORDER[(DENSITY_ORDER.indexOf(density) + 1) % DENSITY_ORDER.length];
    changeDensity(next);
    notify(`Density: ${next}`, 'info');
  }, [changeDensity, density, notify]);

  const handlePaletteMarkAllRead = useCallback(async () => {
    try {
      const inbox = await listThreads({ folder: 'INBOX' });
      const unread = inbox.filter((t) => t.unread);
      for (const thread of unread) {
        await patchThreadState(thread.threadId, { unread: false });
      }
      notify(`Marked ${unread.length} threads as read`, 'ok');
      reloadAll();
    } catch (cause) {
      notify(apiErrorMessage(cause, 'Mark all read'), 'error');
    }
  }, [notify, reloadAll]);

  const defaultFrom = useMemo(() => {
    const account = accounts.find((entry) => entry.accountId === activeAccountId);
    if (account?.email) return account.email;
    if (userHandle) return `${userHandle}@quantmail.in`;
    if (userEmail) return userEmail;
    return owner ? `${owner}@quantmail.in` : '';
  }, [accounts, activeAccountId, owner, userEmail, userHandle]);
  const visibleAccountCount = accounts.length > 0 ? accounts.length : defaultFrom ? 1 : 0;

  const selectFolder = useCallback((key: FolderKey) => {
    setFolderKey(key);
    setCategory('');
    setFocus('');
    setActiveLabelId(null);
    setActiveViewId(null);
    setSelectedId(null);
    setThread(null);
    setReaderOpen(false);
  }, []);

  const selectLabel = useCallback((labelId: string) => {
    setActiveLabelId(labelId);
    setActiveViewId(null);
    setCategory('');
    setFocus('');
    setListFilters(EMPTY_LIST_FILTERS);
    setSelectedId(null);
    setThread(null);
    setReaderOpen(false);
  }, []);

  const selectView = useCallback((viewId: string) => {
    setActiveViewId(viewId);
    setActiveLabelId(null);
    setCategory('');
    setFocus('');
    setListFilters(EMPTY_LIST_FILTERS);
    setSelectedId(null);
    setThread(null);
    setReaderOpen(false);
  }, []);

  const handlePaletteNavigate = useCallback(
    (folder: string) => {
      setView('mail');
      selectFolder(folder as FolderKey);
    },
    [selectFolder, setView],
  );

  const selectCategory = useCallback((next: MailCategory) => {
    setCategory(next);
    setFolderKey('INBOX');
    setFocus('');
    setActiveLabelId(null);
    setActiveViewId(null);
    setSelectedId(null);
    setThread(null);
    setReaderOpen(false);
  }, []);

  const commands = useMemo(
    () => [
      { id: 'compose', label: 'Compose new message', hint: 'c', icon: Plus, run: () => openCompose(null) },
      {
        id: 'reply',
        label: 'Reply to selected thread',
        hint: 'r',
        icon: Reply,
        run: () => {
          setView('mail');
          document.getElementById('inline-reply')?.focus();
        },
      },
      { id: 'archive', label: 'Archive selected thread', hint: 'e', icon: Archive, run: archiveCurrent },
      { id: 'delete', label: 'Delete selected thread', hint: '#', icon: Trash2, run: deleteCurrent },
      {
        id: 'inbox',
        label: 'Go to Inbox',
        hint: 'g i',
        icon: Inbox,
        run: () => {
          setView('mail');
          selectFolder('INBOX');
        },
      },
      {
        id: 'drafts',
        label: 'Go to Drafts',
        hint: '',
        icon: FileEdit,
        run: () => {
          setView('mail');
          selectFolder('DRAFTS');
        },
      },
      {
        id: 'search',
        label: 'Focus search',
        hint: '/',
        icon: Search,
        run: focusSearch,
      },
      {
        id: 'refresh',
        label: 'Sync inbox',
        hint: '',
        icon: RefreshCw,
        run: () => {
          void refreshMailbox();
        },
      },
      { id: 'new-label', label: 'Create label', hint: '', icon: Tag, run: () => setDialog({ kind: 'label' }) },
      { id: 'new-view', label: 'Create view', hint: '', icon: Sparkles, run: () => setDialog({ kind: 'view' }) },
      {
        id: 'toggle-sidebar',
        label: sidebarHidden ? 'Show sidebar' : 'Hide sidebar',
        hint: '',
        icon: MessagesSquare,
        run: toggleSidebar,
      },
      ...labels.map((entry) => ({
        id: `label:${entry.id}`,
        label: `Go to label: ${entry.name}`,
        hint: '',
        icon: Tag,
        run: () => {
          setView('mail');
          selectLabel(entry.id);
        },
      })),
      ...views.map((entry) => ({
        id: `view:${entry.id}`,
        label: `Go to view: ${entry.name}`,
        hint: '',
        icon: Sparkles,
        run: () => {
          setView('mail');
          selectView(entry.id);
        },
      })),
    ],
    [
      archiveCurrent,
      deleteCurrent,
      focusSearch,
      labels,
      notify,
      openCompose,
      reloadAll,
      selectFolder,
      selectLabel,
      selectView,
      sidebarHidden,
      toggleSidebar,
      views,
    ],
  );

  const filteredCommands = useMemo(() => {
    const needle = paletteQuery.trim().toLowerCase();
    return needle
      ? commands.filter((command) => command.label.toLowerCase().includes(needle))
      : commands;
  }, [commands, paletteQuery]);

  const runCommand = useCallback(
    (id: string) => {
      const command = commands.find((entry) => entry.id === id);
      setPaletteOpen(false);
      setPaletteQuery('');
      command?.run();
    },
    [commands],
  );

  useEffect(() => {
    setPaletteIndex(0);
  }, [paletteQuery]);

  useEffect(() => {
    if (paletteIndex > 0 && paletteIndex >= filteredCommands.length) {
      setPaletteIndex(Math.max(0, filteredCommands.length - 1));
    }
  }, [filteredCommands.length, paletteIndex]);

  useEffect(() => {
    const isEditable = (target: EventTarget | null): boolean => {
      const element = target as HTMLElement | null;
      if (!element) return false;
      const tag = element.tagName?.toLowerCase() ?? '';
      return element.isContentEditable || tag === 'input' || tag === 'textarea' || tag === 'select';
    };

    const onKeyDown = (event: KeyboardEvent) => {
      // Settings and Apps are modal dialogs that own their keys; inbox shortcuts must not act behind them.
      if (settingsOpen || appsOpen) return;

      const mod = event.metaKey || event.ctrlKey;

      if (mod && (event.key === 'k' || event.key === 'K')) {
        event.preventDefault();
        setPaletteOpen((open) => !open);
        setPaletteQuery('');
        return;
      }

      // Below Ctrl/Cmd+K, mail commands and Escape belong to a focused splitter or the docked assistant.
      if (event.target instanceof Element && event.target.closest('[role="separator"], .qm-dock, .qm-quanty-drawer')) return;

      if (event.key === 'Escape') {
        if (paletteOpen || accountMenuOpen || dialog || navDrawerOpen) {
          setPaletteOpen(false);
          setAccountMenuOpen(false);
          setDialog(null);
          setNavDrawerOpen(false);
          return;
        }
        if (readerOpen && !composeOpen && !connectOpen && !settingsOpen && !isEditable(event.target)) {
          closeReader();
        }
        return;
      }

      if (isEditable(event.target) || mod || event.altKey) return;
      if (composeOpen || connectOpen || dialog) return;
      if (!shortcutsOn) return;

      if (event.key === '/') {
        event.preventDefault();
        focusSearch();
        return;
      }

      if (view !== 'mail') return;

      if (event.key === 'c') {
        event.preventDefault();
        openCompose(null);
      } else if (event.key === 'r') {
        event.preventDefault();
        document.getElementById('inline-reply')?.focus();
      } else if (event.key === 'e') {
        event.preventDefault();
        archiveCurrent();
      } else if (event.key === '#') {
        event.preventDefault();
        deleteCurrent();
      } else if (event.key === 'j' || event.key === 'k') {
        event.preventDefault();
        const ids = displayThreads.map((entry) => entry.threadId);
        if (ids.length === 0) return;
        const currentIndex = selectedId ? ids.indexOf(selectedId) : -1;
        const nextIndex = Math.max(
          0,
          Math.min(ids.length - 1, currentIndex + (event.key === 'j' ? 1 : -1)),
        );
        const target = displayThreads[nextIndex];
        if (target) void openThread(target);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    accountMenuOpen,
    appsOpen,
    archiveCurrent,
    closeReader,
    composeOpen,
    connectOpen,
    deleteCurrent,
    dialog,
    displayThreads,
    focusSearch,
    navDrawerOpen,
    openCompose,
    openThread,
    paletteOpen,
    readerOpen,
    selectedId,
    settingsOpen,
    shortcutsOn,
    view,
  ]);

  const handleAccountSelect = useCallback(
    (account: MailAccount | undefined) => {
      refreshGate.current.invalidate();
      setActiveAccount(account?.accountId);
      setActiveAccountId(account?.accountId);
      setAccountMenuOpen(false);
      // Drop the open conversation so an in-flight load from the old account cannot land.
      threadSeq.current += 1;
      setSelectedId(null);
      setThread(null);
      setThreadDraft(null);
      setThreadError(null);
      setThreadLoading(false);
      setReaderOpen(false);
      notify(account ? `Switched to ${account.email}` : 'Showing all mail', 'info');
    },
    [notify],
  );

  // Provider redirect: the URL is only a hint. The connected mailbox is read back from the server.
  useEffect(() => {
    if (!identityReady || oauthReturnHandled.current || typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const returned = readAccountReturn(url);
    if (!returned) return;
    oauthReturnHandled.current = true;
    window.history.replaceState({}, '', returned.cleanUrl);
    if (returned.error) {
      notify(returned.error, 'error');
      return;
    }
    void refreshAccounts().then((list) => {
      const account = list ? returned.match(list) : undefined;
      if (!account) {
        notify('Could not confirm the connected mailbox. Open Settings → Accounts to check it.', 'error');
        return;
      }
      handleAccountSelect(account);
      notify(
        needsReconnect(account) || account.status === 'SYNC_ERROR'
          ? `${account.email} is linked, but mail has not been imported yet.`
          : `Connected ${account.email}.`,
        needsReconnect(account) || account.status === 'SYNC_ERROR' ? 'error' : 'ok',
      );
    });
  }, [handleAccountSelect, identityReady, notify, refreshAccounts]);

  const activeAccount = useMemo(
    () => accounts.find((entry) => entry.accountId === activeAccountId) ?? null,
    [accounts, activeAccountId],
  );

  const avatarLabel = avatarInitials(
    (activeAccount?.displayName || userName || userEmail.split('@')[0] || owner).split('@')[0] || '?',
  );

  // Favorite labels live under Favorites, so they are excluded from the Labels tree.
  const regularLabels = useMemo(() => labels.filter((entry) => !entry.favorite), [labels]);

  // Labels nest by parentId. Orphans (unknown parent) render at the root.
  const labelChildren = useMemo(() => {
    const known = new Set(regularLabels.map((entry) => entry.id));
    const map = new Map<string | null, Label[]>();
    for (const entry of regularLabels) {
      const parent = entry.parentId && known.has(entry.parentId) && entry.parentId !== entry.id ? entry.parentId : null;
      const bucket = map.get(parent) ?? [];
      bucket.push(entry);
      map.set(parent, bucket);
    }
    return map;
  }, [regularLabels]);

  const favoriteLabels = useMemo(() => labels.filter((entry) => entry.favorite), [labels]);

  const openLabelMenu = (event: ReactMouseEvent<HTMLElement>, labelId: string) => {
    event.preventDefault();
    setLabelMenu({ labelId, x: event.clientX, y: event.clientY });
  };

  const toggleLabelFavorite = async (entry: Label) => {
    setLabelMenu(null);
    const favorite = !entry.favorite;
    setLabels((current) => current.map((item) => (item.id === entry.id ? { ...item, favorite } : item)));
    try {
      await updateLabel(entry.id, { favorite });
      notify(favorite ? `Added ${entry.name} to Favorites` : `Removed ${entry.name} from Favorites`, 'ok');
    } catch (cause) {
      setLabels((current) => current.map((item) => (item.id === entry.id ? { ...item, favorite: !favorite } : item)));
      notify(apiErrorMessage(cause, 'Favorites update'), 'error');
    } finally {
      void refreshLabels();
    }
  };

  useEffect(() => {
    if (!labelMenu) return;
    const close = () => setLabelMenu(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [labelMenu]);

  const labelMenuEntry = labelMenu ? labels.find((entry) => entry.id === labelMenu.labelId) ?? null : null;

  const toggleLabelCollapsed = (labelId: string) =>
    setCollapsedLabels((current) => {
      const next = new Set(current);
      if (next.has(labelId)) next.delete(labelId);
      else next.add(labelId);
      return next;
    });

  const renderLabelBranch = (parentId: string | null, depth: number, seen: Set<string> = new Set()): ReactNode =>
    (labelChildren.get(parentId) ?? []).map((entry) => {
      if (seen.has(entry.id)) return null;
      const trail = new Set(seen).add(entry.id);
      const children = labelChildren.get(entry.id) ?? [];
      const collapsed = collapsedLabels.has(entry.id);
      return (
        <div key={entry.id} className="nav-tree-node" role="none">
          <div className="nav-tree-row" style={{ paddingInlineStart: `${depth * 14}px` }}>
            {children.length > 0 ? (
              <button
                type="button"
                className="nav-tree-toggle"
                aria-expanded={!collapsed}
                aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${entry.name}`}
                onClick={() => toggleLabelCollapsed(entry.id)}
              >
                <ChevronDown size={11} aria-hidden />
              </button>
            ) : (
              <span className="nav-tree-spacer" aria-hidden />
            )}
            <button
              type="button"
              className="nav-item"
              aria-current={activeLabelId === entry.id}
              onClick={() => selectLabel(entry.id)}
              onContextMenu={(event) => openLabelMenu(event, entry.id)}
            >
              <span className="label-dot" style={{ background: labelColorVar(entry.color) }} aria-hidden />
              <span>{entry.name}</span>
            </button>
          </div>
          {children.length > 0 && !collapsed ? renderLabelBranch(entry.id, depth + 1, trail) : null}
        </div>
      );
    });
  // Title follows the folder or quick-view chip (native InboxScreen viewTitle parity, Wave 66).
  const mailScope: MailScope = {
    folder: folderKey,
    folderLabel: folder.label,
    labelName: activeLabel?.name ?? null,
    viewName: activeView?.name ?? null,
    categoryLabel: category ? CATEGORY_META.find((item) => item.value === category)?.label ?? 'Inbox' : null,
    searchingEverywhere,
    unread: listFilters.unread,
    flagged: Boolean(listFilters.flagged),
  };
  const listTitle = mailViewTitle(mailScope);
  const selectMailChip = (id: MailChipId) => {
    const action = chipAction(id);
    if (folderKey !== action.folder || activeLabel || activeView || category) selectFolder(action.folder);
    setListFilters((current) => ({ ...current, unread: action.unread, flagged: action.flagged }));
    setPageOffset(0);
  };
  const listSubtitle = activeLabel
    ? 'label'
    : activeView
      ? 'view'
      : searchingEverywhere
        ? 'all folders'
        : category
          ? 'category'
          : folder.short;

  // Account menu, opened from the sidebar switcher — mirrors Primary + Connected hierarchy.
  const readerIndex = selectedId ? displayThreads.findIndex((entry) => entry.threadId === selectedId) : -1;
  const renderAccountMenu = () => {
    const sovereignEmail = userHandle ? `${userHandle.toLowerCase()}@quantmail.in` : '';
    const primary =
      accounts.find((a) => a.provider === 'QUANT_MOX' && sovereignEmail && a.email.toLowerCase() === sovereignEmail) ??
      accounts.find((a) => a.provider === 'QUANT_MOX') ??
      null;
    const linked = accounts.filter((a) => !primary || a.accountId !== primary.accountId);
    const primaryAddr = primary?.email || defaultFrom || sovereignEmail;

    return (
      <div className="account-list" role="menu" aria-label="Accounts">
        {linked.length > 0 ? (
          <button
            type="button"
            role="menuitemradio"
            aria-checked={!activeAccountId}
            className="account-option"
            onClick={() => handleAccountSelect(undefined)}
          >
            <span className="nav-dot" style={{ background: 'var(--brand)' }} aria-hidden />
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>All inboxes</span>
          </button>
        ) : null}

        {primaryAddr ? (
          <button
            type="button"
            role="menuitemradio"
            aria-checked={primary ? activeAccountId === primary.accountId || !activeAccountId : true}
            className="account-option"
            onClick={() => {
              setAccountMenuOpen(false);
              if (primary) handleAccountSelect(primary);
            }}
          >
            <span className="nav-dot" style={{ background: primary?.badgeColor || 'var(--accent)' }} aria-hidden />
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{primaryAddr}</span>
            <span className="qa-role-pill">Primary</span>
          </button>
        ) : null}

        {linked.map((account) => (
          <button
            key={account.accountId}
            type="button"
            role="menuitemradio"
            aria-checked={account.accountId === activeAccountId}
            className="account-option"
            onClick={() => {
              setAccountMenuOpen(false);
              handleAccountSelect(account);
            }}
          >
            <span className="nav-dot" style={{ background: account.badgeColor || 'var(--accent)' }} aria-hidden />
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{account.email}</span>
            {accountHealth(account) !== 'Not synced yet' && account.status !== 'CONNECTED' ? (
              <span className="qa-warn">{accountHealth(account)}</span>
            ) : null}
          </button>
        ))}

        <button
          type="button"
          role="menuitem"
          className="account-option"
          onClick={() => {
            setAccountMenuOpen(false);
            setConnectOpen(true);
          }}
        >
          <Plus size={13} aria-hidden />
          <span>Add account</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="account-option"
          onClick={() => {
            setAccountMenuOpen(false);
            void signOut();
          }}
        >
          <LogOut size={13} aria-hidden />
          <span>Sign out</span>
        </button>
      </div>
    );
  };

  if (authState === 'checking') {
    return (
      <div className="auth-page" style={{ alignItems: 'center', justifyContent: 'center' }} aria-busy="true">
        <Loader2 size={24} className="auth-spin" aria-label="Loading" />
      </div>
    );
  }

  if (authState === 'anon') {
    return <AuthFlow onAuthenticated={handleAuthenticated} notice={authNotice} />;
  }

  // Phones have no suite top bar, so every module renders the account menu itself (SuiteAppProps.phoneLead).
  const phoneAccount = (
    <div className="qm-phone-lead">
      <AccountSwitcher
        compact
        mailbox={{ accounts, activeId: activeAccountId, name: userName, email: userEmail, handle: userHandle }}
        onMenuOpenChange={setSwitcherOpen}
        onAccountChange={(accountId) => {
          handleAccountSelect(accounts.find((entry) => entry.accountId === accountId));
        }}
        onAddAccount={() => setConnectOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onSignOut={() => {
          resetMailboxState();
          setAuthNotice(null);
          setAuthState('anon');
        }}
      />
    </div>
  );
  const suiteProps: SuiteAppProps = {
    ownerEmail: activeAccount?.email || defaultFrom,
    userName: userName || activeAccount?.displayName || undefined,
    onCompose: (prefill) => openCompose(prefill),
    onNotify: (message, kind) => notify(message, kind ?? 'info'),
    onNavigate: navigateModule,
    onChromeHiddenChange: handleSuiteChromeHidden,
    target: suiteTarget,
    onTargetHandled: clearSuiteTarget,
    refreshToken: workspaceRefreshNonce,
    phoneLead: phoneAccount,
    searchQuery: scopedQuery(moduleQuery, view),
    chromeEpoch,
  };
  const paneClass = view === 'mail' ? ` rp-${readingPane}` : '';

  return (
    <div
      className={`qm-suite${view === 'mail' ? ' is-mail' : ''}`}
      data-module={view}
      data-reader-open={readerOpen ? 'true' : undefined}
      data-chrome-hidden={chromeAttr}
      onFocusCapture={(event) => {
        // Offscreen mobile controls are still in the keyboard tab order. Reveal the
        // whole group when focus enters it and rebase the pane's scroll controller.
        if (chromeAttr && event.target.closest(KEYBOARD_CHROME_FOCUS_SELECTOR)) {
          forceShowChrome();
        }
      }}
    >
      <TopBar
        module={view}
        userName={userName || activeAccount?.displayName || ''}
        email={activeAccount?.email || defaultFrom}
        avatarLabel={avatarLabel}
        searchValue={topSearch}
        onSearchChange={setTopSearch}
        onSearchSubmit={submitTopSearch}
        onSearchPick={pickSearchResult}
        saveSearchHistory={prefs?.search?.saveHistory !== false}
        searchIncludeDeleted={searchIncludeDeleted}
        onToggleNav={toggleNavFromTopBar}
        onOpenQuanty={() => setQuantyOpen(true)}
        quantyOpen={quantyOpen}
        onOpenSettings={() => openSettings()}
        onOpenNotifications={() =>
          notify(
            counts.inboxUnread > 0
              ? `${counts.inboxUnread} unread message${counts.inboxUnread === 1 ? '' : 's'} in Inbox`
              : 'You are all caught up.',
            'info',
          )
        }
        onSignOut={() => void signOut()}
        onOpenPalette={() => setPaletteOpen(true)}
        onSelectModule={(next) => navigateModule(next)}
        accountSlot={
          <AccountSwitcher
            compact
            mailbox={{ accounts, activeId: activeAccountId, name: userName, email: userEmail, handle: userHandle }}
            onMenuOpenChange={setSwitcherOpen}
            onAccountChange={(accountId) => {
              handleAccountSelect(accounts.find((entry) => entry.accountId === accountId));
            }}
            onAddAccount={() => setConnectOpen(true)}
            onOpenSettings={() => setSettingsOpen(true)}
            onSignOut={() => {
              // AccountSwitcher already called logout(); only reset local state here.
              resetMailboxState();
              setAuthNotice(null);
              setAuthState('anon');
            }}
          />
        }
      />
      <div className="qm-suite-body" data-docked={docked || undefined}>
        <AppRail active={view} onSelect={(next) => navigateModule(next)} badges={{ mail: counts.inboxUnread }} onOpenSettings={() => openSettings()} />
        <main className="qm-suite-main">
          {view === 'calendar' ? <CalendarApp {...suiteProps} /> : null}
          {view === 'people' ? <PeopleApp {...suiteProps} /> : null}
          {view === 'files' ? <FilesApp {...suiteProps} /> : null}
    <div
      className={`app${paneClass}${readerOpen ? ' reader-open' : ''}${sidebarHidden ? ' nav-hidden' : ''}${navDrawerOpen ? ' nav-drawer-open' : ''}`}
      data-view={view}
      data-density={density}
      hidden={view !== 'mail'}
    >
      {navDrawerOpen ? (
        <div className="nav-scrim" onClick={() => setNavDrawerOpen(false)} aria-hidden />
      ) : null}

      {sidebarHidden ? (
        <button
          type="button"
          className="nav-reveal"
          onClick={toggleSidebar}
          aria-label="Show sidebar"
          title="Show sidebar"
        >
          <PanelLeft size={16} aria-hidden />
        </button>
      ) : null}

      <aside
        ref={navRef}
        className="pane nav"
        aria-label="Folders"
        {...(drawerDialog ? { role: 'dialog', 'aria-modal': true, tabIndex: -1 } : {})}
      >
        <div className="nav-head">
          <div className="nav-head-row">
            <button
              type="button"
              className="account-switcher"
              onClick={() => setAccountMenuOpen((open) => !open)}
              aria-expanded={accountMenuOpen}
              aria-haspopup="menu"
              title={activeAccount?.email || defaultFrom || undefined}
            >
              <span className="avatar" aria-hidden>
                {avatarLabel}
              </span>
              <span className="account-meta">
                <span className="account-name">{userName || activeAccount?.displayName || 'Owner inbox'}</span>
              </span>
              <ChevronDown size={14} aria-hidden style={{ color: 'var(--dim)' }} />
              <span className="account-addr" title={activeAccount?.email || defaultFrom || undefined}>
                {activeAccount?.email || defaultFrom}
              </span>
            </button>
            <button
              type="button"
              className="nav-compose"
              onClick={() => {
                setNavDrawerOpen(false);
                openCompose(null);
              }}
              aria-label="Compose (c)"
              title="Compose (c)"
            >
              <Plus size={17} aria-hidden />
            </button>
          </div>

          {accountMenuOpen ? renderAccountMenu() : null}

          <button
            type="button"
            className="nav-search"
            onClick={() => {
              setNavDrawerOpen(false);
              focusSearch();
            }}
          >
            <Search size={14} aria-hidden />
            <span>Search</span>
            <kbd className="kbd">/</kbd>
          </button>

          <div className="nav-tools">
            <button
              type="button"
              className="nav-tool nav-tool-refresh"
              onClick={() => void refreshMailbox()}
              disabled={refreshing}
              aria-busy={refreshing}
              aria-label="Refresh"
              title="Refresh"
            >
              <RefreshCw size={15} aria-hidden />
            </button>
            <button
              type="button"
              className="nav-tool"
              onClick={() => setPaletteOpen(true)}
              aria-label="Command palette"
              title="Command palette (Ctrl+K)"
            >
              <Sparkles size={15} aria-hidden />
            </button>
            <button
              type="button"
              className="nav-tool nav-tool-hide"
              onClick={toggleSidebar}
              aria-label="Hide sidebar"
              title="Hide sidebar"
            >
              <PanelLeft size={15} aria-hidden />
            </button>
          </div>
        </div>

        <div
          className="nav-scroll"
          onClick={(event) => {
            if ((event.target as HTMLElement).closest('.nav-item')) setNavDrawerOpen(false);
          }}
        >
          {favoriteLabels.length > 0 ? (
            <div className="nav-section nav-favorites">
              <div className="nav-label">Favorites</div>
              {favoriteLabels.map((entry) => (
                <button
                  key={`fav-label-${entry.id}`}
                  type="button"
                  className="nav-item"
                  aria-current={activeLabelId === entry.id}
                  onClick={() => selectLabel(entry.id)}
                  onContextMenu={(event) => openLabelMenu(event, entry.id)}
                >
                  <span className="label-dot" style={{ background: labelColorVar(entry.color) }} aria-hidden />
                  <span>{entry.name}</span>
                </button>
              ))}
            </div>
          ) : null}

          <div className="nav-section">
            <div className="nav-label">Folders</div>
            {FOLDERS.map((item) => {
              const Icon = item.icon;
              const active = folderKey === item.key;
              const count =
                item.key === 'INBOX'
                  ? counts.inboxUnread
                  : item.key === 'FLAGGED'
                    ? counts.flagged
                    : 0;
              return (
                <button
                  key={item.key}
                  type="button"
                  className="nav-item"
                  aria-current={active && !activeLabelId && !activeViewId && !category}
                  onClick={() => selectFolder(item.key)}
                >
                  <Icon size={15} aria-hidden />
                  <span>{item.label}</span>
                  {count > 0 ? <span className={`nav-count${item.key === 'INBOX' ? ' strong' : ''}`}>{count}</span> : null}
                </button>
              );
            })}
          </div>

          <div className="nav-section">
            <div className="nav-label">Categories</div>
            {CATEGORY_META.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.value}
                  type="button"
                  className="nav-item"
                  aria-current={category === item.value}
                  onClick={() => selectCategory(item.value)}
                >
                  <Icon size={15} aria-hidden />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>

          <div className="nav-section">
            <div className="nav-section-head">
              <button
                type="button"
                className="nav-label nav-section-toggle"
                aria-expanded={labelsOpen}
                onClick={() => setLabelsOpen((open) => !open)}
              >
                <ChevronDown size={11} aria-hidden />
                Labels
              </button>
              <button
                type="button"
                className="nav-section-add"
                onClick={() => {
                  setNavDrawerOpen(false);
                  setDialog({ kind: 'label' });
                }}
                aria-label="Create label"
                title="Create label"
              >
                <Plus size={13} aria-hidden />
              </button>
            </div>
            {labelsOpen ? (
              regularLabels.length === 0 ? (
                <div className="nav-empty">No labels yet</div>
              ) : (
                renderLabelBranch(null, 0)
              )
            ) : null}
          </div>

          <div className="nav-section">
            <div className="nav-section-head">
              <button
                type="button"
                className="nav-label nav-section-toggle"
                aria-expanded={viewsOpen}
                onClick={() => setViewsOpen((open) => !open)}
              >
                <ChevronDown size={11} aria-hidden />
                Views
              </button>
              <button
                type="button"
                className="nav-section-add"
                onClick={() => {
                  setNavDrawerOpen(false);
                  setDialog({ kind: 'view' });
                }}
                aria-label="Create view"
                title="Create view"
              >
                <Plus size={13} aria-hidden />
              </button>
            </div>
            {viewsOpen ? (
              views.length === 0 ? (
                <div className="nav-empty">Save a search as a view</div>
              ) : (
                views.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    className="nav-item"
                    aria-current={activeViewId === entry.id}
                    onClick={() => selectView(entry.id)}
                  >
                    <Eye size={15} aria-hidden />
                    <span>{entry.name}</span>
                  </button>
                ))
              )
            ) : null}
          </div>

          <div className="nav-section nav-apps-section">
            <div className="nav-label">Quantrinity Apps</div>
            <div className="nav-apps-grid">
              {QUANTRINITY_APPS.filter((item) => item.id !== 'quantmail').map((item) => {
                const Icon = ECOSYSTEM_DRAWER_ICON[item.id] ?? Sparkles;
                return (
                  <a
                    key={item.id}
                    href={item.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="nav-app-pill"
                    onClick={() => setNavDrawerOpen(false)}
                  >
                    <Icon size={15} aria-hidden />
                    <span>{item.label}</span>
                  </a>
                );
              })}
            </div>
          </div>

          <div className="nav-section">
            <div className="nav-label">Workspace</div>
            <button
              type="button"
              className="nav-item"
              onClick={() => {
                setNavDrawerOpen(false);
                setSettingsOpen(true);
              }}
            >
              <Settings size={15} aria-hidden />
              <span>Settings</span>
            </button>
          </div>
        </div>

        <div className="nav-foot">
          <span className="nav-owner">
            {visibleAccountCount} account{visibleAccountCount === 1 ? '' : 's'}
          </span>
        </div>
      </aside>
      {view === 'mail' && !sidebarHidden ? <PaneSplitter pane="folders" /> : null}

      {view === 'mail' ? (
        <header className="m-bar">
          <button
            type="button"
            className="avatar mox m-bar-avatar"
            onClick={() => setNavDrawerOpen(true)}
            aria-label="Open folders and accounts"
            title={userName || activeAccount?.email || 'Folders'}
          >
            {avatarLabel}
          </button>
          <span className="m-bar-title">{listTitle}</span>
          <button type="button" className="m-bar-btn" onClick={focusSearch} aria-label="Search" title="Search">
            <Search size={19} aria-hidden />
          </button>
        </header>
      ) : null}

      {view === 'mail' ? (
        <>
          <MailRibbon
            hasThread={Boolean(thread)}
            unread={Boolean(thread?.unread)}
            flagged={Boolean(thread?.flagged)}
            pinned={Boolean(thread?.pinned)}
            onNewMail={() => openCompose(null)}
            onNewEvent={() => navigateModule('calendar')}
            onNewContact={() => navigateModule('people')}
            onDelete={deleteCurrent}
            onArchive={archiveCurrent}
            onReport={() => void mutateThread({ folder: 'SPAM' }, 'Reported as junk')}
            onMove={(folder) => void mutateThread({ folder }, `Moved to ${folder.toLowerCase()}`)}
            onToggleFlag={() =>
              void mutateThread({ flagged: !thread?.flagged }, thread?.flagged ? 'Flag removed' : 'Flagged')
            }
            onToggleRead={() =>
              void mutateThread({ unread: !thread?.unread }, thread?.unread ? 'Marked as read' : 'Marked as unread')
            }
            onTogglePin={() => void mutateThread({ pinned: !thread?.pinned }, thread?.pinned ? 'Unpinned' : 'Pinned')}
            onSnooze={(minutes) => void snoozeCurrent(minutes)}
            categories={CATEGORY_META}
            onCategorize={(next) => void changeCategory(next)}
            filters={listFilters}
            onFiltersChange={setListFilters}
            density={density}
            onDensityChange={changeDensity}
            readingPane={readingPane}
            onReadingPaneChange={changeReadingPane}
            navHidden={sidebarHidden}
            onToggleNav={toggleSidebar}
          />
          <MailList
            title={listTitle}
            subtitle={listSubtitle}
            threads={displayThreads}
            loading={listLoading}
            error={listError}
            query={query}
            focus={focus}
            focusCounts={focusCounts}
            selectedId={selectedId}
            onQueryChange={handleMailQueryChange}
            onFocusChange={setFocus}
            onSelect={(item) => void openThread(item)}
            onRefresh={refreshMailbox}
            refreshing={refreshing}
            onRowsChanged={reloadAll}
            keyboardEnabled={
              shortcutsOn &&
              view === 'mail' &&
              !composeOpen &&
              !connectOpen &&
              !paletteOpen &&
              !settingsOpen &&
              !appsOpen &&
              (!quantyOpen || docked) &&
              !dialog
            }
            onNotify={notify}
            labels={labels}
            hoverActions={hoverActions}
            swipeLeft={prefs?.swipeLeft}
            swipeRight={prefs?.swipeRight}
            swipeActions={prefs?.swipeActions}
            filters={listFilters}
            onFiltersChange={setListFilters}
            page={folderKey === 'DRAFTS' ? undefined : { offset: pageOffset, limit: PAGE_SIZE, hasMore }}
            onPageChange={setPageOffset}
            onLabelsChanged={() => void refreshLabels()}
            onCreateLabel={() => setDialog({ kind: 'label' })}
            onCompose={() => openCompose(null)}
            emptyHint={folderKey === 'SNOOZED' && !activeLabel && !activeView ? 'Snoozed threads come back here when they wake up.' : undefined}
            onEmptyFolder={
              (folderKey === 'TRASH' || folderKey === 'SPAM') && !activeLabel && !activeView && !searchingEverywhere && !category
                ? () => setEmptyTarget(folderKey)
                : undefined
            }
            chromeHidden={chromeAttr === 'true'}
            chromeEpoch={chromeEpoch}
            onChromeHiddenChange={handleListChromeHidden}
            phoneHeader={{
              avatarLabel,
              account: activeAccount?.email || defaultFrom || '',
              chips: MAIL_CHIPS,
              activeChip: activeMailChip(mailScope),
              onChip: selectMailChip,
              onOpenFolders: () => setNavDrawerOpen(true),
            }}
          />

          {readingPane !== 'off' ? <PaneSplitter key={readingPane} pane={readingPane} /> : null}
          {readerOpen ? <div className="reader-scrim" onClick={closeReader} aria-hidden /> : null}

          <ThreadView
            thread={thread}
            loading={threadLoading}
            error={threadError}
            category={category}
            onBack={closeReader}
            onPrev={readerIndex > 0 ? () => void openThread(displayThreads[readerIndex - 1]) : undefined}
            onNext={
              readerIndex >= 0 && readerIndex < displayThreads.length - 1
                ? () => void openThread(displayThreads[readerIndex + 1])
                : undefined
            }
            onPatch={(patch, message) => void mutateThread(patch, message)}
            onArchive={archiveCurrent}
            onDelete={deleteCurrent}
            onSnooze={(minutes) => void snoozeCurrent(minutes)}
            onCategory={(next) => void changeCategory(next)}
            onReplySend={sendReply}
            onReplyDraft={saveReplyDraft}
            draft={threadDraft}
            onDraftSend={sendThreadDraft}
            onDraftSave={saveThreadDraft}
            onDraftDiscard={discardThreadDraft}
            onReplyAll={openComposeReplyAll}
            onForward={openComposeForward}
            onMessageAction={handleMessageAction}
            replyToLabel={replyToLabel}
            notify={notify}
            chromeEpoch={chromeEpoch}
            onChromeHiddenChange={handleReaderChromeHidden}
            onAskQuanty={() => setQuantyOpen(true)}
          />
        </>
      ) : null}
    </div>
        </main>
        {docked ? <PaneSplitter pane="dock" /> : null}
        <div className="qm-dock" role={docked ? 'complementary' : undefined} aria-label={docked ? 'Quanty assistant' : undefined}>
          <QuantyDrawer
            isOpen={quantyOpen}
            placement={dockable ? 'dock' : 'overlay'}
            onClose={() => setQuantyOpen(false)}
            module={view}
            activeThread={thread ? { threadId: thread.threadId, subject: thread.subject } : null}
            accountId={activeAccountId}
            onOpenReply={handleQuantyReply}
            onOpenSettings={(page) => {
              setQuantyOpen(false);
              openSettings(page);
            }}
            onApplySearch={(q) => handleMailQueryChange(q)}
            onOpenCompose={(prefill) => openCompose(prefill)}
            onNavigateModule={(mod, target) => navigateModule(mod, { target })}
            onOpenFolder={(folder) => navigateModule('mail', { folder })}
            onWorkspaceChanged={(scope) => {
              if (scope === 'mail') reloadAll();
              setWorkspaceRefreshNonce((n) => n + 1);
            }}
            onOpenMcpSettings={() => openSettings('general-quanty-mcp')}
            notify={notify}
          />
        </div>
      </div>

      {labelMenu && labelMenuEntry ? (
        <div
          className="qm-ctx-menu"
          role="menu"
          aria-label={`${labelMenuEntry.name} options`}
          style={{ left: Math.min(labelMenu.x, window.innerWidth - 220), top: Math.min(labelMenu.y, window.innerHeight - 120) }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <button type="button" role="menuitem" className="qm-ctx-item" onClick={() => void toggleLabelFavorite(labelMenuEntry)}>
            {labelMenuEntry.favorite ? 'Remove from Favorites' : 'Add to Favorites'}
          </button>
          <button
            type="button"
            role="menuitem"
            className="qm-ctx-item"
            onClick={() => {
              setLabelMenu(null);
              selectLabel(labelMenuEntry.id);
            }}
          >
            Open
          </button>
        </div>
      ) : null}

      {view === 'mail' && !readerOpen ? (
        <button type="button" className="qm-fab" onClick={() => openCompose(null)} aria-label="Compose" title="Compose">
          <ComposeIcon size={20} />
          <span className="qm-fab-label">Compose</span>
        </button>
      ) : null}

      <MobileSearch
        module={view}
        mailTitle={listTitle}
        appliedQuery={view === 'mail' ? query : scopedQuery(moduleQuery, view)}
        onApply={handlePillApply}
        onPick={pickSearchResult}
        saveHistory={prefs?.search?.saveHistory !== false}
        includeDeleted={searchIncludeDeleted}
        mailReaderOpen={readerOpen}
        trailing={<QuantyPillButton onOpen={() => setQuantyOpen(true)} expanded={quantyOpen} />}
      />

      <MobileTabBar
        active={view}
        onSelect={(next) => navigateModule(next)}
        badges={{ mail: counts.inboxUnread }}
        onOpenApps={() => setAppsOpen(true)}
        appsOpen={appsOpen}
      />
      <AppsSheet
        open={appsOpen}
        onClose={() => setAppsOpen(false)}
        onOpenQuanty={() => setQuantyOpen(true)}
        onOpenSettings={() => openSettings()}
      />

      <ComposeModal
        open={composeOpen}
        prefill={composePrefill}
        accounts={accounts}
        defaultFrom={defaultFrom}
        onClose={() => setComposeOpen(false)}
        onSent={(message: string, undo?: ComposeUndo) => {
          if (undo) {
            notify(
              'Sending message',
              'info',
              {
                label: 'Undo',
                run: async () => {
                  try {
                    await undoPendingSend(undo.jobId);
                    openCompose(undo.restore);
                    notify('Send cancelled. Your message is back in the editor.', 'ok');
                  } catch (cause) {
                    if (isUndoWindowClosed(cause)) {
                      notify('Too late to undo', 'error');
                    } else {
                      notify(composeErrorMessage(cause, 'Undo failed. The message may have been sent.'), 'error');
                    }
                  } finally {
                    reloadAll();
                  }
                },
              },
              Math.max(undo.seconds, 1) * 1000,
            );
            // The server dispatches the held message at window end (+250ms); refresh so Sent shows it.
            window.setTimeout(() => reloadAll(), Math.max(undo.seconds, 1) * 1000 + 1500);
            // A failure after the window (e.g. too large for external delivery) is otherwise silent.
            const dueAt = undo.sendAt ?? Date.now() + Math.max(undo.seconds, 1) * 1000;
            void waitForSendJob(undo.jobId, dueAt).then((state) => {
              if (state?.status !== 'FAILED') return;
              notify(
                sendJobFailureMessage(state.error),
                'error',
                { label: 'Edit', run: () => openCompose(undo.restore) },
                12000,
              );
            });
          } else {
            notify(message, 'ok');
          }
          reloadAll();
        }}
        notify={notify}
      />

      {connectOpen ? (
        <ConnectModal
          onClose={() => setConnectOpen(false)}
          onConnected={(account) => {
            setConnectOpen(false);
            notify(`Connected ${account.email}`, 'ok');
            void refreshAccounts();
          }}
          notify={notify}
        />
      ) : null}

      {purgeTarget ? (
        <ConfirmDialog
          title="Delete permanently?"
          message="This conversation will be deleted forever. This cannot be undone."
          confirmLabel="Delete forever"
          danger
          onConfirm={purgeConfirmed}
          onCancel={() => setPurgeTarget(null)}
        />
      ) : null}

      {emptyTarget ? (
        <ConfirmDialog
          title={emptyTarget === 'TRASH' ? 'Empty Trash?' : 'Empty Spam?'}
          message={`Every conversation in ${emptyTarget === 'TRASH' ? 'Trash' : 'Spam'} will be deleted forever. This cannot be undone.`}
          confirmLabel="Delete all"
          danger
          onConfirm={emptyConfirmed}
          onCancel={() => setEmptyTarget(null)}
        />
      ) : null}

      <CommandPalette
        isOpen={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onCompose={handlePaletteCompose}
        onNavigate={handlePaletteNavigate}
        onOpenSettings={handlePaletteOpenSettings}
        onToggleDensity={handlePaletteToggleDensity}
        onMarkAllRead={handlePaletteMarkAllRead}
        labels={labels}
        views={views}
        onOpenLabel={(labelId) => {
          setView('mail');
          selectLabel(labelId);
        }}
        onOpenView={(viewId) => {
          setView('mail');
          selectView(viewId);
        }}
        onCreateLabel={() => setDialog({ kind: 'label' })}
        onCreateView={() => setDialog({ kind: 'view' })}
        onToggleSidebar={toggleSidebar}
        onOpenQuanty={handlePaletteOpenQuanty}
        onOpenMcpSettings={handlePaletteOpenMcpSettings}
        onNavigateModule={(mod) => navigateModule(mod)}
        onFocusSearch={focusSearch}
      />

      {dialog ? (
        <CreateDialog
          kind={dialog.kind}
          searchFilters={{
            q: query || undefined,
            folder: activeLabelId || activeView ? undefined : folderToFolder(folderKey),
            label: activeLabelId ?? (listFilters.label || undefined),
            from: listFilters.from || undefined,
            unread: listFilters.unread || undefined,
            hasAttachment: listFilters.hasAttachment || undefined,
            flaggedOnly: listFilters.flagged || undefined,
            pinned: listFilters.pinned || undefined,
            mentions: listFilters.mentions || undefined,
            category: category || undefined,
            focus: focus || undefined,
          }}
          nextPosition={views.length}
          onClose={() => setDialog(null)}
          onCreated={(created) => {
            setDialog(null);
            if (created.kind === 'label') {
              notify(`Label "${created.label.name}" created`, 'ok');
              setLabels((current) => [...current.filter((entry) => entry.id !== created.label.id), created.label]);
              void refreshLabels();
            } else {
              notify(`View "${created.view.name}" saved`, 'ok');
              setViews((current) => [...current.filter((entry) => entry.id !== created.view.id), created.view]);
              void refreshViews();
              setView('mail');
              selectView(created.view.id);
            }
          }}
        />
      ) : null}

      <SettingsModal
        isOpen={settingsOpen}
        initialPage={settingsInitialPage}
        onClose={() => {
          setSettingsOpen(false);
          setSettingsInitialPage(undefined);
        }}
        activeAccountEmail={activeAccount?.email || defaultFrom}
        accounts={accounts}
        onAddAccount={() => {
          setSettingsOpen(false);
          setConnectOpen(true);
        }}
        onAccountsChange={() => void refreshAccounts()}
        onPrefsChange={setPrefs}
        onLabelsChange={() => void refreshLabels()}
        onSignOut={() => {
          setSettingsOpen(false);
          void signOut();
        }}
      />

      <div className="toast-wrap" aria-live="polite">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast${toast.kind === 'error' ? ' error' : toast.kind === 'ok' ? ' ok' : ''}`}>
            {toast.kind === 'error' ? <ShieldAlert size={13} aria-hidden /> : null}
            {toast.message}
            {toast.action ? (
              <button
                type="button"
                className="toast-action"
                onClick={() => {
                  dismissToast(toast.id);
                  void toast.action?.run();
                }}
              >
                {toast.action.label}
              </button>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}

interface ConnectModalProps {
  onClose: () => void;
  onConnected: (account: MailAccount) => void;
  notify: (message: string, kind?: NotifyKind) => void;
}

const FALLBACK_PROVIDERS: ExternalProviderInfo[] = [
  {
    id: 'google',
    label: 'Google / Gmail',
    provider: 'GMAIL_OAUTH',
    oauthEnabled: false,
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    smtpHost: 'smtp.gmail.com',
    smtpPort: 587,
    appPasswordUrl: 'https://myaccount.google.com/apppasswords',
  },
  {
    id: 'microsoft',
    label: 'Outlook / Microsoft 365',
    provider: 'OUTLOOK_GRAPH',
    oauthEnabled: false,
    imapHost: 'outlook.office365.com',
    imapPort: 993,
    smtpHost: 'smtp.office365.com',
    smtpPort: 587,
    appPasswordUrl: 'https://account.live.com/proofs/manage/additional',
  },
  {
    id: 'icloud',
    label: 'iCloud Mail',
    provider: 'CUSTOM_IMAP',
    oauthEnabled: false,
    imapHost: 'imap.mail.me.com',
    imapPort: 993,
    smtpHost: 'smtp.mail.me.com',
    smtpPort: 587,
    appPasswordUrl: 'https://appleid.apple.com/account/manage',
  },
  {
    id: 'yahoo',
    label: 'Yahoo Mail',
    provider: 'CUSTOM_IMAP',
    oauthEnabled: false,
    imapHost: 'imap.mail.yahoo.com',
    imapPort: 993,
    smtpHost: 'smtp.mail.yahoo.com',
    smtpPort: 587,
    appPasswordUrl: 'https://login.yahoo.com/myaccount/security/',
  },
  {
    id: 'imap',
    label: 'Other IMAP / Work Mail',
    provider: 'CUSTOM_IMAP',
    oauthEnabled: false,
    imapPort: 993,
    smtpPort: 587,
  },
];

function providerGlyph(id: ExternalProviderInfo['id']): string {
  switch (id) {
    case 'google':
      return 'G';
    case 'microsoft':
      return 'O';
    case 'icloud':
      return 'iC';
    case 'yahoo':
      return 'Y';
    default:
      return '@';
  }
}

function ConnectModal({ onClose, onConnected, notify }: ConnectModalProps) {
  const [presets, setPresets] = useState<ExternalProviderInfo[]>(FALLBACK_PROVIDERS);
  const [selected, setSelected] = useState<ExternalProviderInfo | null>(null);
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [imapHost, setImapHost] = useState('');
  const [smtpHost, setSmtpHost] = useState('');
  const [imapPort, setImapPort] = useState('993');
  const [smtpPort, setSmtpPort] = useState('587');
  const [testing, setTesting] = useState(false);
  const [testOk, setTestOk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    getAccountProviders()
      .then((list) => {
        if (alive && list.length > 0) setPresets(list);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const pickPreset = (preset: ExternalProviderInfo) => {
    setSelected(preset);
    setImapHost(preset.imapHost ?? '');
    setSmtpHost(preset.smtpHost ?? '');
    setImapPort(String(preset.imapPort || 993));
    setSmtpPort(String(preset.smtpPort || 587));
    setError(null);
    setTestOk(null);
  };

  const deriveHosts = (addr: string) => {
    if (!selected || selected.id !== 'imap') return;
    const domain = addr.split('@')[1]?.trim().toLowerCase();
    if (!domain || !domain.includes('.')) return;
    if (!imapHost) setImapHost(`imap.${domain}`);
    if (!smtpHost) setSmtpHost(`smtp.${domain}`);
  };

  const buildImapCreds = (): AccountCredentials | null => {
    const cleanEmail = email.trim();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setError('Enter a valid email address.');
      return null;
    }
    const domain = cleanEmail.split('@')[1]?.trim().toLowerCase() ?? '';
    const resolvedImap = imapHost.trim() || selected?.imapHost || (domain ? `imap.${domain}` : '');
    const resolvedSmtp = smtpHost.trim() || selected?.smtpHost || (domain ? `smtp.${domain}` : '');
    if (!resolvedImap) {
      setError('IMAP server host is required.');
      return null;
    }
    if (!password) {
      setError(selected?.appPasswordUrl ? 'Enter your app password.' : 'Enter your mailbox password.');
      return null;
    }
    return {
      imapHost: resolvedImap,
      imapPort: Number(imapPort) || 993,
      smtpHost: resolvedSmtp || resolvedImap,
      smtpPort: Number(smtpPort) || 587,
      username: cleanEmail,
      password,
    };
  };

  const startOAuth = async () => {
    if (!selected || (selected.id !== 'google' && selected.id !== 'microsoft')) return;
    setBusy(true);
    setError(null);
    try {
      const started = await startAccountOAuth(selected.id);
      if (typeof window !== 'undefined' && started.authUrl) {
        window.location.assign(started.authUrl);
      }
    } catch (cause) {
      const message = cause instanceof ApiError || cause instanceof Error ? cause.message : 'OAuth sign-in failed';
      setError(message);
      notify(message, 'error');
      setBusy(false);
    }
  };

  const runTest = async () => {
    if (testing || busy) return;
    setError(null);
    setTestOk(null);
    const creds = buildImapCreds();
    if (!creds) return;
    setTesting(true);
    try {
      const out = await testAccountConnection({ provider: 'CUSTOM_IMAP', credentials: creds });
      if (out.ok) setTestOk('Connection verified — IMAP & SMTP reachable.');
      else setError(out.imap?.error || out.smtp?.error || out.message || 'Could not reach mail server.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Connection test failed.');
    } finally {
      setTesting(false);
    }
  };

  const submit = useCallback(async () => {
    if (busy || !selected) return;
    setError(null);
    setTestOk(null);
    const creds = buildImapCreds();
    if (!creds) return;
    setBusy(true);
    try {
      const account = await connectAccount({
        provider: 'CUSTOM_IMAP',
        email: email.trim(),
        displayName: displayName.trim() || email.trim(),
        credentials: creds,
      });
      onConnected(account);
    } catch (cause) {
      const message = cause instanceof ApiError || cause instanceof Error ? cause.message : 'Connection failed';
      setError(message);
      notify(message, 'error');
    } finally {
      setBusy(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, displayName, email, imapHost, imapPort, notify, onConnected, password, selected, smtpHost, smtpPort]);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useDialogFocus(panelRef, () => {
    if (!busyRef.current) onClose();
  });

  const canOAuth = Boolean(selected && (selected.id === 'google' || selected.id === 'microsoft') && selected.oauthEnabled);

  return (
    <div className="overlay" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={panelRef} tabIndex={-1} className="modal narrow" role="dialog" aria-modal="true" aria-label="Add mail account">
        <div className="modal-head">
          <h2 className="modal-title">{selected ? selected.label : 'Add account'}</h2>
          <button type="button" className="act" onClick={onClose} aria-label="Close">
            <X size={16} aria-hidden />
          </button>
        </div>

        {!selected ? (
          <div className="modal-body">
            <p className="hint" style={{ marginTop: 0 }}>
              Link another mailbox to manage all your emails under your primary QuantMail account.
            </p>
            <div className="connect-providers">
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="connect-provider-card"
                  onClick={() => pickPreset(preset)}
                >
                  <span className="connect-provider-badge" aria-hidden>
                    {providerGlyph(preset.id)}
                  </span>
                  <span className="connect-provider-meta">
                    <strong>{preset.label}</strong>
                    <span>
                      {preset.oauthEnabled
                        ? '1-click sign-in'
                        : preset.id === 'imap'
                          ? 'Work or custom IMAP / SMTP server'
                          : 'Email & App Password (auto-configured)'}
                    </span>
                  </span>
                  <ChevronRight size={16} aria-hidden style={{ color: 'var(--dim)' }} />
                </button>
              ))}
            </div>
            <p className="hint">Credentials are encrypted with AES-256-GCM under your QuantMail account.</p>
          </div>
        ) : (
          <form
            noValidate
            className="modal-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <div className="modal-body">
              <button
                type="button"
                className="connect-back-btn"
                onClick={() => {
                  setSelected(null);
                  setError(null);
                  setTestOk(null);
                }}
              >
                <ChevronLeft size={14} aria-hidden />
                All providers
              </button>

              {canOAuth ? (
                <button
                  type="button"
                  className="btn primary"
                  style={{ width: '100%', minHeight: 44 }}
                  disabled={busy}
                  onClick={() => void startOAuth()}
                >
                  {busy ? <span className="spinner" aria-hidden /> : null}
                  Continue with {selected.id === 'google' ? 'Google' : 'Microsoft'}
                </button>
              ) : selected.id === 'google' || selected.id === 'microsoft' ? (
                <div className="connect-oauth-note">
                  Direct 1-click {selected.id === 'google' ? 'Google' : 'Microsoft'} sign-in unlocks as soon as OAuth keys are configured on this server. Connect now with your App Password — server settings are pre-filled automatically.
                </div>
              ) : null}

              <div className="field">
                <label htmlFor="connect-email">Email address</label>
                <input
                  id="connect-email"
                  className="input"
                  type="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  onBlur={() => deriveHosts(email)}
                  placeholder={selected.id === 'google' ? 'you@gmail.com' : selected.id === 'microsoft' ? 'you@outlook.com' : 'you@domain.com'}
                  autoComplete="email"
                  spellCheck={false}
                />
              </div>

              <div className="field">
                <label htmlFor="connect-pass">
                  {selected.appPasswordUrl ? 'App password' : 'Password'}
                </label>
                <div className="connect-pw-wrap">
                  <input
                    id="connect-pass"
                    className="input"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder={selected.appPasswordUrl ? '16-character app password' : 'Mailbox password'}
                    autoComplete="new-password"
                  />
                  <button
                    type="button"
                    className="connect-pw-toggle"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    onClick={() => setShowPassword((v) => !v)}
                  >
                    {showPassword ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
                  </button>
                </div>
                {selected.appPasswordUrl ? (
                  <a
                    href={selected.appPasswordUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hint"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--brand-hover)' }}
                  >
                    Create an App Password
                    <ExternalLink size={11} aria-hidden />
                  </a>
                ) : null}
              </div>

              <details className="connect-details" open={selected.id === 'imap'}>
                <summary>Server settings {selected.id === 'imap' ? '' : '(auto-filled)'}</summary>
                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="connect-imap">IMAP host</label>
                    <input
                      id="connect-imap"
                      className="input mono"
                      value={imapHost}
                      onChange={(event) => setImapHost(event.target.value)}
                      placeholder="imap.example.com"
                      spellCheck={false}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="connect-imap-port">IMAP port</label>
                    <input
                      id="connect-imap-port"
                      className="input mono"
                      value={imapPort}
                      onChange={(event) => setImapPort(event.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="connect-smtp">SMTP host</label>
                    <input
                      id="connect-smtp"
                      className="input mono"
                      value={smtpHost}
                      onChange={(event) => setSmtpHost(event.target.value)}
                      placeholder="smtp.example.com"
                      spellCheck={false}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="connect-smtp-port">SMTP port</label>
                    <input
                      id="connect-smtp-port"
                      className="input mono"
                      value={smtpPort}
                      onChange={(event) => setSmtpPort(event.target.value)}
                    />
                  </div>
                </div>
                <div className="field" style={{ marginTop: 8 }}>
                  <label htmlFor="connect-name">Display name (optional)</label>
                  <input
                    id="connect-name"
                    className="input"
                    value={displayName}
                    onChange={(event) => setDisplayName(event.target.value)}
                    placeholder="Personal Gmail"
                    autoComplete="off"
                  />
                </div>
              </details>

              {testOk ? <div className="connect-ok">{testOk}</div> : null}
              {error ? <div className="inline-error">{error}</div> : null}
            </div>
            <div className="modal-foot">
              <button type="submit" className="btn primary" disabled={busy || testing}>
                {busy ? <span className="spinner" aria-hidden /> : null}
                Connect
              </button>
              <button type="button" className="btn ghost" onClick={() => void runTest()} disabled={busy || testing}>
                {testing ? <span className="spinner" aria-hidden /> : null}
                Test connection
              </button>
              <span className="act-spacer" />
              <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

type CreatedEntity = { kind: 'label'; label: Label } | { kind: 'view'; view: MailView };

interface CreateDialogProps {
  kind: 'label' | 'view';
  searchFilters: ThreadFilters;
  nextPosition: number;
  onClose: () => void;
  onCreated: (created: CreatedEntity) => void;
}

function compactFilters(filters: ThreadFilters): ThreadFilters {
  const out: ThreadFilters = {};
  for (const [key, value] of Object.entries(filters) as Array<[keyof ThreadFilters, unknown]>) {
    if (value === undefined || value === '' || value === false) continue;
    (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

function describeFilters(filters: ThreadFilters): string[] {
  const parts: string[] = [];
  if (filters.folder) parts.push(`in:${filters.folder.toLowerCase()}`);
  if (filters.q) parts.push(`"${filters.q}"`);
  if (filters.from) parts.push(`from:${filters.from}`);
  if (filters.label) parts.push('has label');
  if (filters.unread) parts.push('unread');
  if (filters.hasAttachment) parts.push('has:attachment');
  if (filters.category) parts.push(`category:${filters.category.toLowerCase()}`);
  if (filters.focus) parts.push(filters.focus.toLowerCase());
  return parts;
}

function CreateDialog({ kind, searchFilters, nextPosition, onClose, onCreated }: CreateDialogProps) {
  const [name, setName] = useState('');
  const [color, setColor] = useState<LabelColor>('accent');
  const [fromRule, setFromRule] = useState('');
  const [sort, setSort] = useState<ViewSort>('newest');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const filters = useMemo(() => compactFilters(searchFilters), [searchFilters]);
  const filterParts = useMemo(() => describeFilters(filters), [filters]);
  const isLabel = kind === 'label';
  const title = isLabel ? 'Create label' : 'Save view';

  const submit = async () => {
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Name is required');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (isLabel) {
        const rule = fromRule.trim();
        const label = await createLabel({
          name: trimmed,
          color,
          rules: rule ? [{ field: 'from', op: 'contains', value: rule }] : undefined,
        });
        onCreated({ kind: 'label', label });
      } else {
        const view = await createView({ name: trimmed, filters, sort, position: nextPosition });
        onCreated({ kind: 'view', view });
      }
    } catch (cause) {
      setError(apiErrorMessage(cause, title));
      setBusy(false);
    }
  };

  const panelRef = useRef<HTMLDivElement | null>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useDialogFocus(panelRef, () => {
    if (!busyRef.current) onClose();
  });

  return (
    <div className="overlay" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && !busy && onClose()}>
      <div ref={panelRef} tabIndex={-1} className="modal narrow" role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2 className="modal-title">{title}</h2>
          <button type="button" className="btn ghost" onClick={onClose} aria-label="Close" disabled={busy}>
            <X size={14} aria-hidden />
          </button>
        </div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="modal-body">
            {error ? (
              <p className="mail-dialog-error" role="alert">
                {error}
              </p>
            ) : null}
            <label className="mail-dialog-field">
              <span>Name</span>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={64}
                placeholder={isLabel ? 'e.g. Receipts' : 'e.g. Unread from team'}
                autoFocus
                autoComplete="off"
                spellCheck={false}
              />
            </label>

            {isLabel ? (
              <>
                <div className="mail-dialog-field">
                  <span id="label-color-heading">Color</span>
                  <div className="color-swatches" role="radiogroup" aria-labelledby="label-color-heading">
                    {LABEL_COLORS.map((swatch) => (
                      <button
                        key={swatch}
                        type="button"
                        role="radio"
                        aria-checked={color === swatch}
                        aria-label={swatch}
                        className="color-swatch"
                        style={{ background: labelColorVar(swatch) }}
                        onClick={() => setColor(swatch)}
                      />
                    ))}
                  </div>
                </div>
                <label className="mail-dialog-field">
                  <span>Auto-apply to mail from (optional)</span>
                  <input
                    value={fromRule}
                    onChange={(event) => setFromRule(event.target.value)}
                    placeholder="name@company.com or company.com"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
              </>
            ) : (
              <>
                <div className="mail-dialog-field">
                  <span>Filters from current search</span>
                  <div className="nav-empty" style={{ padding: 0 }}>
                    {filterParts.length > 0 ? filterParts.join(' · ') : 'No filters: this view shows the inbox'}
                  </div>
                </div>
                <label className="mail-dialog-field">
                  <span>Sort</span>
                  <select value={sort} onChange={(event) => setSort(event.target.value as ViewSort)}>
                    <option value="newest">Newest first</option>
                    <option value="oldest">Oldest first</option>
                  </select>
                </label>
              </>
            )}
          </div>
          <div className="modal-foot">
            <button type="submit" className="btn primary" disabled={busy}>
              {busy ? <span className="spinner" aria-hidden /> : null}
              {isLabel ? 'Create' : 'Save view'}
            </button>
            <span className="act-spacer" />
            <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
