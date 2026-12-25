'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import {
  AlertCircle,
  ArrowLeftRight,
  Ban,
  Bell,
  Calendar,
  CalendarClock,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  Globe,
  LayoutGrid,
  ListFilter,
  Loader2,
  Lock,
  LogOut,
  Mail,
  Monitor,
  Moon,
  Palette,
  Pencil,
  PenLine,
  Plus,
  Reply,
  Search,
  Share2,
  Shield,
  Sparkles,
  Sun,
  Tag,
  Trash2,
  User,
  Users,
  X,
} from 'lucide-react';
import { ApiError, disconnectAccount, getStoredUser, startAccountOAuth, syncAccount, type AuthUser } from '@/lib/api';
import { accountHealth, needsReconnect, syncFailure, syncNotice } from '@/lib/mail-refresh';
import { resolveHoverActions, shortcutsEnabled } from '@/lib/api-mail';
import {
  applyLanguage,
  applyThemePrefs,
  blockSender,
  changePassword,
  createLabel,
  deleteLabel,
  downloadExport,
  errorMessage,
  fetchPrefs,
  isNotAvailable,
  isUnknownPrefError,
  LABEL_COLORS,
  listBlockedSenders,
  listLabels,
  MIN_PASSWORD_LENGTH,
  QUANT_DOMAIN,
  readThemePrefs,
  savePrefs,
  UNDO_SEND_MAX,
  unblockSender,
  updateLabel,
  type AutoReplyPrefs,
  type BlockedSender,
  type CalendarPrefs,
  type HoverActionKey,
  type Label,
  type LabelColor,
  type MailDensity,
  type MailPrefs,
  type ReadingPanePosition,
  type SearchPrefs,
  type SwipeAction,
  type ThemeMode,
  type ThemePrefs,
} from '@/lib/api-settings';
import { revokeOtherSessions } from '@/lib/api-security';
import SecuritySettings from './SecuritySettings';
import ReplaceImapForm from './settings/ReplaceImapForm';
import RulesPage from './settings/RulesPage';
import SharedCalendarsPage from './settings/SharedCalendarsPage';
import CalendarEventsPage from './settings/CalendarEventsPage';
import SearchSettingsPage, { SEARCH_DEFAULTS } from './settings/SearchSettingsPage';
import CustomDomainWizard from './settings/CustomDomainWizard';
import QuantyMcpPage from './settings/QuantyMcpPage';
import { useDialogFocus } from '@/lib/use-dialog-focus';

/* ------------------------------------------------------------------ */
/* Navigation model                                                    */
/* ------------------------------------------------------------------ */

type GroupKey = 'account' | 'quanty' | 'general' | 'mail' | 'calendar' | 'people';

export type SettingsPage =
  | 'account-profile'
  | 'account-security'
  | 'account-login-security'
  | 'account-accounts'
  | 'account-domain'
  | 'general-language'
  | 'general-appearance'
  | 'general-notifications'
  | 'general-accessibility'
  | 'general-privacy'
  | 'general-search'
  | 'general-quanty-mcp'
  | 'mail-layout'
  | 'mail-compose'
  | 'mail-autoreply'
  | 'mail-swipe'
  | 'mail-junk'
  | 'mail-labels'
  | 'mail-rules'
  | 'calendar-view'
  | 'calendar-events'
  | 'calendar-shared'
  | 'people-display';

type IconType = typeof User;

const GROUPS: Array<{ key: GroupKey; label: string }> = [
  { key: 'account', label: 'Account & security' },
  { key: 'quanty', label: 'Quanty & AI' },
  { key: 'general', label: 'General' },
  { key: 'mail', label: 'Mail' },
  { key: 'calendar', label: 'Calendar' },
  { key: 'people', label: 'People' },
];

interface PageDef {
  key: SettingsPage;
  group: GroupKey;
  label: string;
  /** Short secondary line shown under the label in the settings nav. */
  desc: string;
  icon: IconType;
  /** Extra words the settings search matches besides the label and description. */
  keywords: string;
}

const PAGES: PageDef[] = [
  { key: 'account-profile', group: 'account', label: 'Your account', desc: 'Profile and sign out', icon: User, keywords: 'profile name address email recovery sign out' },
  { key: 'account-accounts', group: 'account', label: 'Mail accounts', desc: 'Connected mailboxes', icon: Mail, keywords: 'connected accounts add account mailbox' },
  { key: 'account-security', group: 'account', label: 'Password', desc: 'Change sign-in password', icon: Lock, keywords: 'security change password sign in' },
  { key: 'account-login-security', group: 'account', label: 'Security', desc: 'Sessions and passkeys', icon: Shield, keywords: 'security sessions devices passkeys sign out' },
  { key: 'account-domain', group: 'account', label: 'Custom domain', desc: 'DNS, SPF, DKIM, DMARC', icon: Globe, keywords: 'custom domain dns mx spf dkim dmarc verify api key app password sender' },
  { key: 'general-quanty-mcp', group: 'quanty', label: 'Quanty & MCP', desc: 'AI assistant, tools, API keys', icon: Sparkles, keywords: 'quanty mcp ai assistant agent connector api key tools approval' },
  { key: 'general-language', group: 'general', label: 'Language and time', desc: 'Language and time zone', icon: Globe, keywords: 'language time zone region locale' },
  { key: 'general-appearance', group: 'general', label: 'Appearance', desc: 'Theme and density', icon: Palette, keywords: 'theme light dark system density roomy compact cozy comfortable' },
  { key: 'general-notifications', group: 'general', label: 'Notifications', desc: 'Alerts and quiet hours', icon: Bell, keywords: 'sound desktop do not disturb dnd alerts' },
  { key: 'general-accessibility', group: 'general', label: 'Accessibility', desc: 'Contrast and shortcuts', icon: Eye, keywords: 'high contrast keyboard shortcuts' },
  { key: 'general-privacy', group: 'general', label: 'Privacy and data', desc: 'Export and data controls', icon: Shield, keywords: 'export download data privacy' },
  { key: 'general-search', group: 'general', label: 'Search', desc: 'History and search scope', icon: Search, keywords: 'search scope history deleted items recent searches clear' },
  { key: 'mail-layout', group: 'mail', label: 'Layout', desc: 'Reading pane and inbox', icon: LayoutGrid, keywords: 'focused inbox conversation reading pane hover actions' },
  { key: 'mail-compose', group: 'mail', label: 'Compose and reply', desc: 'Signature and undo send', icon: PenLine, keywords: 'signature undo send' },
  { key: 'mail-autoreply', group: 'mail', label: 'Automatic replies', desc: 'Out of office replies', icon: Reply, keywords: 'out of office vacation auto reply' },
  { key: 'mail-swipe', group: 'mail', label: 'Swipe actions', desc: 'Swipe gestures', icon: ArrowLeftRight, keywords: 'swipe left right archive delete' },
  { key: 'mail-junk', group: 'mail', label: 'Junk email', desc: 'Blocked senders and spam', icon: Ban, keywords: 'blocked senders spam block address domain' },
  { key: 'mail-labels', group: 'mail', label: 'Labels', desc: 'Colors and categories', icon: Tag, keywords: 'labels colour color categories' },
  { key: 'mail-rules', group: 'mail', label: 'Rules', desc: 'Filters and auto-sort', icon: ListFilter, keywords: 'rules filters automatic sort move label flag forward inbox rule' },
  { key: 'calendar-view', group: 'calendar', label: 'View', desc: 'Week start and work hours', icon: Calendar, keywords: 'week start work hours work days default view time zone' },
  { key: 'calendar-events', group: 'calendar', label: 'Events', desc: 'Durations and reminders', icon: CalendarClock, keywords: 'event duration length reminder declined invitations week numbers' },
  { key: 'calendar-shared', group: 'calendar', label: 'Shared calendars', desc: 'Sharing and permissions', icon: Share2, keywords: 'share calendar permission view edit shared with me delegate' },
  { key: 'people-display', group: 'people', label: 'Display', desc: 'Name order and contacts', icon: Users, keywords: 'name order first last contacts' },
];

