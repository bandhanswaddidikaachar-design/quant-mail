/**
 * QuantMail Mobile - Settings
 * Account switcher, mail preferences synced to /v1/prefs, appearance, notifications, support,
 * data export, server endpoint and sign out. Every action calls the real API and reports
 * failures inline; nothing is faked locally.
 */

import React, { useCallback, useState } from 'react';
import { createPageBackGate } from '../lib/settings-unsaved';
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Modal,
  Platform,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { canSyncAccount, syncSummary } from '../lib/account-mapping';
import {
  Bell,
  Calendar,
  Check,
  ChevronLeft,
  CircleHelp,
  Clock,
  FileText,
  Globe,
  Inbox,
  Info,
  Key,
  Mail,
  Moon,
  Search,
  Server,
  Shield,
  ShieldCheck,
  Sliders,
  Sparkles,
  SquarePen,
  Tag,
  UserPlus,
  Users,
  X,
} from 'lucide-react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { Account, AccountProvider } from '../types';
import { apiClient, DEFAULT_API_BASE_URL, UserProfile } from '../lib/api-client';
import { storage } from '../lib/storage';
import { avatarColor, initialsFor, rn } from '../lib/mail-utils';
import {
  errorText,
  exportData,
  fetchMe,
  fetchPrefs,
  getMcpManifest,
  getPendingApprovalCount,
  listAccounts,
  needsReconnect,
  logout,
  NotificationMode,
  Prefs,
  readCachedPrefs,
  resumeAccount,
  savePrefs,
} from '../lib/api-settings';
import {
  InlineState,
  ObsidianSwitch,
  SettingsRow,
  SettingsSection,
  SheetHeader,
} from '../components/settings/SettingsPrimitives';
import {
  DEFAULT_SWIPE_PREFS,
  getSwipeActionLabel,
  loadSwipePrefs,
  SwipePrefs,
  SwipeSettingsModal,
} from '../components/settings/SwipeSettingsModal';
import { THEME_LABELS, ThemeModal } from '../components/settings/ThemeModal';
import { normalizeNotificationPrefs, NotificationsModal } from '../components/settings/NotificationsModal';
import { LabelsModal } from '../components/settings/LabelsModal';
import { BlockedSendersModal } from '../components/settings/BlockedSendersModal';
import { APP_VERSION_LABEL, FeedbackSheetModal } from '../components/settings/FeedbackSheetModal';
import { AddAccountModal } from '../components/settings/AddAccountModal';
import { UndoSendModal } from '../components/settings/UndoSendModal';
import { AccountScreen } from './AccountScreen';
import { SignatureScreen } from './settings/SignatureScreen';
import { AutoRepliesScreen } from './settings/AutoRepliesScreen';
import { CalendarPrefsScreen } from './settings/CalendarPrefsScreen';
import { AppearanceScreen } from './settings/AppearanceScreen';
import { ChangePasswordScreen } from './settings/ChangePasswordScreen';
import { SecurityScreen } from './settings/SecurityScreen';
import { saveErrorText } from './settings/SubScreenShell';
import {
  SETTINGS_ROW_KEYWORDS,
  matchesSettingsQuery,
  settingsBackAction,
  settingsResultSummary,
  settingsSubmitMatch,
} from '../lib/settings-search';
import { normalizeUndoSendSeconds, undoSendOptionLabel } from '../lib/undo-send-options';

/** Sub-screens rendered inside this screen (the navigator has no routes for them). */
type PageName = 'signature' | 'autoReply' | 'calendar' | 'appearance' | 'password' | 'security' | null;

type SheetName =
  | 'swipe'
  | 'theme'
  | 'notifications'
  | 'labels'
  | 'undoSend'
  | 'blocked'
  | 'feedback'
  | 'addAccount'
  | 'accounts'
  | 'manifest'
  | 'server'
  | null;

type HealthState =
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'ok'; message: string }
  | { state: 'error'; message: string };

const NOTIFICATION_MODE_LABELS: Record<NotificationMode, string> = {
  all: 'All new mail',
  primary: 'Primary only',
  senders: 'Selected senders',
  none: 'None',
};

// Undo send durations are shared with web (0/5/10/20/30/45/60 plus a valid stored value).
// 0 means "off": Compose omits undoSendSeconds, because the send endpoint only accepts
// integers 1..60 (see undoSendParam in api-compose.ts); the prefs validator accepts 0..60.
const THEME_SHORT: Record<string, string> = { system: 'System', light: 'Light', dark: 'Dark' };
const CALENDAR_VIEW_LABELS: Record<string, string> = { day: 'Day', workweek: 'Work week', week: 'Week', month: 'Month' };
const DENSITY_LABELS: Record<string, string> = { comfortable: 'Comfortable', cozy: 'Cozy', compact: 'Compact' };
const SERVER_URL_PATTERN = /^https?:\/\/[^\s/]+/i;

export function providerLabel(provider: AccountProvider): string {
  if (provider === 'GMAIL') return 'Gmail';
  if (provider === 'OUTLOOK') return 'Outlook';
  if (provider === 'IMAP' || provider === 'CUSTOM') return 'IMAP';
  return 'QuantMail';
}

function accountSubtitle(account: Account): string {
  const provider = providerLabel(account.provider);
  const status = account.needsReauth ? 'Needs reconnect' : account.status === 'ERROR' ? 'Sync error'
    : account.status === 'PAUSED' ? 'Disconnected' : account.status === 'SYNCING' ? 'Syncing' : '';
  return [provider, status, account.provider === 'QUANT_MOX' ? '' : syncSummary(account)].filter(Boolean).join(' · ');
}

function hostOf(url: string): string {
  return url.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

export const SettingsScreen: React.FC = () => {
  const insets = useSafeAreaInsets();
  const styles = useStyles();
  const { colors, prefs: themePrefs } = useTheme();

  const navigation = useNavigation<any>();
  const [manifest, setManifest] = useState<string | null>(null);
  const [pending, setPending] = useState<number | null>(null);
  const [mcpLoading, setMcpLoading] = useState(false);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [activeAccountId, setActiveAccountIdState] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<Prefs>({});
  const [swipePrefs, setSwipePrefs] = useState<SwipePrefs>(DEFAULT_SWIPE_PREFS);
  const [customServerUrl, setCustomServerUrlState] = useState<string | null>(null);

  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [accountNotice, setAccountNotice] = useState<string | null>(null);
  const [savingPref, setSavingPref] = useState<string | null>(null);
  const [prefError, setPrefError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  const [sheet, setSheet] = useState<SheetName>(null);
  const [page, setPage] = useState<PageName>(null);
  const [query, setQuery] = useState('');
  const [serverDraft, setServerDraft] = useState('');
  const [serverError, setServerError] = useState<string | null>(null);
  const [serverSaving, setServerSaving] = useState(false);
  const [health, setHealth] = useState<HealthState>({ state: 'idle' });

  const load = useCallback(async (mode: 'initial' | 'refresh' | 'silent') => {
    if (mode === 'refresh') setRefreshing(true);
    try {
      // Paint from the local mirror first, then replace with server data.
      const [cachedProfile, cachedAccounts, activeId, cachedPrefs, savedUrl] = await Promise.all([
        storage.getUserProfile<UserProfile>(),
        storage.getAccounts(),
        storage.getActiveAccountId(),
        readCachedPrefs(),
        storage.getCustomServerUrl(),
      ]);
      if (cachedProfile) setProfile(cachedProfile);
      setAccounts(cachedAccounts);
      setActiveAccountIdState(activeId);
      setCustomServerUrlState(savedUrl && savedUrl.trim() ? savedUrl.trim() : null);
      if (mode === 'initial') {
        setPrefs(cachedPrefs);
        setSwipePrefs(await loadSwipePrefs(cachedPrefs));
      }

      const [meRes, accountsRes, prefsRes] = await Promise.allSettled([fetchMe(), listAccounts(), fetchPrefs()]);
      const failures: unknown[] = [];

      if (meRes.status === 'fulfilled') setProfile(meRes.value);
      else failures.push(meRes.reason);

      if (accountsRes.status === 'fulfilled') {
        const list = accountsRes.value;
        setAccounts(list);
        await storage.saveAccounts(list);
        if (activeId !== 'all' && !list.some((a) => a.accountId === activeId)) {
          const nextId = list.find((row) => row.status !== 'PAUSED')?.accountId ?? null;
          await storage.setActiveAccountId(nextId);
          setActiveAccountIdState(nextId);
        }
      } else {
        failures.push(accountsRes.reason);
      }

      if (prefsRes.status === 'fulfilled') {
        setPrefs(prefsRes.value);
        setSwipePrefs(await loadSwipePrefs(prefsRes.value));
      } else {
        failures.push(prefsRes.reason);
      }

      setLoadError(
        failures.length > 0
          ? `${errorText(failures[0], 'Could not reach QuantMail.')} Showing settings saved on this device.`
          : null
      );
    } catch (err) {
      setLoadError(errorText(err, 'Could not load settings.'));
    } finally {
      setInitialLoading(false);
      setRefreshing(false);
    }
  }, []);

  const loadMcp = useCallback(async () => {
    setMcpLoading(true);
    const [tools, approvals] = await Promise.allSettled([getMcpManifest(), getPendingApprovalCount()]);
    setManifest(tools.status === 'fulfilled' ? tools.value : null);
    setPending(approvals.status === 'fulfilled' ? approvals.value : null);
    setMcpLoading(false);
  }, []);

  useFocusEffect(useCallback(() => {
    void load('initial');
    void loadMcp();
  }, [load, loadMcp]));

  const closeSheet = () => setSheet(null);

  const activeAccount = accounts.find((a) => a.accountId === activeAccountId) ?? accounts[0] ?? null;
  const notificationPrefs = normalizeNotificationPrefs(prefs.notifications);
  const undoSeconds = normalizeUndoSendSeconds(prefs.undoSendSeconds);
  const displayName = profile?.displayName || activeAccount?.displayName || 'QuantMail';
  // user.email is the recovery address; the mailbox address is the account (or handle@quantmail.in).
  const primaryEmail =
    activeAccount?.email || (profile?.handle ? `${profile.handle}@quantmail.in` : '') || profile?.email || '';

  // --------------------------------------------------------------------------
  // Accounts
  // --------------------------------------------------------------------------

  const switchAccount = async (account: Account) => {
    if (switchingId) return;
    if (account.needsReauth || account.status === 'PAUSED') return setSheet('accounts');
    if (account.accountId === activeAccount?.accountId) return;
    setSwitchingId(account.accountId);
    setAccountNotice(null);
    try {
      await storage.setActiveAccountId(account.accountId);
      setActiveAccountIdState(account.accountId);
      try {
        const resumed = canSyncAccount(account) ? await resumeAccount(account.accountId) : null;
        if (resumed) {
          setAccounts((prev) => prev.map((a) => (a.accountId === resumed.accountId ? { ...a, ...resumed } : a)));
        }
      } catch (err) {
        if (needsReconnect(err)) {
          setAccounts((prev) => prev.map((row) => row.accountId === account.accountId
            ? { ...row, needsReauth: true, status: 'NEEDS_REAUTH' } : row));
          setAccountNotice('Needs reconnect. Open Manage accounts to reconnect this mailbox.');
        } else {
          setAccountNotice(`Switched to ${account.email}, but sync could not resume.`);
        }
      }
    } catch (err) {
      setAccountNotice(errorText(err, 'Could not switch accounts.'));
    } finally {
      setSwitchingId(null);
    }
  };

  const handleAccountConnected = (account: Account) => {
    setSheet(null);
    setAccounts((prev) => [account, ...prev.filter((a) => a.accountId !== account.accountId)]);
    setActiveAccountIdState(account.accountId);
    setAccountNotice(null);
    load('silent');
  };

  const closeAccountManager = () => {
    setSheet(null);
    load('silent');
  };

  // --------------------------------------------------------------------------
  // Preferences
  // --------------------------------------------------------------------------

  const updatePref = async (key: string, patch: Prefs) => {
    const previous = prefs;
    setPrefs((p) => ({ ...p, ...patch }));
    setSavingPref(key);
    setPrefError(null);
    try {
      const merged = await savePrefs(patch);
      setPrefs(merged);
    } catch (err) {
      setPrefs(previous);
      setPrefError(saveErrorText(err));
    } finally {
      setSavingPref(null);
    }
  };

  /** Used by sub-screens: throws on failure so the page can show the error and stay open. */
  const savePage = async (patch: Prefs): Promise<void> => {
    const merged = await savePrefs(patch);
    setPrefs(merged);
  };

  const closePage = () => setPage(null);

  // A sub-screen with an unsaved draft (Signature) registers a guard here so hardware Back asks
  // before setPage(null) unmounts it. Pages without a guard close exactly as before.
  const [pageBackGate] = useState(createPageBackGate);

  // Android hardware Back closes an in-place Settings sub-screen before leaving Settings.
  // Subscribe only while Settings is the focused tab so other tabs don't consume Back.
  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        if (settingsBackAction(page !== null) !== 'close-page') return false;
        pageBackGate.request(() => setPage(null));
        return true;
      });
      return () => sub.remove();
    }, [page, pageBackGate]),
  );

  const openManifest = () => {
    setSheet('manifest');
    if (!mcpLoading) void loadMcp();
  };

  /**
   * Settings search: a row shows when every word of the query appears in its section title or one
   * of its keywords (lib/settings-search.ts), so "notifications sound" finds Notifications.
   */
  const q = query.trim().toLowerCase();
  const show = (...keywords: string[]) => matchesSettingsQuery(query, keywords);

  // --------------------------------------------------------------------------
  // Support, export, sign out
  // --------------------------------------------------------------------------

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      const data = await exportData();
      const share = (rn as any).Share;
      if (!share?.share) throw new Error('Sharing is not available on this device.');
      await share.share({ title: 'QuantMail data export', message: JSON.stringify(data, null, 2) });
    } catch (err) {
      setExportError(errorText(err, 'Could not export your data.'));
    } finally {
      setExporting(false);
    }
  };

  const runLogout = async () => {
    setLoggingOut(true);
    try {
      const res = await logout();
      if (!res.revoked) {
        Alert.alert(
          'Signed out on this device',
          `The server could not revoke this session: ${res.error ?? 'unknown error'}.`
        );
      }
    } catch (err) {
      Alert.alert('Could not sign out', errorText(err));
    } finally {
      setLoggingOut(false);
    }
  };

  const confirmLogout = () => {
    Alert.alert('Sign out', `Sign out of ${primaryEmail || 'QuantMail'} on this device?`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Sign out', style: 'destructive', onPress: runLogout },
    ]);
  };

  // --------------------------------------------------------------------------
  // Server endpoint
  // --------------------------------------------------------------------------

  const normalizedDraft = serverDraft.trim().replace(/\/+$/, '');

  const openServerSheet = () => {
    setServerDraft(customServerUrl ?? '');
    setServerError(null);
    setHealth({ state: 'idle' });
    setSheet('server');
  };

  const validateDraft = (): boolean => {
    if (normalizedDraft && !SERVER_URL_PATTERN.test(normalizedDraft)) {
      setServerError('Enter a full URL that starts with https://');
      return false;
    }
    setServerError(null);
    return true;
  };

  const testServer = async () => {
    if (!validateDraft()) return;
    setHealth({ state: 'checking' });
    apiClient.setBaseUrl(normalizedDraft || DEFAULT_API_BASE_URL);
    try {
      const res = await apiClient.checkHealth();
      setHealth({ state: 'ok', message: `Reachable · ${res.status}${res.version ? ` · v${res.version}` : ''}` });
    } catch (err) {
      setHealth({ state: 'error', message: errorText(err, 'Server did not respond.') });
    } finally {
      // Restore the saved endpoint until the user saves the draft.
      apiClient.setBaseUrl(customServerUrl);
    }
  };

  const saveServer = async () => {
    if (!validateDraft()) return;
    setServerSaving(true);
    try {
      const next = normalizedDraft || null;
      await storage.setCustomServerUrl(next);
      apiClient.setBaseUrl(next);
      setCustomServerUrlState(next);
      setSheet(null);
      load('silent');
    } catch (err) {
      setServerError(errorText(err, 'Could not save the server address.'));
    } finally {
      setServerSaving(false);
    }
  };

  // --------------------------------------------------------------------------
  // Render
  // --------------------------------------------------------------------------

  const iconColor = colors.textSecondary;

  const pageProps = { prefs, onSave: savePage, onBack: closePage };
  if (page === 'signature') return <SignatureScreen {...pageProps} registerBackGuard={pageBackGate.register} />;
  if (page === 'autoReply') return <AutoRepliesScreen {...pageProps} registerBackGuard={pageBackGate.register} />;
  if (page === 'calendar') return <CalendarPrefsScreen {...pageProps} />;
  if (page === 'appearance') return <AppearanceScreen {...pageProps} />;
  if (page === 'password') return <ChangePasswordScreen onBack={closePage} />;
  if (page === 'security') return <SecurityScreen onBack={closePage} />;

  interface Item {
    id: string;
    keys: string[];
    /** Runs when keyboard submit resolves to exactly this navigation row. */
    onActivate?: () => void;
    render: (isLast: boolean) => React.ReactNode;
  }

  interface SubmitMatch {
    id: string;
    keywords: string[];
    navigable: boolean;
    activate?: () => void;
  }

  /** Rows visible for the current search, counted while the groups render. */
  let resultCount = 0;
  const submitMatches: SubmitMatch[] = [];

  /** A grouped card whose rows are filtered by the settings search query. */
  const group = (
    id: string,
    title: string | undefined,
    items: Item[],
    footer?: string,
    description?: string,
  ): React.ReactNode => {
    const visible = items.filter((it) => show(title ?? '', ...it.keys));
    resultCount += visible.length;
    for (const it of visible) {
      submitMatches.push({
        id: it.id,
        keywords: [title ?? '', ...it.keys],
        navigable: Boolean(it.onActivate),
        activate: it.onActivate,
      });
    }
    if (visible.length === 0) return null;
    return (
      <SettingsSection key={id} title={title} description={q ? undefined : description} footer={q ? undefined : footer}>
        {visible.map((it, i) => (
          <React.Fragment key={it.id}>{it.render(i === visible.length - 1)}</React.Fragment>
        ))}
      </SettingsSection>
    );
  };

  const themeValue = THEME_SHORT[themePrefs.theme] ?? 'System';
  const densityValue = DENSITY_LABELS[prefs.density ?? 'comfortable'] ?? 'Comfortable';
  const calendarView = prefs.calendar?.defaultView ?? 'workweek';

  const accountItems: Item[] = [
    ...accounts.map(
      (account): Item => ({
        id: account.accountId,
        keys: [account.email, account.displayName ?? '', 'account', 'accounts'],
        render: (isLast) => {
          const isActive = account.accountId === activeAccount?.accountId;
          return (
            <SettingsRow
              icon={
                <View style={[styles.avatarSmall, { backgroundColor: avatarColor(account.email) }]}>
                  <Text style={styles.avatarSmallText}>{initialsFor(account.displayName || account.email)}</Text>
                </View>
              }
              label={account.email}
              subtitle={accountSubtitle(account)}
              onPress={() => switchAccount(account)}
              disabled={switchingId !== null}
              isLast={isLast}
              accessibilityHint={account.needsReauth ? 'Manage accounts to reconnect' : isActive ? 'Active mailbox' : 'Makes this the active mailbox'}
              rightElement={
                switchingId === account.accountId ? (
                  <ActivityIndicator size="small" color={colors.muted} />
                ) : isActive ? (
                  <Check size={18} color={colors.accent} />
                ) : undefined
              }
            />
          );
        },
      })
    ),
    {
      id: 'addAccount',
      keys: [...SETTINGS_ROW_KEYWORDS.addAccount],
      onActivate: () => setSheet('addAccount'),
      render: (isLast) => (
        <SettingsRow
          icon={<UserPlus size={18} color={iconColor} />}
          label="Add account"
          subtitle="Gmail, Outlook, iCloud, Yahoo or IMAP"
          onPress={() => setSheet('addAccount')}
          showChevron
          isLast={isLast}
        />
      ),
    },
    {
      id: 'manageAccounts',
      keys: [...SETTINGS_ROW_KEYWORDS.manageAccounts],
      onActivate: () => setSheet('accounts'),
      render: (isLast) => (
        <SettingsRow
          icon={<Users size={18} color={iconColor} />}
          label="Manage accounts"
          subtitle="Sync or disconnect addresses"
          onPress={() => setSheet('accounts')}
          showChevron
          isLast={isLast}
        />
      ),
    },
  ];

  const quantyItems: Item[] = [
    {
      id: 'quantyChat',
      keys: [...SETTINGS_ROW_KEYWORDS.quantyChat],
      onActivate: () => navigation.navigate('Mail', { openQuanty: true }),
      render: (isLast) => (
        <SettingsRow icon={<Sparkles size={18} color={iconColor} />} label="Open Quanty chat"
          onPress={() => navigation.navigate('Mail', { openQuanty: true })} showChevron isLast={isLast} />
      ),
    },
    {
      id: 'manifest', keys: [...SETTINGS_ROW_KEYWORDS.manifest],
      onActivate: openManifest,
      render: (isLast) => (
        <SettingsRow icon={<Server size={18} color={iconColor} />} label="MCP manifest"
          subtitle={`Pending approvals: ${mcpLoading ? 'Checking…' : pending ?? 'Unavailable'} · Read-only`}
          onPress={openManifest} showChevron isLast={isLast} />
      ),
    },
  ];

  const mailItems: Item[] = [
    {
      id: 'notifications',
      keys: [...SETTINGS_ROW_KEYWORDS.notifications],
      onActivate: () => setSheet('notifications'),
      render: (isLast) => (
        <SettingsRow
          icon={<Bell size={18} color={iconColor} />}
          label="Notifications"
          value={notificationPrefs.enabled ? NOTIFICATION_MODE_LABELS[notificationPrefs.mode] : 'Off'}
          onPress={() => setSheet('notifications')}
          showChevron
          isLast={isLast}
        />
      ),
    },
    {
      id: 'signature',
      keys: [...SETTINGS_ROW_KEYWORDS.signature],
      onActivate: () => setPage('signature'),
      render: (isLast) => (
        <SettingsRow
          icon={<SquarePen size={18} color={iconColor} />}
          label="Signature"
          value={prefs.signatureEnabled && prefs.signature ? 'On' : 'Off'}
          onPress={() => setPage('signature')}
          showChevron
          isLast={isLast}
        />
      ),
    },
    {
      id: 'swipe',
      keys: [...SETTINGS_ROW_KEYWORDS.swipe],
      onActivate: () => setSheet('swipe'),
      render: (isLast) => (
        <SettingsRow
          icon={<Sliders size={18} color={iconColor} />}
          label="Swipe options"
          subtitle={`Left: ${getSwipeActionLabel(swipePrefs.left)} · Right: ${getSwipeActionLabel(swipePrefs.right)}`}
          onPress={() => setSheet('swipe')}
          showChevron
          isLast={isLast}
        />
      ),
    },
    {
      id: 'focused',
      keys: [...SETTINGS_ROW_KEYWORDS.focused],
      render: (isLast) => (
        <SettingsRow
          icon={<Inbox size={18} color={iconColor} />}
          label="Focused Inbox"
          isLast={isLast}
          rightElement={
            <ObsidianSwitch
              value={prefs.focusedInbox !== false}
              onValueChange={(next) => updatePref('focusedInbox', { focusedInbox: next })}
              disabled={savingPref === 'focusedInbox'}
              accessibilityLabel="Focused Inbox"
            />
          }
        />
      ),
    },
    {
      id: 'thread',
      keys: [...SETTINGS_ROW_KEYWORDS.thread],
      render: (isLast) => (
        <SettingsRow
          icon={<Mail size={18} color={iconColor} />}
          label="Organize by thread"
          isLast={isLast}
          rightElement={
            <ObsidianSwitch
              value={prefs.conversationView !== false}
              onValueChange={(next) => updatePref('conversationView', { conversationView: next })}
              disabled={savingPref === 'conversationView'}
              accessibilityLabel="Organize by thread"
            />
          }
        />
      ),
    },
    {
      id: 'autoReply',
      keys: [...SETTINGS_ROW_KEYWORDS.autoReply],
      onActivate: () => setPage('autoReply'),
      render: (isLast) => (
        <SettingsRow
          icon={<Clock size={18} color={iconColor} />}
          label="Automatic replies"
          value={prefs.autoReply?.enabled ? 'On' : 'Off'}
          onPress={() => setPage('autoReply')}
          showChevron
          isLast={isLast}
        />
      ),
    },
    {
      id: 'undo',
      keys: [...SETTINGS_ROW_KEYWORDS.undo],
      onActivate: () => {
        if (savingPref !== 'undoSend') setSheet('undoSend');
      },
      render: (isLast) => (
        <SettingsRow
          icon={<Clock size={18} color={iconColor} />}
          label="Undo send"
          value={undoSendOptionLabel(undoSeconds)}
          onPress={() => setSheet('undoSend')}
          disabled={savingPref === 'undoSend'}
          showChevron
          isLast={isLast}
        />
      ),
    },
    {
      id: 'hideSignatures',
      keys: [...SETTINGS_ROW_KEYWORDS.hideSignatures],
      render: (isLast) => (
        <SettingsRow
          icon={<FileText size={18} color={iconColor} />}
          label="Hide signatures in threads"
          isLast={isLast}
          rightElement={
            <ObsidianSwitch
              value={prefs.hideSignatures === true}
              onValueChange={(next) => updatePref('hideSignatures', { hideSignatures: next })}
              disabled={savingPref === 'hideSignatures'}
              accessibilityLabel="Hide signatures in threads"
            />
          }
        />
      ),
    },
    {
      id: 'labels',
      keys: [...SETTINGS_ROW_KEYWORDS.labels],
      onActivate: () => setSheet('labels'),
      render: (isLast) => (
        <SettingsRow
          icon={<Tag size={18} color={iconColor} />}
          label="Labels"
          onPress={() => setSheet('labels')}
          showChevron
          isLast={isLast}
        />
      ),
    },
  ];

  const calendarItems: Item[] = [
    {
      id: 'calendar',
      keys: [...SETTINGS_ROW_KEYWORDS.calendar],
      onActivate: () => setPage('calendar'),
      render: (isLast) => (
        <SettingsRow
          icon={<Calendar size={18} color={iconColor} />}
          label="Calendar preferences"
          subtitle="Week start, default view and work hours"
          value={CALENDAR_VIEW_LABELS[calendarView] ?? 'Work week'}
          onPress={() => setPage('calendar')}
          showChevron
          isLast={isLast}
        />
      ),
    },
  ];

  const displayItems: Item[] = [
    {
      id: 'appearance',
      keys: [...SETTINGS_ROW_KEYWORDS.appearance],
      onActivate: () => setPage('appearance'),
      render: (isLast) => (
        <SettingsRow
          icon={<Moon size={18} color={iconColor} />}
          label="Display & appearance"
          subtitle={`Theme: ${themeValue} · Density: ${densityValue}`}
          onPress={() => setPage('appearance')}
          showChevron
          isLast={isLast}
        />
      ),
    },
  ];

  const privacyItems: Item[] = [
    {
      id: 'security',
      keys: [...SETTINGS_ROW_KEYWORDS.security],
      onActivate: () => setPage('security'),
      render: (isLast) => (
        <SettingsRow
          icon={<ShieldCheck size={18} color={iconColor} />}
          label="Security"
          subtitle="Signed-in devices and passkeys"
          onPress={() => setPage('security')}
          showChevron
          isLast={isLast}
        />
      ),
    },
    {
      id: 'password',
      keys: [...SETTINGS_ROW_KEYWORDS.password],
      onActivate: () => setPage('password'),
      render: (isLast) => (
        <SettingsRow
          icon={<Key size={18} color={iconColor} />}
          label="Change password"
          onPress={() => setPage('password')}
          showChevron
          isLast={isLast}
        />
      ),
    },
    {
      id: 'blocked',
      keys: [...SETTINGS_ROW_KEYWORDS.blocked],
      onActivate: () => setSheet('blocked'),
      render: (isLast) => (
        <SettingsRow
          icon={<Shield size={18} color={iconColor} />}
          label="Blocked senders"
          onPress={() => setSheet('blocked')}
          showChevron
          isLast={isLast}
        />
      ),
    },
    {
      id: 'export',
      keys: [...SETTINGS_ROW_KEYWORDS.exportData],
      render: (isLast) => (
        <SettingsRow
          icon={<FileText size={18} color={iconColor} />}
          label="Export my data"
          subtitle="Threads, drafts and labels as JSON"
          onPress={handleExport}
          disabled={exporting}
          rightElement={exporting ? <ActivityIndicator size="small" color={colors.muted} /> : undefined}
          isLast={isLast}
        />
      ),
    },
  ];

  const helpItems: Item[] = [
    {
      id: 'feedback',
      keys: [...SETTINGS_ROW_KEYWORDS.feedback],
      onActivate: () => setSheet('feedback'),
      render: (isLast) => (
        <SettingsRow
          icon={<CircleHelp size={18} color={iconColor} />}
          label="Help & feedback"
          onPress={() => setSheet('feedback')}
          showChevron
          isLast={isLast}
        />
      ),
    },
  ];

  const aboutItems: Item[] = [
    {
      id: 'server',
      keys: [...SETTINGS_ROW_KEYWORDS.server],
      onActivate: openServerSheet,
      render: (isLast) => (
        <SettingsRow
          icon={<Server size={18} color={iconColor} />}
          label="Server"
          value={customServerUrl ? hostOf(customServerUrl) : `${hostOf(DEFAULT_API_BASE_URL)} (default)`}
          onPress={openServerSheet}
          showChevron
          isLast={isLast}
        />
      ),
    },
    {
      id: 'version',
      keys: [...SETTINGS_ROW_KEYWORDS.version],
      render: (isLast) => (
        <SettingsRow icon={<Info size={18} color={iconColor} />} label="About QuantMail" value={APP_VERSION_LABEL} isLast={isLast} />
      ),
    },
  ];

  const sections = [
    group('accounts', 'Accounts', accountItems, 'Tap an address to make it your active mailbox.'),
    group('quanty', 'Quanty & AI', quantyItems),
    group('mail', 'Mail', mailItems, undefined, 'How mail is sorted, sent and shown on this account.'),
    group('calendar', 'Calendar', calendarItems),
    group('display', 'Display', displayItems),
    group('privacy', 'Privacy & security', privacyItems, undefined, 'Devices, passkeys, blocked senders and your data.'),
    group('help', 'Help', helpItems),
    group('about', 'About', aboutItems),
  ];
  const signOutVisible = show('sign out', 'log out', 'logout');
  const searchSummary = settingsResultSummary(query, resultCount + (signOutVisible && q !== '' ? 1 : 0));

  const handleSearchSubmit = () => {
    const targetId = signOutVisible ? null : settingsSubmitMatch(query, submitMatches);
    const target = targetId ? submitMatches.find((entry) => entry.id === targetId) : undefined;
    rn.Keyboard?.dismiss?.();
    if (target?.activate) target.activate();
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.huge }]}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => { void load('refresh'); void loadMcp(); }} tintColor={colors.muted} />
        }
      >
        <View style={styles.headerRow}>
          <TouchableOpacity
            style={styles.backButton}
            onPress={() => navigation.canGoBack() ? navigation.goBack() : navigation.navigate('Mail')}
            accessibilityRole="button"
            accessibilityLabel="Back from Settings"
          >
            <ChevronLeft size={24} color={colors.text} />
          </TouchableOpacity>
          <Text style={[styles.title, { color: colors.text }]} accessibilityRole="header">
            Settings
          </Text>
        </View>

        <View style={styles.searchBox}>
          <Search size={16} color={colors.muted} />
          <TextInput
            style={styles.searchInput}
            value={query}
            onChangeText={setQuery}
            placeholder="Search settings"
            placeholderTextColor={colors.muted}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            onSubmitEditing={handleSearchSubmit}
            accessibilityLabel="Search settings"
            accessibilityHint="Type to filter settings. Search opens the setting when exactly one match is shown."
          />
          {query ? (
            <TouchableOpacity
              style={styles.clearSearch}
              onPress={() => setQuery('')}
              accessibilityRole="button"
              accessibilityLabel="Clear search"
            >
              <X size={16} color={colors.muted} />
            </TouchableOpacity>
          ) : null}
        </View>

        {q !== '' ? (
          <Text style={styles.searchSummary} accessibilityLiveRegion="polite" accessibilityRole="text">
            {searchSummary}
          </Text>
        ) : null}

        {q === '' ? (
          <View style={styles.profileCard}>
            <View style={[styles.avatar, { backgroundColor: avatarColor(primaryEmail || displayName) }]}>
              <Text style={styles.avatarText}>{initialsFor(displayName)}</Text>
            </View>
            <View style={styles.profileText}>
              <Text style={styles.profileName} numberOfLines={1}>
                {displayName}
              </Text>
              {primaryEmail ? (
                <Text style={styles.profileEmail} numberOfLines={1}>
                  {primaryEmail}
                </Text>
              ) : null}
            </View>
            {initialLoading ? <ActivityIndicator size="small" color={colors.muted} /> : null}
          </View>
        ) : null}

        {loadError ? (
          <View style={styles.stateBlock}>
            <InlineState error={loadError} onRetry={() => load('refresh')} />
          </View>
        ) : null}
        {!initialLoading && accounts.length === 0 && !loadError && q === '' ? (
          <View style={styles.stateBlock}>
            <InlineState empty="No mailboxes connected yet." />
          </View>
        ) : null}
        {accountNotice ? (
          <View style={styles.stateBlock}>
            <InlineState error={accountNotice} />
          </View>
        ) : null}
        {prefError ? (
          <View style={styles.stateBlock}>
            <InlineState error={prefError} />
          </View>
        ) : null}
        {exportError ? (
          <View style={styles.stateBlock}>
            <InlineState error={exportError} onRetry={handleExport} />
          </View>
        ) : null}

        {sections}

        {signOutVisible ? (
          <SettingsSection>
            <SettingsRow
              label={loggingOut ? 'Signing out…' : 'Sign out'}
              destructive
              onPress={confirmLogout}
              disabled={loggingOut}
              isLast
            />
          </SettingsSection>
        ) : null}

        {q !== '' && !sections.some(Boolean) && !signOutVisible ? (
          <InlineState empty="Try another word, such as signature, theme or password." />
        ) : null}
      </ScrollView>

      <SwipeSettingsModal
        visible={sheet === 'swipe'}
        initialPrefs={swipePrefs}
        onClose={closeSheet}
        onSave={setSwipePrefs}
      />
      <ThemeModal visible={sheet === 'theme'} onClose={closeSheet} />
      <NotificationsModal
        visible={sheet === 'notifications'}
        onClose={closeSheet}
        onChanged={(next) => setPrefs((p) => ({ ...p, notifications: next }))}
      />
      <LabelsModal visible={sheet === 'labels'} onClose={closeSheet} />
      <UndoSendModal
        visible={sheet === 'undoSend'}
        current={undoSeconds}
        onClose={closeSheet}
        onSelect={(seconds) => {
          void updatePref('undoSend', { undoSendSeconds: seconds });
        }}
      />
      <BlockedSendersModal visible={sheet === 'blocked'} onClose={closeSheet} />
      <FeedbackSheetModal
        visible={sheet === 'feedback'}
        accounts={accounts}
        activeAccount={activeAccount}
        userProfile={profile}
        onClose={closeSheet}
      />
      <AddAccountModal visible={sheet === 'addAccount'} onClose={closeSheet} onConnected={handleAccountConnected} />

      <Modal
        visible={sheet === 'accounts'}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={closeAccountManager}
      >
        <AccountScreen
          onClose={closeAccountManager}
          onAccountChanged={(account) => setActiveAccountIdState(account?.accountId ?? null)}
        />
      </Modal>

      <Modal visible={sheet === 'manifest'} animationType="slide" presentationStyle="pageSheet" onRequestClose={closeSheet}>
        <View style={[styles.sheet, { paddingTop: Platform.OS === 'android' ? insets.top : 0 }]}>
          <SheetHeader title="MCP manifest" onClose={closeSheet} />
          <ScrollView contentContainerStyle={[styles.sheetContent, { paddingBottom: insets.bottom + spacing.xxl }]}>
            <Text style={styles.fieldLabel}>Pending approvals: {mcpLoading ? 'Checking…' : pending ?? 'Unavailable'}</Text>
            {mcpLoading ? <InlineState loading /> : (
              <>
                {manifest === null || pending === null ? (
                  <InlineState error={manifest === null ? 'Manifest unavailable.' : 'Approvals unavailable.'} onRetry={loadMcp} />
                ) : null}
                {manifest ? <Text selectable style={styles.helpText}>{manifest}</Text> : null}
              </>
            )}
          </ScrollView>
        </View>
      </Modal>

      <Modal visible={sheet === 'server'} animationType="slide" presentationStyle="pageSheet" onRequestClose={closeSheet}>
        <View style={[styles.sheet, { paddingTop: Platform.OS === 'android' ? insets.top : 0 }]}>
          <SheetHeader
            title="Server"
            onClose={closeSheet}
            actionLabel="Save"
            onAction={saveServer}
            actionBusy={serverSaving}
            actionDisabled={serverSaving}
          />
          <ScrollView contentContainerStyle={styles.sheetContent} keyboardShouldPersistTaps="handled">
            <Text style={styles.fieldLabel}>Server address</Text>
            <TextInput
              style={styles.input}
              value={serverDraft}
              onChangeText={(text: string) => {
                setServerDraft(text);
                setServerError(null);
                setHealth({ state: 'idle' });
              }}
              placeholder={DEFAULT_API_BASE_URL}
              placeholderTextColor={colors.muted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              accessibilityLabel="Server address"
            />
            <Text style={styles.helpText}>
              Leave empty to use the QuantMail server. Only change this if you run your own QuantMail backend.
            </Text>
            {serverError ? <InlineState error={serverError} /> : null}

            <View style={styles.serverActions}>
              <TouchableOpacity
                style={styles.secondaryButton}
                onPress={testServer}
                disabled={health.state === 'checking'}
                accessibilityRole="button"
              >
                {health.state === 'checking' ? (
                  <ActivityIndicator size="small" color={colors.text} />
                ) : (
                  <Globe size={16} color={colors.text} />
                )}
                <Text style={styles.secondaryButtonText}>Test connection</Text>
              </TouchableOpacity>
              {customServerUrl || serverDraft ? (
                <TouchableOpacity
                  style={styles.secondaryButton}
                  onPress={() => {
                    setServerDraft('');
                    setServerError(null);
                    setHealth({ state: 'idle' });
                  }}
                  accessibilityRole="button"
                >
                  <Text style={styles.secondaryButtonText}>Use default</Text>
                </TouchableOpacity>
              ) : null}
            </View>

            {health.state === 'ok' ? (
              <View style={styles.healthOk}>
                <Check size={16} color={colors.success} />
                <Text style={styles.healthOkText}>{health.message}</Text>
              </View>
            ) : null}
            {health.state === 'error' ? <InlineState error={health.message} onRetry={testServer} /> : null}
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
};