const PAGE_KEYS = new Set<string>(PAGES.map((p) => p.key));

function isPageKey(value: string | undefined): value is SettingsPage {
  return typeof value === 'string' && PAGE_KEYS.has(value);
}

/* ------------------------------------------------------------------ */
/* Option lists                                                        */
/* ------------------------------------------------------------------ */

const THEMES: Array<{ value: ThemeMode; label: string; icon: typeof Sun }> = [
  { value: 'system', label: 'Obsidian (Default)', icon: Monitor },
  { value: 'dark', label: 'Obsidian Dark', icon: Moon },
  { value: 'light', label: 'Light', icon: Sun },
];

const DENSITIES: Array<{ value: MailDensity; label: string; desc: string }> = [
  { value: 'roomy', label: 'Roomy', desc: 'Extra space' },
  { value: 'comfortable', label: 'Comfortable', desc: 'Most space' },
  { value: 'cozy', label: 'Cozy', desc: 'Balanced' },
  { value: 'compact', label: 'Compact', desc: 'Most messages' },
];

const READING_PANES: Array<{ value: ReadingPanePosition; label: string }> = [
  { value: 'right', label: 'Right' },
  { value: 'bottom', label: 'Bottom' },
  { value: 'off', label: 'Off' },
];

const SWIPE_OPTIONS: Array<{ value: SwipeAction; label: string }> = [
  { value: 'archive', label: 'Archive' },
  { value: 'delete', label: 'Delete' },
  { value: 'flag', label: 'Flag' },
  { value: 'read', label: 'Mark read / unread' },
  { value: 'move', label: 'Move' },
  { value: 'snooze', label: 'Snooze' },
  { value: 'none', label: 'None' },
];

const HOVER_OPTIONS: Array<{ key: HoverActionKey; label: string }> = [
  { key: 'archive', label: 'Archive' },
  { key: 'trash', label: 'Delete' },
  { key: 'read', label: 'Read / unread' },
  { key: 'snooze', label: 'Snooze' },
  { key: 'label', label: 'Label' },
  { key: 'flag', label: 'Flag' },
];

const LANGUAGES: Array<{ value: string; label: string }> = [
  { value: 'en', label: 'English' },
  { value: 'en-GB', label: 'English (United Kingdom)' },
  { value: 'hi', label: 'हिन्दी (Hindi)' },
  { value: 'es', label: 'Español' },
  { value: 'fr', label: 'Français' },
  { value: 'de', label: 'Deutsch' },
  { value: 'pt-BR', label: 'Português (Brasil)' },
  { value: 'ja', label: '日本語' },
];

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const CALENDAR_VIEWS: Array<{ value: CalendarPrefs['defaultView']; label: string }> = [
  { value: 'day', label: 'Day' },
  { value: 'workweek', label: 'Work week' },
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
];

const DEFAULT_CALENDAR: CalendarPrefs = {
  weekStart: 0,
  workDays: [1, 2, 3, 4, 5],
  workStart: '09:00',
  workEnd: '17:00',
  defaultView: 'week',
};

const DEFAULT_AUTO_REPLY: AutoReplyPrefs = {
  enabled: false,
  internalMessage: '',
  externalMessage: '',
  externalAudience: 'contacts',
};

const UNDO_BASE = [0, 5, 10, 20, 30, 45, UNDO_SEND_MAX];

/* ------------------------------------------------------------------ */
/* Props                                                               */
/* ------------------------------------------------------------------ */

export interface SettingsAccount {
  accountId: string;
  email: string;
  displayName: string;
  provider?: string;
  status?: string;
  needsReauth?: boolean;
  syncCursor?: { lastSyncedAt?: string; syncedMessageCount: number; lastError?: string | null; hasMore?: boolean };
}

export interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  activeAccountEmail: string;
  accounts: SettingsAccount[];
  onSignOut?: () => void;
  onAddAccount?: () => void;
  onAccountsChange?: () => void;
  /** Called with the server's merged prefs after every successful save. */
  onPrefsChange?: (prefs: MailPrefs) => void;
  /** Called after a label is created, renamed, recoloured or deleted. */
  onLabelsChange?: () => void;
  /** Page to show when the dialog opens, for example `mail-compose`. Defaults to the account page. */
  initialPage?: SettingsPage;
}

interface Toast {
  text: string;
  kind: 'ok' | 'error';
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  const first = parts[0]?.[0] ?? '';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return (first + last).toUpperCase() || '?';
}

function labelColorKey(color: string | undefined): LabelColor {
  return (LABEL_COLORS as readonly string[]).includes(color ?? '') ? (color as LabelColor) : 'accent';
}

function providerName(provider: string | undefined): string {
  switch (provider) {
    case 'QUANT_MOX':
      return 'QuantMail';
    case 'GMAIL_OAUTH':
      return 'Gmail';
    case 'OUTLOOK_GRAPH':
      return 'Outlook';
    case 'CUSTOM_IMAP':
      return 'IMAP';
    default:
      return 'Connected mailbox';
  }
}

function timeZoneList(current: string | undefined): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  let list: string[] = [];
  try {
    list = intl.supportedValuesOf?.('timeZone') ?? [];
  } catch {
    list = [];
  }
  const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const set = new Set<string>(list.length > 0 ? list : ['UTC']);
  if (detected) set.add(detected);
  if (current) set.add(current);
  return Array.from(set).sort();
}