const useStyles = makeStyles((c) => ({
  container: {
    flex: 1,
    backgroundColor: c.background,
  },
  content: {
    paddingHorizontal: spacing.base,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: spacing.md,
    marginBottom: spacing.lg,
  },
  backButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: spacing.xs,
    marginLeft: -spacing.sm,
  },
  title: {
    flex: 1,
    fontSize: typography.fontSizes.display,
    lineHeight: typography.lineHeights.display,
    fontWeight: typography.fontWeights.bold,
    color: c.text,
  },
  profileCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: c.surface,
    borderRadius: radii.xl,
    borderWidth: 1,
    borderColor: c.borderSubtle,
    padding: spacing.base,
    marginBottom: spacing.xl,
  },
  avatar: {
    width: 48,
    height: 48,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: spacing.md,
  },
  avatarText: {
    color: '#FFFFFF',
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.semibold,
  },
  profileText: {
    flex: 1,
    minWidth: 0,
  },
  profileName: {
    color: c.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.semibold,
  },
  profileEmail: {
    color: c.textSecondary,
    fontSize: typography.fontSizes.sm,
    marginTop: spacing.xxs,
  },
  avatarSmall: {
    width: 28,
    height: 28,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarSmallText: {
    color: '#FFFFFF',
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.semibold,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 44,
    backgroundColor: c.surface,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: c.borderSubtle,
    paddingLeft: spacing.base,
    paddingRight: spacing.xs,
    marginBottom: spacing.lg,
  },
  clearSearch: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchSummary: {
    color: c.muted,
    fontSize: typography.fontSizes.sm,
    marginTop: -spacing.sm,
    marginBottom: spacing.md,
    paddingHorizontal: spacing.xs,
  },
  searchInput: {
    flex: 1,
    color: c.text,
    fontSize: typography.fontSizes.base,
    minHeight: 44,
    paddingVertical: 0,
  },
  stateBlock: {
    marginTop: -spacing.md,
    marginBottom: spacing.xl,
  },
  sheet: {
    flex: 1,
    backgroundColor: c.modalBackground,
  },
  sheetContent: {
    padding: spacing.base,
    gap: spacing.md,
  },
  fieldLabel: {
    color: c.textSecondary,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
  input: {
    backgroundColor: c.surface,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radii.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    color: c.text,
    fontSize: typography.fontSizes.base,
  },
  helpText: {
    color: c.muted,
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.sm,
  },
  serverActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    flexWrap: 'wrap',
  },
  secondaryButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 44,
    backgroundColor: c.surface,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radii.lg,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.sm,
  },
  secondaryButtonText: {
    color: c.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
  healthOk: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: c.successSubtle,
    borderRadius: radii.lg,
    padding: spacing.md,
  },
  healthOkText: {
    color: c.success,
    fontSize: typography.fontSizes.sm,
    flex: 1,
  },
}));