/** ISO string -> value for <input type="datetime-local">. */
function toLocalInput(iso: string | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fromLocalInput(value: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/* ------------------------------------------------------------------ */
/* Small building blocks                                               */
/* ------------------------------------------------------------------ */

function Row({ title, desc, children }: { title: ReactNode; desc?: ReactNode; children?: ReactNode }) {
  return (
    <div className="qs-row">
      <div className="qs-row-text">
        <div className="qs-row-title">{title}</div>
        {desc ? <div className="qs-row-desc">{desc}</div> : null}
      </div>
      {children ? <div className="qs-row-control">{children}</div> : null}
    </div>
  );
}

function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="qs-switch"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

function Segment<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (next: T) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <div className="qs-segment" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          disabled={disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function LoadError({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div className="qs-banner error" role="alert">
      <AlertCircle aria-hidden />
      <span>{text}</span>
      <button type="button" className="qs-btn sm" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}

function Loading({ text }: { text: string }) {
  return (
    <div className="qs-loading" role="status">
      <Loader2 size={16} className="qs-spin" aria-hidden />
      {text}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Component                                                           */
/* ------------------------------------------------------------------ */

export default function SettingsModal({
  isOpen,
  onClose,
  activeAccountEmail,
  accounts,
  onSignOut,
  onAddAccount,
  onAccountsChange,
  onPrefsChange,
  onLabelsChange,
  initialPage,
}: SettingsModalProps) {
  const [page, setPage] = useState<SettingsPage>(isPageKey(initialPage) ? initialPage : 'account-profile');
  const [query, setQuery] = useState('');
  // Narrow screens show one pane at a time: the section list, then the chosen page.
  const [mobilePane, setMobilePane] = useState<'nav' | 'content'>(isPageKey(initialPage) ? 'content' : 'nav');
  const [user, setUser] = useState<AuthUser | null>(null);
  const [theme, setTheme] = useState<ThemePrefs>({ theme: 'system', highContrast: false });

  const [prefs, setPrefs] = useState<MailPrefs | null>(null);
  const [prefsError, setPrefsError] = useState<string | null>(null);
  const [savingPref, setSavingPref] = useState(false);
  const prefsRef = useRef<MailPrefs | null>(null);

  const [signature, setSignature] = useState('');
  const [signatureDirty, setSignatureDirty] = useState(false);
  const [auto, setAuto] = useState<AutoReplyPrefs>(DEFAULT_AUTO_REPLY);
  const [autoDirty, setAutoDirty] = useState(false);

  const [labels, setLabels] = useState<Label[] | null>(null);
  const [labelsError, setLabelsError] = useState<string | null>(null);
  const [newLabel, setNewLabel] = useState('');
  const [newLabelColor, setNewLabelColor] = useState<LabelColor>('accent');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editColor, setEditColor] = useState<LabelColor>('accent');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [blocked, setBlocked] = useState<BlockedSender[] | null>(null);
  const [blockedError, setBlockedError] = useState<string | null>(null);
  const [newBlocked, setNewBlocked] = useState('');

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [signOutOtherDevices, setSignOutOtherDevices] = useState(true);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const toastTimer = useRef<number | null>(null);

  const [busyAccounts, setBusyAccounts] = useState<Set<string>>(() => new Set());
  const [replacingAccountId, setReplacingAccountId] = useState<string | null>(null);
  const runAccountAction = useCallback(async (accountId: string, task: () => Promise<void>) => {
    let started = false;
    setBusyAccounts((current) => {
      if (current.has(accountId)) return current;
      started = true;
      return new Set(current).add(accountId);
    });
    await Promise.resolve();
    if (!started) return;
    try {
      await task();
    } finally {
      setBusyAccounts((current) => {
        const next = new Set(current);
        next.delete(accountId);
        return next;
      });
    }
  }, []);

  const showToast = useCallback((text: string, kind: Toast['kind'] = 'ok') => {
    setToast({ text, kind });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3000);
  }, []);

  useEffect(
    () => () => {
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    },
    [],
  );

  useEffect(() => {
    prefsRef.current = prefs;
  }, [prefs]);

  const loadPrefs = useCallback(async () => {
    setPrefsError(null);
    try {
      const loaded = await fetchPrefs();
      setPrefs(loaded);
      // The server is the source of truth; bring this device in line with it.
      if (loaded.theme || typeof loaded.highContrast === 'boolean') {
        setTheme(applyThemePrefs({ theme: loaded.theme, highContrast: loaded.highContrast }));
      }
    } catch (err) {
      setPrefsError(errorMessage(err, 'Couldn’t load your preferences.'));
    }
  }, []);

  const loadLabels = useCallback(async () => {
    setLabelsError(null);
    try {
      setLabels(await listLabels());
    } catch (err) {
      if (isNotAvailable(err)) setLabels([]);
      else setLabelsError(errorMessage(err, 'Couldn’t load labels.'));
    }
  }, []);

  const loadBlocked = useCallback(async () => {
    setBlockedError(null);
    try {
      setBlocked(await listBlockedSenders());
    } catch (err) {
      if (isNotAvailable(err)) setBlocked([]);
      else setBlockedError(errorMessage(err, 'Couldn’t load blocked senders.'));
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setUser(getStoredUser());
    setTheme(readThemePrefs());
    setEditingId(null);
    setConfirmDeleteId(null);
    setQuery('');
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setSignOutOtherDevices(true);
    setPasswordError(null);
    setSignatureDirty(false);
    setAutoDirty(false);
    if (isPageKey(initialPage)) {
      setPage(initialPage);
      setMobilePane('content');
    } else {
      setMobilePane('nav');
    }
    void loadPrefs();
    void loadLabels();
    void loadBlocked();
    window.setTimeout(() => dialogRef.current?.focus(), 0);
  }, [initialPage, isOpen, loadBlocked, loadLabels, loadPrefs]);

  // Keep the editable drafts in step with the server copy until the user edits them.
  useEffect(() => {
    if (!prefs) return;
    if (!signatureDirty) setSignature(typeof prefs.signature === 'string' ? prefs.signature : '');
    if (!autoDirty) setAuto({ ...DEFAULT_AUTO_REPLY, ...(prefs.autoReply ?? {}) });
  }, [autoDirty, prefs, signatureDirty]);

  const savePref = useCallback(
    async (patch: Partial<MailPrefs>): Promise<boolean> => {
      const previous = prefsRef.current;
      setPrefs((current) => ({ ...(current ?? {}), ...patch }));
      setSavingPref(true);
      try {
        const saved = await savePrefs(patch);
        const merged: MailPrefs = { ...(previous ?? {}), ...patch, ...saved };
        setPrefs(merged);
        onPrefsChange?.(merged);
        showToast('Saved');
        return true;
      } catch (err) {
        setPrefs(previous);
        if (isUnknownPrefError(err)) {
          showToast('This server doesn’t support that setting yet.', 'error');
        } else {
          showToast(errorMessage(err, 'Couldn’t save that setting.'), 'error');
        }
        return false;
      } finally {
        setSavingPref(false);
      }
    },
    [onPrefsChange, showToast],
  );

  const chooseTheme = useCallback(
    (next: Partial<ThemePrefs>) => {
      setTheme(applyThemePrefs(next));
      void savePref(next);
    },
    [savePref],
  );

  const toggleHoverAction = useCallback(
    (key: HoverActionKey) => {
      const current = resolveHoverActions(prefsRef.current);
      const next = current.includes(key) ? current.filter((k) => k !== key) : [...current, key];
      if (next.length === 0) {
        showToast('Keep at least one hover action.', 'error');
        return;
      }
      const ordered = HOVER_OPTIONS.map((o) => o.key).filter((k) => next.includes(k));
      void savePref({ hoverActions: ordered });
    },
    [savePref, showToast],
  );

  const saveCalendar = useCallback(
    (patch: Partial<CalendarPrefs>) => {
      const base: CalendarPrefs = { ...DEFAULT_CALENDAR, ...(prefsRef.current?.calendar ?? {}) };
      void savePref({ calendar: { ...base, ...patch } });
    },
    [savePref],
  );

  const saveSignature = useCallback(async () => {
    const ok = await savePref({ signature });
    if (ok) setSignatureDirty(false);
  }, [savePref, signature]);

  const saveAutoReply = useCallback(async () => {
    if (auto.enabled && auto.start && auto.end && new Date(auto.end).getTime() <= new Date(auto.start).getTime()) {
      showToast('The end time must be after the start time.', 'error');
      return;
    }
    const ok = await savePref({ autoReply: auto });
    if (ok) setAutoDirty(false);
  }, [auto, savePref, showToast]);

  const editAuto = useCallback((patch: Partial<AutoReplyPrefs>) => {
    setAuto((current) => ({ ...current, ...patch }));
    setAutoDirty(true);
  }, []);

  const submitPassword = useCallback(async () => {
    setPasswordError(null);
    if (newPassword !== confirmPassword) {
      setPasswordError('The new passwords don’t match.');
      return;
    }
    setBusy('password');
    try {
      await changePassword(currentPassword, newPassword);
      let revokeFailed = false;
      if (signOutOtherDevices) {
        try {
          await revokeOtherSessions();
        } catch {
          revokeFailed = true;
        }
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      showToast(
        revokeFailed
          ? 'Your password was changed, but other devices could not be signed out. Try again from Security.'
          : 'Password changed',
        revokeFailed ? 'error' : 'ok',
      );
    } catch (err) {
      setPasswordError(errorMessage(err, 'Couldn’t change your password.'));
    } finally {
      setBusy(null);
    }
  }, [confirmPassword, currentPassword, newPassword, showToast, signOutOtherDevices]);

  const addLabel = useCallback(async () => {
    const name = newLabel.trim();
    if (!name) return;
    setBusy('label:new');
    try {
      const created = await createLabel({ name, color: newLabelColor });
      setLabels((current) => [...(current ?? []), created]);
      setNewLabel('');
      onLabelsChange?.();
      showToast(`Label “${created.name}” created`);
    } catch (err) {
      showToast(errorMessage(err, 'Couldn’t create the label.'), 'error');
    } finally {
      setBusy(null);
    }
  }, [newLabel, newLabelColor, onLabelsChange, showToast]);

  const saveLabelEdit = useCallback(
    async (label: Label) => {
      const name = editName.trim();
      if (!name) return;
      setBusy(`label:${label.id}`);
      try {
        const updated = await updateLabel(label.id, { name, color: editColor });
        setLabels((current) =>
          (current ?? []).map((l) => (l.id === label.id ? (updated ?? { ...l, name, color: editColor }) : l)),
        );
        setEditingId(null);
        onLabelsChange?.();
        showToast('Label updated');
      } catch (err) {
        showToast(errorMessage(err, 'Couldn’t update the label.'), 'error');
      } finally {
        setBusy(null);
      }
    },
    [editColor, editName, onLabelsChange, showToast],
  );

  const removeLabel = useCallback(
    async (label: Label) => {
      setBusy(`label:${label.id}`);
      try {
        await deleteLabel(label.id);
        setLabels((current) => (current ?? []).filter((l) => l.id !== label.id));
        setConfirmDeleteId(null);
        onLabelsChange?.();
        showToast(`Label “${label.name}” deleted`);
      } catch (err) {
        showToast(errorMessage(err, 'Couldn’t delete the label.'), 'error');
      } finally {
        setBusy(null);
      }
    },
    [onLabelsChange, showToast],
  );

  const addBlocked = useCallback(async () => {
    const value = newBlocked.trim();
    if (!value) return;
    setBusy('blocked:new');
    try {
      await blockSender(value);
      setNewBlocked('');
      await loadBlocked();
      showToast(`Blocked ${value.toLowerCase()}`);
    } catch (err) {
      showToast(errorMessage(err, 'Couldn’t block that sender.'), 'error');
    } finally {
      setBusy(null);
    }
  }, [loadBlocked, newBlocked, showToast]);

  const removeBlocked = useCallback(
    async (address: string) => {
      setBusy(`blocked:${address}`);
      try {
        await unblockSender(address);
        setBlocked((current) => (current ?? []).filter((b) => b.address !== address));
        showToast(`Unblocked ${address}`);
      } catch (err) {
        showToast(errorMessage(err, 'Couldn’t unblock that sender.'), 'error');
      } finally {
        setBusy(null);
      }
    },
    [showToast],
  );

  const exportData = useCallback(async () => {
    setBusy('export');
    try {
      await downloadExport();
      showToast('Export downloaded');
    } catch (err) {
      showToast(errorMessage(err, 'Couldn’t export your data.'), 'error');
    } finally {
      setBusy(null);
    }
  }, [showToast]);

  const onBackdrop = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (event.target === event.currentTarget) onClose();
    },
    [onClose],
  );

  const handleEscape = useCallback(() => {
    if (query) setQuery('');
    else if (editingId) setEditingId(null);
    else if (confirmDeleteId) setConfirmDeleteId(null);
    else onClose();
    }, [confirmDeleteId, editingId, onClose, query]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      handleEscape();
    },
    [handleEscape],
  );

  // Switching panes on a narrow screen hides the control that had focus; keep focus inside
  // the dialog so Escape and Tab keep working.
  useEffect(() => {
    const active = document.activeElement as HTMLElement | null;
    if (!active || active === document.body || active.offsetParent === null) {
      dialogRef.current?.focus();
    }
  }, [mobilePane, page]);

  // Focus into the settings dialog on open, trap Tab, and close on Escape.
  useDialogFocus(dialogRef, handleEscape, '.qs-search input', isOpen);

  // A confirm dialog can return focus to a button that no longer exists (e.g. a revoked device
  // row), leaving focus on <body>, outside this dialog's key handler. Catch keys that land outside
  // the overlay: Escape runs the normal close cascade, and any key pulls focus back into the dialog.
  const onKeyDownRef = useRef(onKeyDown);
  onKeyDownRef.current = onKeyDown;
  useEffect(() => {
    if (!isOpen) return;
    const onWindowKey = (event: globalThis.KeyboardEvent) => {
      const target = event.target as Element | null;
      if (target && typeof target.closest === 'function' && target.closest('.qs-overlay')) return;
      // Another modal (such as a confirm dialog or rule dialog) is on top and owns the keyboard.
      if (document.querySelector('[role="alertdialog"], .qr-dialog')) return;
      dialogRef.current?.focus();
      if (event.key === 'Escape') {
        onKeyDownRef.current(event as unknown as KeyboardEvent<HTMLDivElement>);
      }
    };
    window.addEventListener('keydown', onWindowKey);
    return () => window.removeEventListener('keydown', onWindowKey);
  }, [isOpen]);

  const calendarTimeZone = prefs?.calendar?.timeZone;
  const zones = useMemo(() => timeZoneList(calendarTimeZone), [calendarTimeZone]);

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return PAGES;
    const words = needle.split(/\s+/);
    return PAGES.filter((p) => {
      const hay = `${p.label} ${p.desc} ${p.keywords} ${GROUPS.find((g) => g.key === p.group)?.label ?? ''}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [query]);

  if (!isOpen) return null;

  const handle = user?.handle ?? '';
  const displayName = user?.name || handle || 'Your account';
  const address = activeAccountEmail || (handle ? `${handle}@${QUANT_DOMAIN}` : '');
  const recovery = user?.email && user.email.toLowerCase() !== address.toLowerCase() ? user.email : '';
  const active = PAGES.find((p) => p.key === page) ?? PAGES[0]!;
  const activeGroup = GROUPS.find((g) => g.key === active.group)?.label ?? '';
  const hoverActions = resolveHoverActions(prefs);
  const prefsPending = !prefs && !prefsError;
  const calendar: CalendarPrefs = { ...DEFAULT_CALENDAR, ...(prefs?.calendar ?? {}) };

  const withPrefs = (render: (loaded: MailPrefs) => ReactNode): ReactNode => {
    if (prefsError) return <LoadError text={prefsError} onRetry={() => void loadPrefs()} />;
    if (!prefs || prefsPending) return <Loading text="Loading preferences…" />;
    return render(prefs);
  };

  /* ---------------- Account ---------------- */

  const renderProfile = () => (
    <>
      <div className="qs-account-row">
        <span className="qs-avatar lg" aria-hidden>
          {initialsOf(displayName)}
        </span>
        <div className="meta">
          <div>{displayName}</div>
          <div>{address || 'No address'}</div>
        </div>
      </div>
      <Row title="QuantMail address" desc="People send mail to this address.">
        <span className="qs-row-desc">{address || '—'}</span>
      </Row>
      {recovery ? (
        <Row title="Recovery email" desc="Used to verify it’s you if you lose access.">
          <span className="qs-row-desc">{recovery}</span>
        </Row>
      ) : null}
      {onSignOut ? (
        <Row title="Sign out" desc="Sign out of QuantMail on this device.">
          <button type="button" className="qs-btn danger" onClick={onSignOut}>
            <LogOut aria-hidden />
            Sign out
          </button>
        </Row>
      ) : null}
    </>
  );

  const renderSecurity = () => (
    <form
      className="qs-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submitPassword();
      }}
    >
      <p className="qs-row-desc">
        Use at least {MIN_PASSWORD_LENGTH} characters. You stay signed in on this device after changing it.
      </p>
      <input
        type="text"
        name="username"
        autoComplete="username"
        value={address}
        readOnly
        hidden
        aria-hidden
        tabIndex={-1}
      />
      <label className="qs-field">
        <span>Current password</span>
        <input
          className="qs-input"
          type="password"
          autoComplete="current-password"
          value={currentPassword}
          onChange={(event) => setCurrentPassword(event.target.value)}
        />
      </label>
      <label className="qs-field">
        <span>New password</span>
        <input
          className="qs-input"
          type="password"
          autoComplete="new-password"
          value={newPassword}
          onChange={(event) => setNewPassword(event.target.value)}
        />
      </label>
      <label className="qs-field">
        <span>Confirm new password</span>
        <input
          className="qs-input"
          type="password"
          autoComplete="new-password"
          aria-invalid={Boolean(passwordError) && newPassword !== confirmPassword}
          value={confirmPassword}
          onChange={(event) => setConfirmPassword(event.target.value)}
        />
      </label>
      <label className="qs-inline">
        <input
          type="checkbox"
          checked={signOutOtherDevices}
          disabled={busy === 'password'}
          onChange={(event) => setSignOutOtherDevices(event.target.checked)}
        />
        <span>Sign out of other devices</span>
      </label>
      {passwordError ? (
        <div className="qs-field-error" role="alert">
          {passwordError}
        </div>
      ) : null}
      <div>
        <button
          type="submit"
          className="qs-btn primary"
          disabled={busy === 'password' || !currentPassword || !newPassword || !confirmPassword}
        >
          {busy === 'password' ? <Loader2 className="qs-spin" aria-hidden /> : null}
          Change password
        </button>
      </div>
    </form>
  );

  const renderSecuritySettings = () => <SecuritySettings />;

  const renderCustomDomain = () => <CustomDomainWizard />;

  const renderAccounts = () => {
    const sovereignEmail = handle ? `${handle.toLowerCase()}@quantmail.in` : '';
    const primary =
      accounts.find((a) => a.provider === 'QUANT_MOX' && sovereignEmail && a.email.toLowerCase() === sovereignEmail) ??
      accounts.find((a) => a.provider === 'QUANT_MOX') ??
      null;
    const linked = accounts.filter((a) => !primary || a.accountId !== primary.accountId);
    const primaryEmail = primary?.email || address || sovereignEmail;

    return (
      <>
        <div className="qs-section-title">Primary account</div>
        <div className="qs-account-row">
          <span className="qs-avatar" aria-hidden>
            {initialsOf(primary?.displayName || displayName || primaryEmail)}
          </span>
          <div className="meta">
            <div>{primaryEmail || 'Primary mailbox'}</div>
            <div>Controls connected accounts &amp; Quanty MCP permissions</div>
          </div>
          <span className="qa-role-pill">Primary</span>
        </div>

        <div className="qs-section-title" style={{ marginTop: 18 }}>
          Connected accounts
        </div>
        {linked.length === 0 ? (
          <div className="qs-empty">
            Connect Gmail, Outlook, iCloud, or IMAP mailboxes to control them under this QuantMail account.
          </div>
        ) : (
          linked.map((account) => (
            <div key={account.accountId}>
              <div className="qs-account-row">
              <span className="qs-avatar" aria-hidden>
                {initialsOf(account.displayName || account.email)}
              </span>
              <div className="meta">
                <div>{account.email}</div>
                <div>
                  {providerName(account.provider)} · {accountHealth(account)}
                </div>
              </div>
              {needsReconnect(account) || account.status === 'SYNC_ERROR' ? (
                <span className="qs-status error">{needsReconnect(account) ? 'Reconnect' : 'Sync error'}</span>
              ) : null}
              <div className="qs-account-actions">
                {needsReconnect(account) && (account.provider === 'GMAIL_OAUTH' || account.provider === 'OUTLOOK_GRAPH') ? (
                  <button
                    type="button"
                    className="qs-btn sm"
                    disabled={busyAccounts.has(account.accountId)}
                    onClick={() =>
                      void runAccountAction(account.accountId, async () => {
                        try {
                          const started = await startAccountOAuth(account.provider === 'GMAIL_OAUTH' ? 'google' : 'microsoft');
                          window.location.assign(started.authUrl);
                        } catch (err) {
                          showToast(syncFailure(err instanceof ApiError ? err : undefined), 'error');
                        }
                      })
                    }
                  >
                    Reconnect
                  </button>
                ) : null}
                {account.provider === 'CUSTOM_IMAP' ? (
                  <button
                    type="button"
                    className="qs-btn sm"
                    disabled={busyAccounts.has(account.accountId)}
                    aria-expanded={replacingAccountId === account.accountId}
                    onClick={() => setReplacingAccountId((current) => (current === account.accountId ? null : account.accountId))}
                  >
                    {needsReconnect(account) ? 'Reconnect' : 'Update password'}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="qs-btn sm"
                  disabled={busyAccounts.has(account.accountId) || needsReconnect(account)}
                  aria-busy={busyAccounts.has(account.accountId)}
                  onClick={() =>
                    void runAccountAction(account.accountId, async () => {
                      try {
                        showToast(`${account.email}: ${syncNotice(await syncAccount(account.accountId))}`, 'ok');
                      } catch (err) {
                        showToast(syncFailure(err), 'error');
                      } finally {
                        onAccountsChange?.();
                      }
                    })
                  }
                >
                  {busyAccounts.has(account.accountId) ? 'Syncing…' : 'Sync'}
                </button>
                <button
                  type="button"
                  className="qs-btn sm danger"
                  onClick={() => {
                    void disconnectAccount(account.accountId)
                      .then(() => {
                        showToast(`Disconnected ${account.email}`, 'ok');
                        onAccountsChange?.();
                      })
                      .catch((err) => showToast(err instanceof Error ? err.message : 'Disconnect failed', 'error'));
                  }}
                >
                  Remove
                </button>
              </div>
              </div>
              {replacingAccountId === account.accountId ? (
                <ReplaceImapForm
                  account={account}
                  onCancel={() => setReplacingAccountId(null)}
                  onReplaced={() => {
                    setReplacingAccountId(null);
                    showToast(`${account.email}: credentials updated`, 'ok');
                    onAccountsChange?.();
                  }}
                />
              ) : null}
            </div>
          ))
        )}
        {onAddAccount ? (
          <div style={{ marginTop: 12 }}>
            <button type="button" className="qs-btn primary" onClick={onAddAccount}>
              <Plus aria-hidden />
              Add account
            </button>
          </div>
        ) : null}
      </>
    );
  };

  /* ---------------- General ---------------- */

  const renderLanguage = () =>
    withPrefs((loaded) => (
      <>
        <Row title="Language" desc="The language used for QuantMail menus and dates.">
          <select
            className="qs-select"
            aria-label="Language"
            value={loaded.language ?? 'en'}
            disabled={savingPref}
            onChange={(event) => {
              applyLanguage(event.target.value);
              void savePref({ language: event.target.value });
            }}
          >
            {LANGUAGES.some((l) => l.value === (loaded.language ?? 'en')) ? null : (
              <option value={loaded.language}>{loaded.language}</option>
            )}
            {LANGUAGES.map((language) => (
              <option key={language.value} value={language.value}>
                {language.label}
              </option>
            ))}
          </select>
        </Row>
        <Row title="Time zone" desc="Used for times in mail and the calendar.">
          <select
            className="qs-select"
            aria-label="Time zone"
            value={calendar.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone}
            disabled={savingPref}
            onChange={(event) => saveCalendar({ timeZone: event.target.value })}
          >
            {zones.map((zone) => (
              <option key={zone} value={zone}>
                {zone.replace(/_/g, ' ')}
              </option>
            ))}
          </select>
        </Row>
      </>
    ));

  const renderAppearance = () =>
    withPrefs((loaded) => (
      <>
        <div className="qs-row stack">
          <div className="qs-row-text">
            <div className="qs-row-title">Theme</div>
            <div className="qs-row-desc">Obsidian Dark is the default flagship theme. Switch to Light anytime.</div>
          </div>
          <div className="qs-theme-tiles" role="group" aria-label="Theme">
            {THEMES.map((option) => {
              const Icon = option.icon;
              return (
                <button
                  key={option.value}
                  type="button"
                  className="qs-theme-tile"
                  aria-pressed={theme.theme === option.value}
                  onClick={() => chooseTheme({ theme: option.value })}
                >
                  <span className={`qs-theme-preview ${option.value}`} aria-hidden>
                    <i />
                    <b />
                  </span>
                  <span className="qs-inline">
                    <Icon size={14} aria-hidden />
                    {option.label}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        <div className="qs-row stack">
          <div className="qs-row-text">
            <div className="qs-row-title">Message list density</div>
            <div className="qs-row-desc">How much space each message takes in the list.</div>
          </div>
          <div className="qs-theme-tiles" role="group" aria-label="Message list density">
            {DENSITIES.map((option) => (
              <button
                key={option.value}
                type="button"
                className="qs-theme-tile"
                disabled={savingPref}
                aria-pressed={(loaded.density ?? 'comfortable') === option.value}
                onClick={() => void savePref({ density: option.value })}
              >
                <span className={`qs-density-preview ${option.value}`} aria-hidden>
                  <i />
                  <i />
                  <i />
                  <i />
                </span>
                <span>
                  <strong className="qs-tile-title">{option.label}</strong>
                  <span className="qs-tile-desc">{option.desc}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      </>
    ));

  const renderNotifications = () =>
    withPrefs((loaded) => {
      const notif = loaded.notifications ?? { enabled: false };
      const dnd = loaded.dnd ?? { enabled: false };
      const setNotif = (patch: Partial<NonNullable<MailPrefs['notifications']>>) =>
        void savePref({ notifications: { ...notif, ...patch } });
      return (
        <>
          <Row title="Desktop notifications" desc="Show an alert when new mail arrives.">
            <Switch
              label="Desktop notifications"
              checked={notif.enabled}
              disabled={savingPref}
              onChange={(next) => setNotif({ enabled: next })}
            />
          </Row>
          <Row title="Only for Focused mail" desc="Skip alerts for messages in Other.">
            <Switch
              label="Only for Focused mail"
              checked={notif.focusedOnly === true}
              disabled={savingPref || !notif.enabled}
              onChange={(next) => setNotif({ focusedOnly: next })}
            />
          </Row>
          <Row title="Play a sound" desc="A short sound with each alert.">
            <Switch
              label="Play a sound"
              checked={notif.sound === true}
              disabled={savingPref || !notif.enabled}
              onChange={(next) => setNotif({ sound: next })}
            />
          </Row>
          <Row title="Do not disturb" desc="Pause all alerts until you turn this off.">
            <Switch
              label="Do not disturb"
              checked={dnd.enabled}
              disabled={savingPref}
              onChange={(next) => void savePref({ dnd: { ...dnd, enabled: next } })}
            />
          </Row>
        </>
      );
    });

  const renderAccessibility = () =>
    withPrefs((loaded) => (
      <>
        <Row title="High contrast" desc="Stronger text and borders.">
          <Switch
            label="High contrast"
            checked={theme.highContrast}
            onChange={(next) => chooseTheme({ highContrast: next })}
          />
        </Row>
        <Row title="Keyboard shortcuts" desc="Single-key shortcuts in the inbox. Press ? to see them.">
          <Switch
            label="Keyboard shortcuts"
            checked={shortcutsEnabled(loaded)}
            disabled={savingPref}
            onChange={(next) => void savePref({ shortcuts: next })}
          />
        </Row>
      </>
    ));

  const renderPrivacy = () => (
    <Row title="Export your data" desc="Download your messages, labels and settings as a JSON file.">
      <button type="button" className="qs-btn" disabled={busy === 'export'} onClick={() => void exportData()}>
        {busy === 'export' ? <Loader2 className="qs-spin" aria-hidden /> : <Download aria-hidden />}
        Export
      </button>
    </Row>
  );

  /* ---------------- Mail ---------------- */

  const renderLayout = () =>
    withPrefs((loaded) => (
      <>
        <Row title="Focused inbox" desc="Sort important mail into Focused and the rest into Other.">
          <Switch
            label="Focused inbox"
            checked={loaded.focusedInbox !== false}
            disabled={savingPref}
            onChange={(next) => void savePref({ focusedInbox: next })}
          />
        </Row>
        <Row title="Show mail as conversations" desc="Group replies into one entry in the message list.">
          <Switch
            label="Show mail as conversations"
            checked={loaded.conversationView !== false}
            disabled={savingPref}
            onChange={(next) => void savePref({ conversationView: next })}
          />
        </Row>
        <Row title="Reading pane" desc="Where a message opens while you browse the list.">
          <Segment
            label="Reading pane"
            value={loaded.readingPane ?? 'right'}
            options={READING_PANES}
            disabled={savingPref}
            onChange={(next) => void savePref({ readingPane: next })}
          />
        </Row>
        <div className="qs-row stack">
          <div className="qs-row-text">
            <div className="qs-row-title">Hover actions</div>
            <div className="qs-row-desc">Buttons shown when you point at a message in the list.</div>
          </div>
          <div className="qs-chips" role="group" aria-label="Hover actions">
            {HOVER_OPTIONS.map((option) => {
              const on = hoverActions.includes(option.key);
              return (
                <button
                  key={option.key}
                  type="button"
                  className="qs-chip"
                  aria-pressed={on}
                  disabled={savingPref}
                  onClick={() => toggleHoverAction(option.key)}
                >
                  {on ? <Check aria-hidden /> : null}
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>
      </>
    ));

  const renderCompose = () =>
    withPrefs((loaded) => {
      const undoSeconds = typeof loaded.undoSendSeconds === 'number' ? loaded.undoSendSeconds : 5;
      const undoOptions = UNDO_BASE.includes(undoSeconds) ? UNDO_BASE : [...UNDO_BASE, undoSeconds].sort((a, b) => a - b);
      return (
        <>
          <Row title="Undo send" desc={`How long you have to cancel a message after pressing Send (up to ${UNDO_SEND_MAX} seconds).`}>
            <select
              className="qs-select"
              aria-label="Undo send window"
              value={undoSeconds}
              disabled={savingPref}
              onChange={(event) => void savePref({ undoSendSeconds: Number(event.target.value) })}
            >
              {undoOptions.map((seconds) => (
                <option key={seconds} value={seconds}>
                  {seconds === 0 ? 'Off' : `${seconds} seconds`}
                </option>
              ))}
            </select>
          </Row>
          <Row title="Add my signature to new messages" desc="Inserted at the end of every message you write.">
            <Switch
              label="Add my signature to new messages"
              checked={loaded.signatureEnabled === true}
              disabled={savingPref}
              onChange={(next) => void savePref({ signatureEnabled: next })}
            />
          </Row>
          <div className="qs-row stack">
            <div className="qs-row-text">
              <div className="qs-row-title">Signature</div>
            </div>
            <textarea
              className="qs-textarea"
              aria-label="Signature"
              rows={5}
              maxLength={2000}
              value={signature}
              onChange={(event) => {
                setSignature(event.target.value);
                setSignatureDirty(true);
              }}
            />
            <div className="qs-actions">
              <button
                type="button"
                className="qs-btn primary"
                disabled={!signatureDirty || savingPref}
                onClick={() => void saveSignature()}
              >
                Save
              </button>
              <button
                type="button"
                className="qs-btn ghost"
                disabled={!signatureDirty}
                onClick={() => {
                  setSignature(typeof loaded.signature === 'string' ? loaded.signature : '');
                  setSignatureDirty(false);
                }}
              >
                Discard
              </button>
            </div>
          </div>
        </>
      );
    });

  const renderAutoReply = () =>
    withPrefs(() => (
      <>
        <Row title="Send automatic replies" desc="Answer people who write to you while you’re away.">
          <Switch
            label="Send automatic replies"
            checked={auto.enabled}
            disabled={savingPref}
            onChange={(next) => editAuto({ enabled: next })}
          />
        </Row>
        <div className="qs-grid" style={{ marginTop: 12 }}>
          <label className="qs-field">
            <span>Start</span>
            <input
              className="qs-input"
              type="datetime-local"
              value={toLocalInput(auto.start)}
              onChange={(event) => editAuto({ start: fromLocalInput(event.target.value) })}
            />
          </label>
          <label className="qs-field">
            <span>End</span>
            <input
              className="qs-input"
              type="datetime-local"
              value={toLocalInput(auto.end)}
              onChange={(event) => editAuto({ end: fromLocalInput(event.target.value) })}
            />
          </label>
          <label className="qs-field full">
            <span>Reply to people in your organization</span>
            <textarea
              className="qs-textarea"
              rows={4}
              maxLength={2000}
              value={auto.internalMessage}
              onChange={(event) => editAuto({ internalMessage: event.target.value })}
            />
          </label>
          <label className="qs-field full">
            <span>Reply to people outside your organization</span>
            <textarea
              className="qs-textarea"
              rows={4}
              maxLength={2000}
              value={auto.externalMessage}
              onChange={(event) => editAuto({ externalMessage: event.target.value })}
            />
          </label>
          <label className="qs-field full">
            <span>Send replies outside your organization to</span>
            <select
              className="qs-select"
              value={auto.externalAudience}
              onChange={(event) => editAuto({ externalAudience: event.target.value as AutoReplyPrefs['externalAudience'] })}
            >
              <option value="none">No one</option>
              <option value="contacts">My contacts only</option>
              <option value="all">Everyone</option>
            </select>
          </label>
        </div>
        <div className="qs-actions">
          <button type="button" className="qs-btn primary" disabled={!autoDirty || savingPref} onClick={() => void saveAutoReply()}>
            Save
          </button>
          <button
            type="button"
            className="qs-btn ghost"
            disabled={!autoDirty}
            onClick={() => {
              setAutoDirty(false);
            }}
          >
            Discard
          </button>
        </div>
      </>
    ));

  const renderSwipe = () =>
    withPrefs((loaded) => (
      <>
        <p className="qs-row-desc">Swipe actions apply on touch screens and in the mobile app.</p>
        <Row title="Swipe left" desc="The action when you swipe a message to the left.">
          <select
            className="qs-select"
            aria-label="Swipe left action"
            value={loaded.swipeLeft ?? 'archive'}
            disabled={savingPref}
            onChange={(event) => void savePref({ swipeLeft: event.target.value as SwipeAction })}
          >
            {SWIPE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </Row>
        <Row title="Swipe right" desc="The action when you swipe a message to the right.">
          <select
            className="qs-select"
            aria-label="Swipe right action"
            value={loaded.swipeRight ?? 'read'}
            disabled={savingPref}
            onChange={(event) => void savePref({ swipeRight: event.target.value as SwipeAction })}
          >
            {SWIPE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </Row>
      </>
    ));

  const renderSwatches = (value: LabelColor, onPick: (c: LabelColor) => void, group: string) => (
    <div className="qs-swatches" role="group" aria-label={group}>
      {LABEL_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          aria-pressed={value === color}
          aria-label={color === 'mox' ? 'orange' : color}
          className="qs-swatch"
          data-color={color}
          onClick={() => onPick(color)}
        />
      ))}
    </div>
  );

  const renderJunk = () => (
    <>
      <div className="qs-row-desc">Mail from these addresses or domains goes straight to Spam.</div>
      <form
        className="qs-inline"
        style={{ marginTop: 12 }}
        onSubmit={(event) => {
          event.preventDefault();
          void addBlocked();
        }}
      >
        <input
          className="qs-input"
          placeholder="name@example.com or example.com"
          aria-label="Address or domain to block"
          value={newBlocked}
          onChange={(event) => setNewBlocked(event.target.value)}
        />
        <button type="submit" className="qs-btn" disabled={!newBlocked.trim() || busy === 'blocked:new'}>
          {busy === 'blocked:new' ? <Loader2 className="qs-spin" aria-hidden /> : <Ban aria-hidden />}
          Block
        </button>
      </form>
      {blockedError ? <LoadError text={blockedError} onRetry={() => void loadBlocked()} /> : null}
      {!blocked && !blockedError ? <Loading text="Loading blocked senders…" /> : null}
      {blocked && blocked.length === 0 ? (
        <div className="qs-empty">
          <Ban aria-hidden />
          <strong>No blocked senders</strong>
          You can also block someone from a message’s menu.
        </div>
      ) : null}
      {blocked && blocked.length > 0 ? (
        <table className="qs-table">
          <thead>
            <tr>
              <th>Address or domain</th>
              <th className="actions">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {blocked.map((entry) => (
              <tr key={entry.address}>
                <td>{entry.address}</td>
                <td className="actions">
                  <button
                    type="button"
                    className="qs-btn sm"
                    disabled={busy === `blocked:${entry.address}`}
                    onClick={() => void removeBlocked(entry.address)}
                  >
                    Unblock
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </>
  );

  const renderLabels = () => (
    <>
      <form
        className="qs-panel"
        onSubmit={(event) => {
          event.preventDefault();
          void addLabel();
        }}
      >
        <div className="qs-inline">
          <input
            className="qs-input"
            placeholder="New label name"
            aria-label="New label name"
            maxLength={64}
            value={newLabel}
            onChange={(event) => setNewLabel(event.target.value)}
          />
          <button type="submit" className="qs-btn primary" disabled={!newLabel.trim() || busy === 'label:new'}>
            {busy === 'label:new' ? <Loader2 className="qs-spin" aria-hidden /> : <Plus aria-hidden />}
            Create
          </button>
        </div>
        {renderSwatches(newLabelColor, setNewLabelColor, 'New label colour')}
      </form>

      {labelsError ? <LoadError text={labelsError} onRetry={() => void loadLabels()} /> : null}
      {!labels && !labelsError ? <Loading text="Loading labels…" /> : null}
      {labels && labels.length === 0 ? (
        <div className="qs-empty">
          <Tag aria-hidden />
          <strong>No labels yet</strong>
          Labels help you group mail across folders.
        </div>
      ) : null}
      {labels && labels.length > 0 ? (
        <table className="qs-table">
          <thead>
            <tr>
              <th>Label</th>
              <th className="actions">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {labels.map((label) => {
              const rowBusy = busy === `label:${label.id}`;
              if (editingId === label.id) {
                return (
                  <tr key={label.id}>
                    <td colSpan={2}>
                      <form
                        className="qs-inline"
                        style={{ flexWrap: 'wrap' }}
                        onSubmit={(event) => {
                          event.preventDefault();
                          void saveLabelEdit(label);
                        }}
                      >
                        <input
                          className="qs-input"
                          aria-label="Label name"
                          maxLength={64}
                          autoFocus
                          value={editName}
                          onChange={(event) => setEditName(event.target.value)}
                        />
                        {renderSwatches(editColor, setEditColor, 'Label colour')}
                        <button type="submit" className="qs-btn sm primary" disabled={!editName.trim() || rowBusy}>
                          Save
                        </button>
                        <button type="button" className="qs-btn sm ghost" onClick={() => setEditingId(null)}>
                          Cancel
                        </button>
                      </form>
                    </td>
                  </tr>
                );
              }
              return (
                <tr key={label.id}>
                  <td>
                    <span className="qs-label-pill" data-color={labelColorKey(label.color)}>
                      {label.name}
                    </span>
                  </td>
                  <td className="actions">
                    {confirmDeleteId === label.id ? (
                      <span className="qs-confirm">
                        Delete this label?
                        <button
                          type="button"
                          className="qs-btn sm danger solid"
                          disabled={rowBusy}
                          onClick={() => void removeLabel(label)}
                        >
                          Delete
                        </button>
                        <button type="button" className="qs-btn sm ghost" onClick={() => setConfirmDeleteId(null)}>
                          Cancel
                        </button>
                      </span>
                    ) : (
                      <span className="qs-inline">
                        <button
                          type="button"
                          className="qs-icon-btn"
                          aria-label={`Edit ${label.name}`}
                          onClick={() => {
                            setEditingId(label.id);
                            setEditName(label.name);
                            setEditColor(labelColorKey(label.color));
                            setConfirmDeleteId(null);
                          }}
                        >
                          <Pencil aria-hidden />
                        </button>
                        <button
                          type="button"
                          className="qs-icon-btn"
                          aria-label={`Delete ${label.name}`}
                          onClick={() => {
                            setConfirmDeleteId(label.id);
                            setEditingId(null);
                          }}
                        >
                          <Trash2 aria-hidden />
                        </button>
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
    </>
  );

  /* ---------------- Calendar ---------------- */

  const renderCalendarView = () =>
    withPrefs(() => (
      <>
        <Row title="Week starts on" desc="The first day shown in week and month views.">
          <select
            className="qs-select"
            aria-label="Week starts on"
            value={calendar.weekStart}
            disabled={savingPref}
            onChange={(event) => saveCalendar({ weekStart: Number(event.target.value) })}
          >
            {WEEKDAYS.map((day, index) => (
              <option key={day} value={index}>
                {day}
              </option>
            ))}
          </select>
        </Row>
        <Row title="Default view" desc="What opens when you go to Calendar.">
          <Segment
            label="Default calendar view"
            value={calendar.defaultView}
            options={CALENDAR_VIEWS}
            disabled={savingPref}
            onChange={(next) => saveCalendar({ defaultView: next })}
          />
        </Row>
        <div className="qs-row stack">
          <div className="qs-row-text">
            <div className="qs-row-title">Work days</div>
            <div className="qs-row-desc">Days highlighted in the work week view.</div>
          </div>
          <div className="qs-chips" role="group" aria-label="Work days">
            {WEEKDAYS_SHORT.map((day, index) => {
              const on = calendar.workDays.includes(index);
              return (
                <button
                  key={day}
                  type="button"
                  className="qs-chip"
                  aria-pressed={on}
                  disabled={savingPref}
                  onClick={() => {
                    const next = on ? calendar.workDays.filter((d) => d !== index) : [...calendar.workDays, index].sort();
                    if (next.length === 0) {
                      showToast('Keep at least one work day.', 'error');
                      return;
                    }
                    saveCalendar({ workDays: next });
                  }}
                >
                  {on ? <Check aria-hidden /> : null}
                  {day}
                </button>
              );
            })}
          </div>
        </div>
        <Row title="Work hours" desc="Shown as the working part of the day.">
          <span className="qs-inline">
            <input
              key={`start-${calendar.workStart}`}
              className="qs-input qs-time"
              type="time"
              aria-label="Work day starts"
              defaultValue={calendar.workStart}
              onBlur={(event) => {
                const value = event.target.value;
                if (value && value !== calendar.workStart) {
                  if (value >= calendar.workEnd) showToast('Work hours must start before they end.', 'error');
                  else saveCalendar({ workStart: value });
                }
              }}
            />
            <span aria-hidden>to</span>
            <input
              key={`end-${calendar.workEnd}`}
              className="qs-input qs-time"
              type="time"
              aria-label="Work day ends"
              defaultValue={calendar.workEnd}
              onBlur={(event) => {
                const value = event.target.value;
                if (value && value !== calendar.workEnd) {
                  if (value <= calendar.workStart) showToast('Work hours must start before they end.', 'error');
                  else saveCalendar({ workEnd: value });
                }
              }}
            />
          </span>
        </Row>
      </>
    ));

  const renderCalendarEvents = () =>
    withPrefs(() => (
      <CalendarEventsPage
        calendar={calendar}
        saving={savingPref}
        onSave={(next) => void savePref({ calendar: next })}
      />
    ));

  const renderSharedCalendars = () => <SharedCalendarsPage showToast={showToast} />;

  const renderRules = () => <RulesPage labels={labels} showToast={showToast} />;

  const renderSearch = () =>
    withPrefs((loaded) => (
      <SearchSettingsPage
        search={{ ...SEARCH_DEFAULTS, ...((loaded.search as Partial<SearchPrefs> | undefined) ?? {}) }}
        saving={savingPref}
        onSave={(next) => savePref({ search: next })}
        showToast={showToast}
      />
    ));

  /* ---------------- People ---------------- */

  const renderPeople = () =>
    withPrefs((loaded) => (
      <Row title="Show names as" desc="The order used for names in People and in recipient suggestions.">
        <Segment
          label="Name order"
          value={loaded['peopleNameOrder'] === 'last' ? 'last' : 'first'}
          options={[
            { value: 'first', label: 'First, Last' },
            { value: 'last', label: 'Last, First' },
          ]}
          disabled={savingPref}
          onChange={(next) => void savePref({ peopleNameOrder: next })}
        />
      </Row>
    ));

  const renderQuantyMcp = () => <QuantyMcpPage showToast={showToast} />;

  const body: Record<SettingsPage, () => ReactNode> = {
    'account-profile': renderProfile,
    'account-security': renderSecurity,
    'account-login-security': renderSecuritySettings,
    'account-accounts': renderAccounts,
    'account-domain': renderCustomDomain,
    'general-language': renderLanguage,
    'general-appearance': renderAppearance,
    'general-notifications': renderNotifications,
    'general-accessibility': renderAccessibility,
    'general-privacy': renderPrivacy,
    'general-quanty-mcp': renderQuantyMcp,
    'mail-layout': renderLayout,
    'mail-compose': renderCompose,
    'mail-autoreply': renderAutoReply,
    'mail-swipe': renderSwipe,
    'mail-junk': renderJunk,
    'mail-labels': renderLabels,
    'general-search': renderSearch,
    'mail-rules': renderRules,
    'calendar-view': renderCalendarView,
    'calendar-events': renderCalendarEvents,
    'calendar-shared': renderSharedCalendars,
    'people-display': renderPeople,
  };

  const navButton = (item: PageDef, showGroup: boolean) => {
    const Icon = item.icon;
    return (
      <button
        key={item.key}
        type="button"
        className="qs-nav-item"
        aria-current={page === item.key ? 'page' : undefined}
        onClick={() => {
          setPage(item.key);
          setMobilePane('content');
        }}
      >
        <Icon aria-hidden />
        <span className="qs-nav-text">
          <span className="qs-nav-label">{item.label}</span>
          <span className="qs-nav-desc">{item.desc}</span>
        </span>
        {showGroup ? (
          <span className="qs-nav-group-tag">{GROUPS.find((g) => g.key === item.group)?.label}</span>
        ) : (
          <ChevronRight className="qs-nav-chevron" aria-hidden />
        )}
      </button>
    );
  };

  return (
    <div className="qs-overlay" onMouseDown={onBackdrop} onKeyDown={onKeyDown}>
      <div
        className="qs-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="qs-settings-title"
        ref={dialogRef}
        tabIndex={-1}
        data-pane={mobilePane}
      >
        <nav className="qs-nav" aria-label="Settings sections">
          <div className="qs-nav-head">
            <span>Settings</span>
            <button type="button" className="qs-icon-btn qs-nav-close" aria-label="Close settings" onClick={onClose}>
              <X aria-hidden />
            </button>
          </div>
          <label className="qs-search">
            <Search aria-hidden />
            <input
              ref={searchRef}
              type="search"
              placeholder="Search settings"
              aria-label="Search settings"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && matches[0]) {
                  event.preventDefault();
                  setPage(matches[0].key);
                  setMobilePane('content');
                }
              }}
            />
          </label>
          <p className="qs-sr-only" role="status">
            {query.trim() ? `${matches.length} settings found` : ''}
          </p>
          {!query.trim() ? (
            <button
              type="button"
              className="qs-nav-account"
              onClick={() => {
                setPage('account-profile');
                setMobilePane('content');
              }}
            >
              <span className="qs-avatar" aria-hidden>
                {initialsOf(displayName)}
              </span>
              <span className="qs-nav-account-meta">
                <span className="qs-nav-account-name">{displayName}</span>
                <span className="qs-nav-account-email">{address || 'No address'}</span>
              </span>
              <ChevronRight className="qs-nav-account-chevron" aria-hidden />
            </button>
          ) : null}
          {query.trim() ? (
            matches.length === 0 ? (
              <div className="qs-nav-empty">No settings match “{query.trim()}”.</div>
            ) : (
              matches.map((item) => navButton(item, true))
            )
          ) : (
            GROUPS.map((group) => (
              <div className="qs-nav-section" key={group.key}>
                <div className="qs-nav-group">{group.label}</div>
                {PAGES.filter((p) => p.group === group.key).map((item) => navButton(item, false))}
              </div>
            ))
          )}
          <div className="qs-nav-spacer" />
          {onSignOut ? (
            <button type="button" className="qs-nav-item" onClick={onSignOut}>
              <LogOut aria-hidden />
              <span className="qs-nav-label">Sign out</span>
            </button>
          ) : null}
        </nav>
        <div className="qs-content">
          <button type="button" className="qs-icon-btn qs-close" aria-label="Close settings" onClick={onClose}>
            <X aria-hidden />
          </button>
          <button type="button" className="qs-back" aria-label="Back to all settings" onClick={() => setMobilePane('nav')}>
            <ChevronLeft aria-hidden />
            <span>Settings</span>
          </button>
          <div className="qs-crumb">{activeGroup}</div>
          <h2 className="qs-title" id="qs-settings-title">
            {active.label}
          </h2>
          {body[page]()}
        </div>
      </div>
      {toast ? (
        <div className={`qs-toast ${toast.kind}`} role={toast.kind === 'error' ? 'alert' : 'status'}>
          {toast.kind === 'error' ? <AlertCircle aria-hidden /> : <Check aria-hidden />}
          {toast.text}
        </div>
      ) : null}
    </div>
  );
}
