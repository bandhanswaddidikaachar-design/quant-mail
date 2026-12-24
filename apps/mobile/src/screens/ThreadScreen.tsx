import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  Calendar,
  Check,
  ChevronDown,
  Clock,
  Check as MailOpen,
  Copy,
  Mail,
  Plus,
  RefreshCw,
  Search as SearchIcon,
  Sparkles,
  Tag,
  ShieldAlert,
  ShieldCheck,
  Star,
  Trash2,
} from 'lucide-react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { summarizeThreadWithQuanty, type ThreadSummaryResult } from '../lib/api-ai';
import { createEvent } from '../lib/api-calendar';
import { failureMessage, failureTitle } from '../lib/attachment-open';
import { openAttachmentWithFallback, rowActionFor } from '../lib/attachment-runtime';
import {
  detectedEventKey,
  confirmedEventId,
  draftFromDetectedEvent,
  draftWhenLabel,
  editorPrefillFromDetectedEvent,
  type CalendarDraft,
  type DetectedEventInput,
} from '../lib/detected-events';
import { quantyNavigation, type ThreadNavigator } from '../lib/quanty-navigation';
import { QuantyChatModal } from '../components/QuantyChatModal';
import {
  EllipsisIcon,
  ForwardIcon as Forward,
  ReplyAllIcon as ReplyAll,
  ReplyIcon as Reply,
} from '../components/mail-icons';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { Account, Message, RootStackParamList } from '../types';
import { apiClient } from '../lib/api-client';
import { storage } from '../lib/storage';
import { isOfflineError, loadCachedThread, saveCachedThread } from '../lib/offline-cache';
import { isSystemSender } from '../lib/thread-groups';
import {
  aiReplySuggestions,
  blockSender,
  createLabel,
  getPrefs,
  listLabels,
  moveThread,
  patchThread,
  reportThread,
  setThreadLabels,
  snoozeThread,
  stripHtmlSignature,
  stripSignature,
} from '../lib/api-mail';
import type { LabeledThread, MailLabel, MoveFolder, ReportReason } from '../lib/api-mail';
import {
  attachmentSizeOf,
  authBadgeOf,
  avatarColor,
  ccListOf,
  errorMessage,
  formatBytes,
  formatFullDate,
  formatMailDate,
  formatScheduledAt,
  initialsFor,
  messageDateOf,
  quoteMessage,
  recipientListOf,
  senderAddressOf,
  senderNameOf,
  snoozePresets,
  threadMessages,
} from '../lib/mail-utils';
import type { SnoozePreset } from '../lib/mail-utils';
import { toggleImageConsent } from '../lib/html-image';
import { HtmlMessageView } from '../components/HtmlMessageView';
import {
  composeParamsFor,
  contentBottomPadding,
  folderDisplayName,
  initialExpandedKeys,
  isExpanded,
  offersReplyAll,
  overridesForAll,
  recipientSummary,
  toggledOverrides,
  type ReplySource,
} from '../lib/thread-reader';

type EditorNavigator = (screen: 'EventEditor', params?: RootStackParamList['EventEditor']) => void;

export interface ThreadScreenProps {
  navigation: {
    goBack: () => void;
    navigate: ThreadNavigator & EditorNavigator;
  };
  route: { params: { threadId: string; subject?: string } };
}

interface MenuEntry {
  id: string;
  label: string;
  destructive?: boolean;
  onPress: () => void;
}

const MOVE_TARGETS: Array<{ folder: MoveFolder; label: string }> = [
  { folder: 'INBOX', label: 'Inbox' },
  { folder: 'ARCHIVE', label: 'Archive' },
  { folder: 'SPAM', label: 'Spam' },
  { folder: 'TRASH', label: 'Trash' },
];

const REPORT_REASONS: Array<{ reason: ReportReason; label: string }> = [
  { reason: 'spam', label: 'Report as spam' },
  { reason: 'phishing', label: 'Report phishing' },
  { reason: 'other', label: 'Report other problem' },
];

/** Minimum touch target on iOS and Android (points / dp). */
const MIN_TOUCH = 44;
const HIT_SLOP = { top: 12, bottom: 12, left: 8, right: 8 } as const;

type EventAddState =
  | { status: 'saving' }
  | { status: 'added'; eventId: string }
  | { status: 'error'; message: string };

function haptic(kind: 'select' | 'success' | 'error'): void {
  try {
    const run =
      kind === 'select'
        ? Haptics.selectionAsync()
        : Haptics.notificationAsync(
            kind === 'success' ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error,
          );
    void run.catch(() => undefined);
  } catch {
    // Haptics are optional (web, simulators).
  }
}

function localTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

function previewOf(message: Message): string {
  const line = (message.body ?? '')
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  return line ?? '';
}

export function ThreadScreen({ navigation, route }: ThreadScreenProps): React.ReactNode {
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const styles = useStyles();
  const threadId = route.params.threadId;
  const [thread, setThread] = useState<LabeledThread | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const refreshingRef = useRef(false);
  const refreshThread = () => {
    if (refreshingRef.current || loading) return;
    refreshingRef.current = true;
    setRefreshing(true);
    setAttempt((value) => value + 1);
  };
  const [imagesAllowedFor, setImagesAllowedFor] = useState<Set<Message>>(() => new Set());
  const [expandedMessages, setExpandedMessages] = useState<Record<string, boolean>>({});
  const [expandedRecipients, setExpandedRecipients] = useState<Record<string, boolean>>({});
  const [menuOpen, setMenuOpen] = useState(false);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [hideSignatures, setHideSignatures] = useState(false);
  const [labels, setLabels] = useState<MailLabel[]>([]);
  const [labelsError, setLabelsError] = useState<string | null>(null);
  const [labelsLoading, setLabelsLoading] = useState(false);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const [labelQuery, setLabelQuery] = useState('');
  const [labelBusy, setLabelBusy] = useState<string | null>(null);
  const [reportOpen, setReportOpen] = useState(false);
  const [reportNote, setReportNote] = useState('');
  const [moveOpen, setMoveOpen] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const [summary, setSummary] = useState<ThreadSummaryResult | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [quantyOpen, setQuantyOpen] = useState(false);
  const [copiedOtp, setCopiedOtp] = useState<string | null>(null);
  const [openingAttachment, setOpeningAttachment] = useState<string | null>(null);
  const [dockHeight, setDockHeight] = useState(0);
  const [eventStates, setEventStates] = useState<Record<string, EventAddState>>({});
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const presets: SnoozePreset[] = useMemo(() => snoozePresets(), []);

  const showToast = (text: string) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast(text);
    toastTimer.current = setTimeout(() => setToast(null), 2600);
  };

  useEffect(
    () => () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );

  useEffect(() => {
    setSummary(null);
    setSummaryError(null);
    setSummaryOpen(false);
    setCopiedOtp(null);
    setEventStates({});
    setOpeningAttachment(null);
    setImagesAllowedFor(new Set());
  }, [threadId]);

  const runQuantySummary = async () => {
    setSummaryOpen(true);
    setSummaryLoading(true);
    setSummaryError(null);
    try {
      const res = await summarizeThreadWithQuanty(threadId);
      setSummary(res);
    } catch (cause) {
      setSummaryError(errorMessage(cause));
    } finally {
      setSummaryLoading(false);
    }
  };

  const copyOtp = async (code: string) => {
    try {
      await Clipboard.setStringAsync(code);
      setCopiedOtp(code);
      haptic('success');
      showToast('OTP copied to clipboard');
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopiedOtp((prev) => (prev === code ? null : prev)), 2200);
    } catch {
      // ignore clipboard errors
    }
  };

  const lastSender = messages.length > 0 ? senderAddressOf(messages[messages.length - 1]) : thread?.primarySender ?? '';
  const smartRepliesAllowed = Boolean(thread) && messages.length > 0 && !isSystemSender(lastSender);

  useEffect(() => {
    setSuggestions([]);
    if (!smartRepliesAllowed) return;
    let cancelled = false;
    aiReplySuggestions(threadId)
      .then((list) => {
        if (!cancelled) setSuggestions(list);
      })
      .catch(() => {
        // Smart replies are optional; the reply actions stay available.
      });
    return () => {
      cancelled = true;
    };
  }, [threadId, smartRepliesAllowed]);

  useEffect(() => {
    let cancelled = false;
    const keepThread = thread?.threadId === threadId;
    if (!keepThread) setLoading(true);
    setError(null);
    Promise.all([
      apiClient.getThread(threadId),
      apiClient.getAccounts().catch(() => storage.getAccounts().catch(() => accounts)),
      getPrefs().catch(() => ({ hideSignatures })),
      storage.getActiveAccountId().catch(() => null),
    ])
      .then(([result, accountRows, prefs, activeId]) => {
        if (cancelled) return;
        const resolved =
          result.messages && result.messages.length > 0 ? result.messages : threadMessages(result.thread);
        setThread(result.thread as LabeledThread);
        setImagesAllowedFor(new Set());
        setMessages(resolved);
        setAccounts(accountRows);
        setHideSignatures(prefs.hideSignatures === true);
        if (!keepThread) setExpandedMessages({});
        const ids = result.thread.accountIds ?? [];
        const accountId = activeId && ids.includes(activeId) ? activeId : ids[0] ?? activeId;
        setSelectedAccountId(accountId);
        void saveCachedThread(accountId ?? 'default', result.thread, resolved).catch(() => undefined);
      })
      .catch(async (cause: unknown) => {
        if (cancelled) return;
        if (!keepThread && isOfflineError(cause)) {
          const activeId = await storage.getActiveAccountId().catch(() => null);
          const cached = await loadCachedThread(activeId, threadId).catch(() => null);
          if (!cancelled && cached) {
            setThread(cached.thread as LabeledThread);
            setImagesAllowedFor(new Set());
            setMessages(cached.messages);
            const cachedAccounts = await storage.getAccounts().catch(() => []);
            if (cancelled) return;
            setAccounts(cachedAccounts);
            setSelectedAccountId(activeId ?? cached.thread.accountIds?.[0] ?? null);
            setError('Offline — showing a cached conversation.');
            return;
          }
        }
        if (!cancelled) setError(errorMessage(cause));
      })
      .finally(() => {
        if (cancelled) return;
        refreshingRef.current = false;
        setRefreshing(false);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [threadId, attempt]);

  const loadLabels = async (): Promise<void> => {
    setLabelsLoading(true);
    setLabelsError(null);
    try {
      setLabels(await listLabels());
    } catch (cause) {
      setLabelsError(errorMessage(cause));
    } finally {
      setLabelsLoading(false);
    }
  };

  useEffect(() => {
    void loadLabels();
  }, []);

  const latestIndex = messages.length - 1;

  const messageKeyOf = (message: Message, index: number): string =>
    message.id || message.messageId || `message-${index}`;

  const defaultExpanded = useMemo(
    () => initialExpandedKeys(messages.map((message, index) => ({ key: messageKeyOf(message, index), unread: message.unread }))),
    [messages],
  );

  const labelChips = useMemo(() => {
    if (!thread) return [];
    const chips: Array<{ key: string; text: string; color: string }> = [
      { key: 'folder', text: folderDisplayName(thread.folder), color: colors.textSecondary },
    ];
    if (thread.category) {
      chips.push({
        key: 'category',
        text: thread.category,
        color: colors.categories[thread.category] ?? colors.accent,
      });
    }
    if (thread.pinned) {
      chips.push({ key: 'pin', text: 'PINNED', color: colors.accent });
    }
    if (thread.snoozedUntil) {
      chips.push({
        key: 'snooze',
        text: `SNOOZED ${formatScheduledAt(thread.snoozedUntil).toUpperCase()}`,
        color: colors.warning,
      });
    }
    return chips;
  }, [thread, colors]);

  const appliedLabelIds: string[] = thread?.labels ?? [];

  const appliedLabels = useMemo(
    () =>
      appliedLabelIds.map(
        (id) => labels.find((label) => label.id === id || label.name === id) ?? { id, name: id, color: colors.accent },
      ),
    [appliedLabelIds, labels, colors],
  );

  const filteredLabels = useMemo(() => {
    const query = labelQuery.trim().toLowerCase();
    if (!query) return labels;
    return labels.filter((label) => label.name.toLowerCase().includes(query));
  }, [labels, labelQuery]);

  const exactLabelMatch = labels.some((label) => label.name.toLowerCase() === labelQuery.trim().toLowerCase());

  const isMessageExpanded = (key: string): boolean => isExpanded(key, expandedMessages, defaultExpanded);

  const toggleMessage = (key: string) => {
    setExpandedMessages((current) => toggledOverrides(key, current, defaultExpanded));
  };

  const allKeys = messages.map((message, index) => messageKeyOf(message, index));
  const allExpanded = allKeys.length > 0 && allKeys.every((key) => isMessageExpanded(key));
  const setAllExpanded = (expanded: boolean) => setExpandedMessages(overridesForAll(allKeys, expanded));

  const toggleRecipients = (key: string) => {
    setExpandedRecipients((current) => ({ ...current, [key]: !current[key] }));
  };

  const applyMove = async (folder: MoveFolder, busyKey: string, notice?: string): Promise<void> => {
    if (!thread || busyAction !== null) return;
    setBusyAction(busyKey);
    try {
      await moveThread(thread.threadId, folder);
      if (notice) Alert.alert(notice);
      navigation.goBack();
    } catch (cause) {
      Alert.alert('Action failed', errorMessage(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const applyPatch = async (
    patch: { unread?: boolean; flagged?: boolean; pinned?: boolean },
    busyKey: string,
  ): Promise<void> => {
    if (!thread || busyAction !== null) return;
    setBusyAction(busyKey);
    const previous = thread;
    setThread({ ...thread, ...patch });
    try {
      const updated = await patchThread(thread.threadId, patch);
      if (updated) setThread((current) => (current ? { ...current, ...updated } : updated));
    } catch (cause) {
      setThread(previous);
      Alert.alert('Action failed', errorMessage(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const confirmDelete = () => {
    Alert.alert('Delete thread?', 'The thread moves to Trash.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => void applyMove('TRASH', 'trash') },
    ]);
  };

  const confirmSnooze = async (preset: SnoozePreset): Promise<void> => {
    if (!thread || busyAction !== null) return;
    setBusyAction('snooze');
    try {
      const updated = await snoozeThread(thread.threadId, preset.iso);
      setThread((current) =>
        current ? { ...current, ...(updated ?? {}), snoozedUntil: updated?.snoozedUntil ?? preset.iso } : current,
      );
      setSnoozeOpen(false);
      showToast(`Reminder set for ${preset.label.toLowerCase()}`);
    } catch (cause) {
      Alert.alert('Reminder failed', errorMessage(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const toggleLabel = async (label: MailLabel): Promise<void> => {
    if (!thread || labelBusy !== null) return;
    const applied = appliedLabelIds.includes(label.id) || appliedLabelIds.includes(label.name);
    setLabelBusy(label.id);
    const previous = thread;
    const nextIds = applied
      ? appliedLabelIds.filter((id) => id !== label.id && id !== label.name)
      : [...appliedLabelIds, label.id];
    setThread({ ...thread, labels: nextIds });
    try {
      const updated = await setThreadLabels(
        thread.threadId,
        applied ? { remove: [label.id] } : { add: [label.id] },
      );
      if (updated) setThread((current) => (current ? { ...current, ...updated } : updated));
    } catch (cause) {
      setThread(previous);
      Alert.alert('Label update failed', errorMessage(cause));
    } finally {
      setLabelBusy(null);
    }
  };

  const createAndApplyLabel = async (): Promise<void> => {
    const name = labelQuery.trim();
    if (!name || !thread || labelBusy !== null) return;
    setLabelBusy('new');
    try {
      const created = await createLabel({ name });
      setLabels((current) => [...current, created]);
      setLabelQuery('');
      const updated = await setThreadLabels(thread.threadId, { add: [created.id] });
      setThread((current) =>
        current
          ? { ...current, ...(updated ?? {}), labels: updated?.labels ?? [...(current.labels ?? []), created.id] }
          : current,
      );
    } catch (cause) {
      Alert.alert('Could not create label', errorMessage(cause));
    } finally {
      setLabelBusy(null);
    }
  };

  const submitReport = async (reason: ReportReason): Promise<void> => {
    if (!thread || busyAction !== null) return;
    setBusyAction('report');
    try {
      await reportThread(thread.threadId, reason, reportNote.trim() || undefined);
      setReportOpen(false);
      setReportNote('');
      Alert.alert('Reported', 'The thread was moved to Spam.');
      navigation.goBack();
    } catch (cause) {
      Alert.alert('Report failed', errorMessage(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const confirmBlock = () => {
    if (!thread) return;
    const last = messages[messages.length - 1];
    const address = (last ? senderAddressOf(last) : thread.primarySender) || '';
    if (!address) {
      Alert.alert('No sender address', 'This thread has no sender address to block.');
      return;
    }
    Alert.alert('Block sender?', `Future mail from ${address} goes to Spam.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Block',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setBusyAction('block');
            try {
              await blockSender(address);
              showToast(`Blocked ${address}`);
            } catch (cause) {
              Alert.alert('Block failed', errorMessage(cause));
            } finally {
              setBusyAction(null);
            }
          })();
        },
      },
    ]);
  };

  /**
   * Authenticated download (GET /v1/files/:id/content, Bearer header) -> inline bytes -> http(s) URL.
   * One attachment at a time; the busy key is always cleared.
   */
  const openAttachment = async (
    message: Message,
    attachment: Message['attachments'][number],
    busyKey: string,
  ): Promise<void> => {
    if (openingAttachment !== null) return;
    setOpeningAttachment(busyKey);
    haptic('select');
    try {
      const outcome = await openAttachmentWithFallback({
        messageId: message.id,
        folder: message.folder ?? thread?.folder,
        attachment,
        openViewer: (fileId) =>
          navigation.navigate('FileViewer', {
            fileId,
            filename: attachment.filename,
            contentType: attachment.contentType,
          }),
      });
      if (!outcome.ok) {
        haptic('error');
        Alert.alert(failureTitle(outcome.error.kind), failureMessage(outcome.error, attachment.filename));
      }
    } catch (cause) {
      haptic('error');
      Alert.alert('Could not open attachment', errorMessage(cause));
    } finally {
      setOpeningAttachment(null);
    }
  };

  const setEventState = (key: string, state: EventAddState | null) => {
    setEventStates((current) => {
      const next = { ...current };
      if (state) next[key] = state;
      else delete next[key];
      return next;
    });
  };

  /** Saves through POST /v1/calendar/events. "Added" is shown only after the server returns the event. */
  const saveDetectedEvent = async (key: string, draft: CalendarDraft): Promise<void> => {
    setEventState(key, { status: 'saving' });
    try {
      const timeZone = localTimeZone();
      const created = await createEvent({
        title: draft.title,
        start: draft.start,
        end: draft.end,
        isAllDay: draft.isAllDay,
        ...(timeZone ? { timeZone } : {}),
        ...(draft.description ? { description: draft.description } : {}),
      });
      // Success only with a server-issued id (createEvent returns res.event unvalidated).
      const createdId = confirmedEventId(created);
      if (!createdId) throw new Error('The calendar did not confirm the event');
      setEventState(key, { status: 'added', eventId: createdId });
      haptic('success');
      showToast('Added to your calendar');
    } catch (cause) {
      setEventState(key, { status: 'error', message: errorMessage(cause) });
      haptic('error');
    }
  };

  const openEventEditor = (event: DetectedEventInput) => {
    navigation.navigate('EventEditor', editorPrefillFromDetectedEvent(event, { subject: thread?.subject }));
  };

  const onDetectedEventPress = (key: string, event: DetectedEventInput) => {
    const current = eventStates[key];
    if (current?.status === 'saving') return;
    if (current?.status === 'added') {
      navigation.navigate('EventDetail', { eventId: current.eventId });
      return;
    }
    const draft = draftFromDetectedEvent(event, { subject: thread?.subject });
    if (!draft) {
      // No reliable date: the editor opens with the title only so the user picks the time.
      openEventEditor(event);
      return;
    }
    Alert.alert('Add to calendar?', `${draft.title}\n${draftWhenLabel(draft)}`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Edit first', onPress: () => openEventEditor(event) },
      { text: 'Add', onPress: () => void saveDetectedEvent(key, draft) },
    ]);
  };

  const replySourceOf = (message: Message): ReplySource => ({
    messageId: message.messageId,
    references: message.references,
    sender: senderAddressOf(message),
    to: recipientListOf(message),
    cc: ccListOf(message),
    quoted: quoteMessage(message),
  });

  /** Reply / Reply all / Forward for one message (defaults to the latest). Uses that message's ids and recipients. */
  const composeFromThread = (mode: 'reply' | 'replyAll' | 'forward', replyBody?: string, target?: Message) => {
    if (!thread) return;
    const message = target ?? messages[messages.length - 1];
    const params = composeParamsFor(
      mode,
      message ? replySourceOf(message) : { sender: thread.primarySender ?? '', to: [], cc: [], quoted: '' },
      {
        threadId: thread.threadId,
        subject: thread.subject,
        accountId: selectedAccountId ?? thread.accountIds?.[0],
        selfAddresses: accounts.map((account) => account.email),
      },
      replyBody,
    );
    navigation.navigate('Compose', params);
  };

  const openMessageMenu = (message: Message) => {
    const sender = senderNameOf(message);
    Alert.alert(`Message from ${sender}`, undefined, [
      { text: 'Reply', onPress: () => composeFromThread('reply', undefined, message) },
      { text: 'Reply all', onPress: () => composeFromThread('replyAll', undefined, message) },
      { text: 'Forward', onPress: () => composeFromThread('forward', undefined, message) },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };


  const topBar = (
    <View
      style={[
        styles.topBar,
        { paddingTop: insets.top + spacing.xs, paddingLeft: spacing.xs + insets.left, paddingRight: spacing.xs + insets.right },
      ]}
    >
      <TouchableOpacity
        style={styles.topIcon}
        onPress={() => navigation.goBack()}
        accessibilityRole="button"
        accessibilityLabel="Back"
      >
        <ArrowLeft size={22} color={colors.text} />
      </TouchableOpacity>
      <View style={styles.topSpacer} />
      {thread ? (
        <>
          <TouchableOpacity
            style={styles.topIcon}
            onPress={() => void applyMove('ARCHIVE', 'archive')}
            disabled={busyAction !== null}
            accessibilityRole="button"
            accessibilityLabel="Archive"
          >
            <Archive size={20} color={colors.textSecondary} />
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.topIcon}
            onPress={confirmDelete}
            disabled={busyAction !== null}
            accessibilityRole="button"
            accessibilityLabel="Delete"
          >
            <Trash2 size={20} color={colors.textSecondary} />
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.topIcon}
            onPress={() => void applyPatch({ unread: !thread.unread }, 'read')}
            disabled={busyAction !== null}
            accessibilityRole="button"
            accessibilityLabel={thread.unread ? 'Mark as read' : 'Mark as unread'}
          >
            {thread.unread ? (
              <MailOpen size={20} color={colors.textSecondary} />
            ) : (
              <Mail size={20} color={colors.textSecondary} />
            )}
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.topIcon}
            onPress={() => setMenuOpen(true)}
            disabled={busyAction !== null}
            accessibilityRole="button"
            accessibilityLabel="More actions"
          >
            <EllipsisIcon size={20} color={colors.textSecondary} />
          </TouchableOpacity>
        </>
      ) : null}
    </View>
  );

  if (loading) {
    return (
      <View style={styles.screen}>
        {topBar}
        <View style={styles.centered}>
          <ActivityIndicator color={colors.accent} />
          <Text style={styles.centeredText}>Opening thread</Text>
        </View>
      </View>
    );
  }

  if (!thread || thread.threadId !== threadId) {
    return (
      <View style={styles.screen}>
        {topBar}
        <View style={styles.centered}>
          <AlertTriangle size={30} color={colors.warning} />
          <Text style={styles.centeredTitle}>Thread unavailable</Text>
          <Text style={styles.centeredText}>{error ?? 'This thread could not be found.'}</Text>
          <TouchableOpacity
            style={styles.retryButton}
            onPress={refreshThread}
            accessibilityRole="button"
            accessibilityLabel="Retry loading thread"
          >
            <RefreshCw size={14} color={colors.textInverse} />
            <Text style={styles.retryText}>Retry</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  const riskVisible = thread.phishingVerdict === 'PHISHING' || thread.phishingVerdict === 'SUSPICIOUS';
  const riskColor =
    thread.phishingVerdict === 'PHISHING' ? colors.security.phishing : colors.security.suspicious;
  const riskText = thread.phishingVerdict === 'PHISHING' ? 'Phishing risk' : 'Suspicious';

  const lastMessage = messages[messages.length - 1];
  const canReplyAll = lastMessage
    ? offersReplyAll(replySourceOf(lastMessage), {
        threadId: thread.threadId,
        subject: thread.subject,
        accountId: selectedAccountId ?? thread.accountIds?.[0],
        selfAddresses: accounts.map((account) => account.email),
      })
    : false;
  const starLabel = thread.flagged ? 'Remove star' : 'Star conversation';

  const menuEntries: MenuEntry[] = [
    {
      id: 'snooze',
      label: 'Snooze',
      onPress: () => setSnoozeOpen(true),
    },
    {
      id: 'star',
      label: thread.flagged ? 'Remove flag' : 'Flag',
      onPress: () => void applyPatch({ flagged: !thread.flagged }, 'flag'),
    },
    {
      id: 'pin',
      label: thread.pinned ? 'Unpin' : 'Pin to top',
      onPress: () => void applyPatch({ pinned: !thread.pinned }, 'pin'),
    },
    {
      id: 'read',
      label: thread.unread ? 'Mark as read' : 'Mark as unread',
      onPress: () => void applyPatch({ unread: !thread.unread }, 'read'),
    },
    {
      id: 'labels',
      label: 'Labels',
      onPress: () => setLabelsOpen(true),
    },
    {
      id: 'move',
      label: 'Move to…',
      onPress: () => setMoveOpen(true),
    },
    {
      id: 'block',
      label: 'Block sender',
      destructive: true,
      onPress: confirmBlock,
    },
    ...(thread.folder !== 'INBOX'
      ? [
          {
            id: 'inbox',
            label: 'Move to inbox',
            onPress: () => void applyMove('INBOX', 'inbox', 'Moved to Inbox'),
          },
        ]
      : []),
    ...(thread.folder !== 'SPAM'
      ? [
          {
            id: 'spam',
            label: 'Report spam',
            onPress: () => setReportOpen(true),
          },
        ]
      : []),
    {
      id: 'trash',
      label: 'Move to trash',
      destructive: true,
      onPress: confirmDelete,
    },
  ];

  const renderMessage = (message: Message, index: number) => {
    const key = messageKeyOf(message, index);
    const expanded = isMessageExpanded(key);
    const imagesAllowed = imagesAllowedFor.has(message);
    const sender = senderNameOf(message);
    const address = senderAddressOf(message);
    const date = messageDateOf(message);
    const to = recipientListOf(message);
    const cc = ccListOf(message);
    const recipientsOpen = expandedRecipients[key] === true;
    const badge = authBadgeOf(message);
    const badgeColor =
      badge.state === 'verified'
        ? colors.security.dkimValid
        : badge.state === 'failed'
          ? colors.security.phishing
          : colors.security.neutral;

    return (
      <View key={key} style={[styles.messageItem, expanded && styles.messageCard]}>
        <View style={styles.messageHeader}>
        <TouchableOpacity
          style={styles.messageRow}
          onPress={() => toggleMessage(key)}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={`${expanded ? 'Collapse' : 'Expand'} message from ${sender}`}
        >
          <View style={[styles.avatar, { backgroundColor: avatarColor(address || sender) }]}>
            <Text style={styles.avatarText}>{initialsFor(sender)}</Text>
          </View>
          <View style={styles.identity}>
            <View style={styles.nameLine}>
              <Text style={styles.senderName} numberOfLines={1}>
                {sender}
              </Text>
              <Text style={styles.dateText}>{formatMailDate(date)}</Text>
            </View>
            {expanded ? (
              <Text style={styles.addressText} numberOfLines={1}>
                {address}
              </Text>
            ) : (
              <Text style={styles.previewText} numberOfLines={1}>
                {previewOf(message)}
              </Text>
            )}
          </View>
        </TouchableOpacity>
        {expanded ? (
          <View style={styles.messageActions}>
            <TouchableOpacity
              style={styles.messageAction}
              onPress={() => composeFromThread('reply', undefined, message)}
              accessibilityRole="button"
              accessibilityLabel={`Reply to ${sender}`}
            >
              <Reply size={18} color={colors.textSecondary} />
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.messageAction}
              onPress={() => openMessageMenu(message)}
              accessibilityRole="button"
              accessibilityLabel={`More actions for message from ${sender}`}
            >
              <EllipsisIcon size={18} color={colors.textSecondary} />
            </TouchableOpacity>
          </View>
        ) : null}
        </View>

        {expanded ? (
          <View style={styles.expandedBody}>
            <TouchableOpacity
              style={styles.recipientsToggle}
              onPress={() => toggleRecipients(key)}
              hitSlop={HIT_SLOP}
              accessibilityRole="button"
              accessibilityLabel={recipientsOpen ? 'Hide recipients' : 'Show recipients'}
              accessibilityHint={recipientSummary(to, cc, accounts.map((account) => account.email))}
              accessibilityState={{ expanded: recipientsOpen }}
            >
              <Text style={[styles.recipientsText, styles.recipientsSummary]} numberOfLines={1}>
                {recipientSummary(to, cc, accounts.map((account) => account.email))}
              </Text>
              <ChevronDown
                size={14}
                color={colors.muted}
                style={recipientsOpen ? { transform: [{ rotate: '180deg' }] } : undefined}
              />
            </TouchableOpacity>
            {recipientsOpen ? (
              <Text style={styles.recipientsText} selectable>
                {[`To: ${to.join(', ') || 'Undisclosed recipients'}`, cc.length > 0 ? `Cc: ${cc.join(', ')}` : null]
                  .filter(Boolean)
                  .join('\n')}
              </Text>
            ) : null}

            <View style={styles.metaRow}>
              <Text style={styles.fullDate}>{formatFullDate(date)}</Text>
              <View style={[styles.badge, { borderColor: badgeColor }]}>
                {badge.state === 'failed' ? (
                  <ShieldAlert size={11} color={badgeColor} />
                ) : (
                  <ShieldCheck size={11} color={badgeColor} />
                )}
                <Text style={[styles.badgeText, { color: badgeColor }]}>{badge.label}</Text>
              </View>
            </View>

            <HtmlMessageView
              html={hideSignatures && message.htmlBody ? stripHtmlSignature(message.htmlBody) : message.htmlBody}
              text={hideSignatures && message.body ? stripSignature(message.body) : message.body}
              allowRemoteImages={imagesAllowed}
              renderImageControls={(blockedImages) => (
                <View style={styles.imageRow}>
                  <Text style={styles.imageText}>
                    {imagesAllowed
                      ? 'Remote images allowed'
                      : `${blockedImages} remote ${blockedImages === 1 ? 'image' : 'images'} hidden`}
                  </Text>
                  <TouchableOpacity
                    style={styles.imageButton}
                    onPress={() => setImagesAllowedFor((current) => toggleImageConsent(current, message))}
                    hitSlop={HIT_SLOP}
                    accessibilityRole="button"
                    accessibilityLabel={imagesAllowed ? 'Hide remote images' : 'Load remote images'}
                  >
                    <Text style={styles.imageButtonText}>{imagesAllowed ? 'Hide' : 'Load images'}</Text>
                  </TouchableOpacity>
                </View>
              )}
            />

            {message.attachments && message.attachments.length > 0 ? (
              <View style={styles.attachmentList}>
                {message.attachments.map((attachment, attachmentIndex) => {
                  const busyKey = `${key}:${attachmentIndex}`;
                  const busy = openingAttachment === busyKey;
                  const sizeLabel = formatBytes(attachmentSizeOf(attachment));
                  const rowAction = rowActionFor(message.id, attachment, message.folder ?? thread.folder);
                  const verb = rowAction.label === 'OPEN' ? 'Open' : rowAction.label === 'DETAILS' ? 'Show details for' : 'Cannot open';
                  return (
                    <View key={`${attachment.filename}-${attachmentIndex}`} style={styles.attachmentPill}>
                      <View style={styles.attachmentInfo}>
                        <Text style={styles.attachmentName} numberOfLines={1}>
                          {attachment.filename}
                        </Text>
                        <Text style={styles.attachmentSize}>{sizeLabel}</Text>
                        {rowAction.hint ? <Text style={styles.attachmentHint}>{rowAction.hint}</Text> : null}
                      </View>
                      <TouchableOpacity
                        style={[
                          styles.attachmentAction,
                          rowAction.disabled && styles.attachmentActionIdle,
                          openingAttachment !== null && !busy && styles.attachmentActionIdle,
                        ]}
                        onPress={() => {
                          void openAttachment(message, attachment, busyKey);
                        }}
                        disabled={openingAttachment !== null || rowAction.disabled === true}
                        accessibilityRole="button"
                        accessibilityLabel={`${busy ? 'Opening' : verb} ${attachment.filename}, ${sizeLabel}`}
                        accessibilityHint={rowAction.hint}
                        accessibilityState={{ busy, disabled: openingAttachment !== null || rowAction.disabled === true }}
                      >
                        {busy ? (
                          <ActivityIndicator size="small" color={colors.accent} />
                        ) : (
                          <Text style={styles.attachmentActionText}>{rowAction.label}</Text>
                        )}
                      </TouchableOpacity>
                    </View>
                  );
                })}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <View style={styles.screen}>
      {topBar}

      {error ? (
        <TouchableOpacity
          onPress={refreshThread}
          accessibilityRole="button"
          accessibilityLabel={`${error}. Retry`}
          style={styles.errorBanner}
        >
          <Text style={styles.errorBannerText}>{error} · Retry</Text>
        </TouchableOpacity>
      ) : null}
      <ScrollView
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refreshThread} tintColor={colors.accent} />}
        contentContainerStyle={[
          styles.scroll,
          {
            paddingBottom: contentBottomPadding(dockHeight, insets.bottom, suggestions.length > 0),
            paddingLeft: spacing.base + insets.left,
            paddingRight: spacing.base + insets.right,
          },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.subjectRow}>
          <Text style={styles.subject} accessibilityRole="header">
            {thread.subject || '(no subject)'}
          </Text>
          <TouchableOpacity
            style={styles.starButton}
            onPress={() => void applyPatch({ flagged: !thread.flagged }, 'flag')}
            disabled={busyAction !== null}
            accessibilityRole="button"
            accessibilityLabel={starLabel}
            accessibilityState={{ selected: !!thread.flagged, disabled: busyAction !== null }}
          >
            <Star
              size={22}
              color={thread.flagged ? colors.warning : colors.muted}
              fill={thread.flagged ? colors.warning : 'transparent'}
            />
          </TouchableOpacity>
        </View>

        {messages.length > 1 ? (
          <TouchableOpacity
            style={styles.expandAll}
            onPress={() => setAllExpanded(!allExpanded)}
            accessibilityRole="button"
            accessibilityLabel={allExpanded ? 'Collapse all messages' : `Expand all ${messages.length} messages`}
          >
            <Text style={styles.expandAllText}>
              {allExpanded ? 'Collapse all' : `Expand all (${messages.length})`}
            </Text>
          </TouchableOpacity>
        ) : null}

        {labelChips.length > 0 || riskVisible ? (
          <View style={styles.chipRow}>
            {labelChips.map((chip) => (
              <View key={chip.key} style={[styles.chip, { borderColor: chip.color }]}>
                <Text style={[styles.chipText, { color: chip.color }]} numberOfLines={1}>
                  {chip.text}
                </Text>
              </View>
            ))}
            {appliedLabels.map((label) => (
              <TouchableOpacity
                key={`label-${label.id}`}
                style={[styles.chip, { borderColor: label.color || colors.accent }]}
                onPress={() => setLabelsOpen(true)}
                hitSlop={HIT_SLOP}
                accessibilityRole="button"
                accessibilityLabel={`Label ${label.name}`}
              >
                <Text style={[styles.chipText, { color: label.color || colors.accent }]} numberOfLines={1}>
                  {label.name}
                </Text>
              </TouchableOpacity>
            ))}
            {riskVisible ? (
              <View style={[styles.chip, { borderColor: riskColor }]}>
                <ShieldAlert size={11} color={riskColor} />
                <Text style={[styles.chipText, { color: riskColor }]}>{riskText}</Text>
              </View>
            ) : null}
          </View>
        ) : null}

        <View style={styles.quantyBar}>
          <TouchableOpacity
            style={[styles.quantyBtn, styles.quantyBtnPrimary]}
            onPress={() => void runQuantySummary()}
            disabled={summaryLoading}
            accessibilityRole="button"
            accessibilityLabel="Summarize with Quanty"
          >
            {summaryLoading ? (
              <ActivityIndicator size="small" color={colors.brand} />
            ) : (
              <Sparkles size={15} color={colors.brand} />
            )}
            <Text style={styles.quantyBtnPrimaryText}>Summarize with Quanty</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.quantyBtn}
            onPress={() => setQuantyOpen(true)}
            accessibilityRole="button"
            accessibilityLabel="Ask Quanty about this thread"
          >
            <Text style={styles.quantyBtnText}>Ask Quanty</Text>
          </TouchableOpacity>
        </View>

        {summaryOpen ? (
          <View style={styles.summaryCard}>
            <View style={styles.summaryHeader}>
              <Sparkles size={15} color={colors.brand} />
              <Text style={styles.summaryTitle}>Quanty summary</Text>
              <TouchableOpacity
                style={styles.summaryCollapse}
                onPress={() => setSummaryOpen(false)}
                accessibilityRole="button"
                accessibilityLabel="Collapse summary"
              >
                <ChevronDown size={18} color={colors.muted} />
              </TouchableOpacity>
            </View>
            {summaryLoading ? (
              <View style={styles.summaryLoadingRow}>
                <ActivityIndicator size="small" color={colors.brand} />
                <Text style={styles.summaryMuted}>Quanty is reading this thread...</Text>
              </View>
            ) : summaryError ? (
              <View style={styles.summaryErrorBox}>
                <Text style={styles.summaryErrorText}>{summaryError}</Text>
                <TouchableOpacity
                  style={styles.summaryRetryButton}
                  onPress={() => void runQuantySummary()}
                  accessibilityRole="button"
                  accessibilityLabel="Retry summary"
                >
                  <Text style={styles.summaryRetry}>Retry</Text>
                </TouchableOpacity>
              </View>
            ) : summary && summary.ok === false ? (
              <Text style={styles.summaryErrorText}>{summary.message}</Text>
            ) : summary && summary.ok ? (
              <View style={styles.summaryBody}>
                {summary.detectedOtp ? (
                  <TouchableOpacity
                    style={styles.otpPill}
                    onPress={() => void copyOtp(summary.detectedOtp as string)}
                    accessibilityRole="button"
                    accessibilityLabel={`Copy OTP ${summary.detectedOtp}`}
                  >
                    <Text style={styles.otpLabel}>OTP</Text>
                    <Text style={styles.otpCode}>{summary.detectedOtp}</Text>
                    {copiedOtp === summary.detectedOtp ? (
                      <View style={styles.otpCopyRow}>
                        <Check size={13} color={colors.success} />
                        <Text style={styles.otpCopyText}>Copied</Text>
                      </View>
                    ) : (
                      <View style={styles.otpCopyRow}>
                        <Copy size={13} color={colors.success} />
                        <Text style={styles.otpCopyText}>Copy</Text>
                      </View>
                    )}
                  </TouchableOpacity>
                ) : null}
                {summary.summaryBullets.map((bullet, idx) => (
                  <View key={`sb-${idx}`} style={styles.bulletRow}>
                    <Text style={styles.bulletDot}>•</Text>
                    <Text style={styles.bulletText}>{bullet}</Text>
                  </View>
                ))}
                {summary.actionItems.length > 0 ? (
                  <View style={styles.actionItemsBlock}>
                    <Text style={styles.summarySectionLabel}>ACTION ITEMS</Text>
                    {summary.actionItems.map((item, idx) => (
                      <View key={`ai-${idx}`} style={styles.bulletRow}>
                        <Check size={13} color={colors.accent} />
                        <Text style={styles.bulletText}>{item}</Text>
                      </View>
                    ))}
                  </View>
                ) : null}
                {summary.detectedEvents.length > 0 ? (
                  <View style={styles.actionItemsBlock}>
                    <Text style={styles.summarySectionLabel}>DETECTED EVENTS</Text>
                    {summary.detectedEvents.map((ev, idx) => {
                      const eventKey = detectedEventKey(ev, idx);
                      const state = eventStates[eventKey];
                      const saving = state?.status === 'saving';
                      const added = state?.status === 'added';
                      return (
                        <View key={`ev-${idx}`} style={styles.eventBlock}>
                          <View style={styles.eventRow}>
                            <Calendar size={13} color={colors.accent} />
                            <View style={styles.eventText}>
                              <Text style={styles.eventTitle} numberOfLines={2}>
                                {ev.title}
                              </Text>
                              {ev.dateHint ? (
                                <Text style={styles.eventDate} numberOfLines={2}>
                                  {ev.dateHint}
                                </Text>
                              ) : null}
                            </View>
                            <TouchableOpacity
                              style={[styles.eventAction, added && styles.eventActionDone]}
                              onPress={() => onDetectedEventPress(eventKey, ev)}
                              disabled={saving}
                              accessibilityRole="button"
                              accessibilityLabel={
                                added
                                  ? `Open ${ev.title} in calendar`
                                  : saving
                                    ? `Adding ${ev.title} to calendar`
                                    : `Add ${ev.title} to calendar`
                              }
                              accessibilityState={{ busy: saving, disabled: saving }}
                            >
                              {saving ? (
                                <ActivityIndicator size="small" color={colors.accent} />
                              ) : added ? (
                                <>
                                  <Check size={14} color={colors.success} />
                                  <Text style={[styles.eventActionText, { color: colors.success }]}>Open</Text>
                                </>
                              ) : (
                                <>
                                  <Plus size={14} color={colors.accent} />
                                  <Text style={styles.eventActionText}>Add</Text>
                                </>
                              )}
                            </TouchableOpacity>
                          </View>
                          {state?.status === 'error' ? (
                            <Text style={styles.eventError} accessibilityLiveRegion="polite">
                              Could not add: {state.message}. Tap Add to try again.
                            </Text>
                          ) : null}
                        </View>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null}

        {messages.length === 0 ? (
          <Text style={styles.noMessages}>This thread has no message bodies.</Text>
        ) : (
          messages.map((message, index) => renderMessage(message, index))
        )}
      </ScrollView>

      <View
        style={[
          styles.actionDock,
          {
            paddingBottom: insets.bottom + spacing.sm,
            paddingLeft: spacing.base + insets.left,
            paddingRight: spacing.base + insets.right,
          },
        ]}
        pointerEvents="box-none"
        onLayout={(event: { nativeEvent: { layout: { height: number } } }) => {
          const height = Math.ceil(event.nativeEvent.layout.height);
          setDockHeight((current) => (Math.abs(current - height) > 1 ? height : current));
        }}
      >
        {toast ? (
          <View style={styles.toast} accessibilityLiveRegion="polite" accessibilityRole="alert">
            <Check size={16} color={colors.text} />
            <Text style={styles.toastText} numberOfLines={2}>
              {toast}
            </Text>
          </View>
        ) : null}
        {suggestions.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.suggestionRow}
            keyboardShouldPersistTaps="handled"
          >
            {suggestions.map((text) => (
              <TouchableOpacity
                key={text}
                style={styles.suggestionPill}
                onPress={() => composeFromThread('reply', text)}
                accessibilityRole="button"
                accessibilityLabel={`Reply with: ${text}`}
              >
                <Text style={styles.suggestionText} numberOfLines={1}>
                  {text}
                </Text>
              </TouchableOpacity>
            ))}
          </ScrollView>
        ) : null}
        <View style={styles.actionBar}>
          <TouchableOpacity
            style={styles.actionButton}
            onPress={() => composeFromThread('reply')}
            accessibilityRole="button"
            accessibilityLabel="Reply"
          >
            <Reply size={20} color={colors.brand} />
            <Text style={styles.actionLabel}>Reply</Text>
          </TouchableOpacity>
          {canReplyAll ? (
            <TouchableOpacity
              style={styles.actionButton}
              onPress={() => composeFromThread('replyAll')}
              accessibilityRole="button"
              accessibilityLabel="Reply all"
            >
              <ReplyAll size={20} color={colors.brand} />
              <Text style={styles.actionLabel}>Reply all</Text>
            </TouchableOpacity>
          ) : null}
          <TouchableOpacity
            style={styles.actionButton}
            onPress={() => composeFromThread('forward')}
            accessibilityRole="button"
            accessibilityLabel="Forward"
          >
            <Forward size={20} color={colors.brand} />
            <Text style={styles.actionLabel}>Forward</Text>
          </TouchableOpacity>
        </View>
      </View>

      <Modal visible={menuOpen} transparent animationType="slide" onRequestClose={() => setMenuOpen(false)}>
        <View style={styles.sheetOverlay}>
          <TouchableOpacity
            style={styles.sheetBackdrop}
            activeOpacity={1}
            onPress={() => setMenuOpen(false)}
            accessibilityLabel="Dismiss actions"
          />
          <View style={[styles.sheet, { paddingBottom: insets.bottom + spacing.base }]}>
            <View style={styles.sheetHandle} />
            {menuEntries.map((entry) => (
              <TouchableOpacity
                key={entry.id}
                style={styles.sheetRow}
                onPress={() => {
                  setMenuOpen(false);
                  entry.onPress();
                }}
                accessibilityRole="button"
                accessibilityLabel={entry.label}
              >
                <Text style={[styles.sheetRowText, entry.destructive && styles.sheetRowDanger]}>
                  {entry.label}
                </Text>
              </TouchableOpacity>
            ))}
            <TouchableOpacity
              style={styles.sheetRow}
              onPress={() => setMenuOpen(false)}
              accessibilityRole="button"
              accessibilityLabel="Cancel"
            >
              <Text style={styles.sheetCancelText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal visible={snoozeOpen} transparent animationType="slide" onRequestClose={() => setSnoozeOpen(false)}>
        <View style={styles.sheetOverlay}>
          <TouchableOpacity
            style={styles.sheetBackdrop}
            activeOpacity={1}
            onPress={() => setSnoozeOpen(false)}
            accessibilityLabel="Dismiss snooze options"
          />
          <View style={[styles.sheet, { paddingBottom: insets.bottom + spacing.base }]}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHeader}>
              <Clock size={18} color={colors.warning} />
              <Text style={styles.sheetTitle}>Snooze thread</Text>
            </View>
            {presets.map((preset) => (
              <TouchableOpacity
                key={preset.id}
                style={styles.presetRow}
                onPress={() => {
                  void confirmSnooze(preset);
                }}
                disabled={busyAction === 'snooze'}
                accessibilityRole="button"
                accessibilityLabel={`Snooze until ${preset.label}`}
              >
                <Text style={styles.presetLabel}>{preset.label}</Text>
                <Text style={styles.presetTime}>{formatScheduledAt(preset.iso)}</Text>
              </TouchableOpacity>
            ))}
            {busyAction === 'snooze' ? (
              <ActivityIndicator color={colors.accent} style={{ marginTop: spacing.sm }} />
            ) : null}
          </View>
        </View>
      </Modal>

      <Modal visible={moveOpen} transparent animationType="slide" onRequestClose={() => setMoveOpen(false)}>
        <View style={styles.sheetOverlay}>
          <TouchableOpacity
            style={styles.sheetBackdrop}
            activeOpacity={1}
            onPress={() => setMoveOpen(false)}
            accessibilityLabel="Dismiss move options"
          />
          <View style={[styles.sheet, { paddingBottom: insets.bottom + spacing.base }]}>
            <View style={styles.sheetHandle} />
            <Text style={styles.sheetTitle}>Move to</Text>
            {MOVE_TARGETS.filter((target) => target.folder !== thread.folder).map((target) => (
              <TouchableOpacity
                key={target.folder}
                style={styles.sheetRow}
                disabled={busyAction !== null}
                onPress={() => {
                  setMoveOpen(false);
                  void applyMove(target.folder, `move-${target.folder}`, `Moved to ${target.label}`);
                }}
                accessibilityRole="button"
                accessibilityLabel={`Move to ${target.label}`}
              >
                <Text style={styles.sheetRowText}>{target.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>
      </Modal>

      <Modal visible={labelsOpen} transparent animationType="slide" onRequestClose={() => setLabelsOpen(false)}>
        <View style={styles.sheetOverlay}>
          <TouchableOpacity
            style={styles.sheetBackdrop}
            activeOpacity={1}
            onPress={() => setLabelsOpen(false)}
            accessibilityLabel="Dismiss labels"
          />
          <View style={[styles.sheet, { paddingBottom: insets.bottom + spacing.base }]}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHeader}>
              <Tag size={18} color={colors.accent} />
              <Text style={styles.sheetTitle}>Labels</Text>
            </View>
            <View style={styles.labelSearch}>
              <SearchIcon size={16} color={colors.muted} />
              <TextInput
                style={styles.labelInput}
                value={labelQuery}
                onChangeText={setLabelQuery}
                placeholder="Search or create a label"
                placeholderTextColor={colors.muted}
                autoCapitalize="none"
                accessibilityLabel="Search labels"
              />
            </View>
            {labelsLoading ? (
              <ActivityIndicator color={colors.accent} style={{ marginVertical: spacing.md }} />
            ) : labelsError ? (
              <View>
                <Text style={styles.sheetError}>Labels unavailable: {labelsError}</Text>
                <TouchableOpacity
                  style={styles.sheetRow}
                  onPress={() => void loadLabels()}
                  accessibilityRole="button"
                  accessibilityLabel="Retry loading labels"
                >
                  <Text style={styles.sheetRowText}>Retry</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <ScrollView style={styles.labelList} keyboardShouldPersistTaps="handled">
                {filteredLabels.length === 0 && !labelQuery.trim() ? (
                  <Text style={styles.sheetMessage}>No labels yet. Type a name to create one.</Text>
                ) : null}
                {filteredLabels.map((label) => {
                  const applied = appliedLabelIds.includes(label.id) || appliedLabelIds.includes(label.name);
                  return (
                    <TouchableOpacity
                      key={label.id}
                      style={styles.labelRow}
                      disabled={labelBusy !== null}
                      onPress={() => void toggleLabel(label)}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: applied }}
                      accessibilityLabel={label.name}
                    >
                      <View style={[styles.labelDot, { backgroundColor: label.color || colors.accent }]} />
                      <Text style={styles.labelName} numberOfLines={1}>
                        {label.name}
                      </Text>
                      {labelBusy === label.id ? (
                        <ActivityIndicator size="small" color={colors.accent} />
                      ) : applied ? (
                        <Check size={16} color={colors.accent} />
                      ) : null}
                    </TouchableOpacity>
                  );
                })}
                {labelQuery.trim() && !exactLabelMatch ? (
                  <TouchableOpacity
                    style={styles.labelRow}
                    disabled={labelBusy !== null}
                    onPress={() => void createAndApplyLabel()}
                    accessibilityRole="button"
                    accessibilityLabel={`Create label ${labelQuery.trim()}`}
                  >
                    <Plus size={16} color={colors.accent} />
                    <Text style={styles.labelName} numberOfLines={1}>
                      Create "{labelQuery.trim()}"
                    </Text>
                    {labelBusy === 'new' ? <ActivityIndicator size="small" color={colors.accent} /> : null}
                  </TouchableOpacity>
                ) : null}
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>

      <Modal visible={reportOpen} transparent animationType="slide" onRequestClose={() => setReportOpen(false)}>
        <View style={styles.sheetOverlay}>
          <TouchableOpacity
            style={styles.sheetBackdrop}
            activeOpacity={1}
            onPress={() => setReportOpen(false)}
            accessibilityLabel="Dismiss report options"
          />
          <View style={[styles.sheet, { paddingBottom: insets.bottom + spacing.base }]}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHeader}>
              <ShieldAlert size={18} color={colors.danger} />
              <Text style={styles.sheetTitle}>Report thread</Text>
            </View>
            <TextInput
              style={styles.reportNote}
              value={reportNote}
              onChangeText={setReportNote}
              placeholder="Optional note"
              placeholderTextColor={colors.muted}
              multiline
              accessibilityLabel="Report note"
            />
            {REPORT_REASONS.map((entry) => (
              <TouchableOpacity
                key={entry.reason}
                style={styles.sheetRow}
                disabled={busyAction !== null}
                onPress={() => void submitReport(entry.reason)}
                accessibilityRole="button"
                accessibilityLabel={entry.label}
              >
                <Text style={[styles.sheetRowText, entry.reason === 'phishing' && styles.sheetRowDanger]}>
                  {entry.label}
                </Text>
              </TouchableOpacity>
            ))}
            {busyAction === 'report' ? (
              <ActivityIndicator color={colors.accent} style={{ marginTop: spacing.sm }} />
            ) : null}
          </View>
        </View>
      </Modal>

      <QuantyChatModal
        visible={quantyOpen}
        activeThread={{
          threadId,
          subject: thread?.subject ?? route.params.subject ?? '',
          sender: thread?.primarySender,
        }}
        {...quantyNavigation({
          screen: 'ThreadDetail', navigate: navigation.navigate, threadId,
        }, () => setQuantyOpen(false), selectedAccountId ?? thread.accountIds?.[0])}
      />
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    padding: spacing.xl,
  },
  centeredTitle: {
    color: colors.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.semibold,
  },
  centeredText: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    textAlign: 'center',
  },
  retryButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginTop: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderRadius: radii.full,
    backgroundColor: colors.brand,
  },
  retryText: {
    color: colors.onBrand,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.xs,
    paddingBottom: spacing.xs,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  topIcon: {
    width: MIN_TOUCH,
    height: MIN_TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
  },
  topSpacer: {
    flex: 1,
  },
  scroll: {
    paddingHorizontal: spacing.base,
    paddingTop: spacing.base,
    paddingBottom: spacing.huge,
    gap: spacing.md,
  },
  subjectRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.xs,
  },
  subject: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.xl,
    fontWeight: typography.fontWeights.bold,
    letterSpacing: typography.letterSpacing.tight,
    lineHeight: typography.lineHeights.xl,
  },
  starButton: {
    width: MIN_TOUCH,
    height: MIN_TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xxs + 2,
    maxWidth: 240,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xxs,
    borderRadius: radii.full,
    borderWidth: 1,
  },
  chipText: {
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.semibold,
    letterSpacing: typography.letterSpacing.wide,
  },
  imageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing.xs,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.borderSubtle,
  },
  imageText: {
    flex: 1,
    color: colors.textSecondary,
    fontSize: typography.fontSizes.sm,
  },
  imageButton: {
    minHeight: MIN_TOUCH,
    minWidth: MIN_TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.sm,
  },
  errorBanner: {
    minHeight: MIN_TOUCH,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  errorBannerText: {
    color: colors.warning,
    fontSize: typography.fontSizes.sm,
  },
  imageButtonText: {
    color: colors.accent,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  noMessages: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    textAlign: 'center',
    paddingVertical: spacing.xl,
  },
  messageItem: {
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
    paddingVertical: spacing.sm,
  },
  messageCard: {
    borderWidth: 1,
    borderColor: colors.border,
    borderBottomColor: colors.border,
    borderRadius: radii.lg,
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  messageHeader: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  messageActions: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  messageAction: {
    width: MIN_TOUCH,
    height: MIN_TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
  },
  expandAll: {
    minHeight: MIN_TOUCH,
    alignSelf: 'flex-start',
    justifyContent: 'center',
  },
  expandAllText: {
    color: colors.accent,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  messageRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: MIN_TOUCH,
  },
  avatar: {
    width: 36,
    height: 36,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    color: colors.textInverse,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.heavy,
  },
  identity: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  nameLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  senderName: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  dateText: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  addressText: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  previewText: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  expandedBody: {
    marginTop: spacing.sm,
    marginLeft: 44,
    gap: spacing.sm,
  },
  recipientsToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    maxWidth: '100%',
    gap: spacing.xxs + 2,
  },
  recipientsSummary: {
    flexShrink: 1,
  },
  recipientsText: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
    lineHeight: typography.lineHeights.xs,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  fullDate: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: spacing.sm,
    paddingVertical: 1,
    borderRadius: radii.full,
    borderWidth: 1,
  },
  badgeText: {
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.bold,
    letterSpacing: typography.letterSpacing.wide,
  },
  attachmentList: {
    gap: spacing.xs,
    paddingTop: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
  },
  attachmentPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  attachmentInfo: {
    flex: 1,
    minWidth: 0,
  },
  attachmentName: {
    color: colors.text,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.medium,
  },
  attachmentSize: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
  },
  attachmentHint: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
    marginTop: spacing.xxs,
  },
  attachmentActionIdle: {
    opacity: 0.5,
  },
  attachmentAction: {
    minHeight: MIN_TOUCH,
    minWidth: 72,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    borderRadius: radii.full,
    backgroundColor: colors.accentSubtle,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  attachmentActionText: {
    color: colors.accent,
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.heavy,
    letterSpacing: typography.letterSpacing.wide,
  },
  actionDock: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: spacing.base,
    gap: spacing.sm,
  },
  toast: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
    gap: spacing.sm,
    maxWidth: '100%',
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.sm,
    borderRadius: radii.xl,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
  },
  toastText: {
    flexShrink: 1,
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  suggestionRow: {
    gap: spacing.sm,
  },
  suggestionPill: {
    minHeight: MIN_TOUCH,
    justifyContent: 'center',
    maxWidth: 240,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.brand,
    backgroundColor: colors.surfaceElevated,
  },
  suggestionText: {
    color: colors.brand,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  actionBar: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  actionButton: {
    flex: 1,
    minHeight: MIN_TOUCH + 4,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.sm,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 4,
  },
  actionLabel: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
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
    backgroundColor: colors.modalBackground,
    borderTopLeftRadius: radii.xl,
    borderTopRightRadius: radii.xl,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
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
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.bold,
  },
  sheetRow: {
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  sheetRowText: {
    color: colors.text,
    fontSize: typography.fontSizes.base,
  },
  sheetRowDanger: {
    color: colors.danger,
  },
  sheetCancelText: {
    color: colors.muted,
    fontSize: typography.fontSizes.base,
    textAlign: 'center',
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
  labelSearch: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    marginBottom: spacing.sm,
  },
  labelInput: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.base,
    paddingVertical: spacing.sm,
  },
  labelList: {
    maxHeight: 320,
  },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  labelDot: {
    width: 10,
    height: 10,
    borderRadius: radii.full,
  },
  labelName: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.base,
  },
  sheetMessage: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    paddingVertical: spacing.md,
  },
  sheetError: {
    color: colors.danger,
    fontSize: typography.fontSizes.sm,
    paddingVertical: spacing.md,
  },
  reportNote: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    color: colors.text,
    fontSize: typography.fontSizes.base,
    padding: spacing.md,
    minHeight: 64,
    marginTop: spacing.sm,
    textAlignVertical: 'top',
  },
  quantyBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  quantyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    minHeight: MIN_TOUCH,
    paddingHorizontal: spacing.md,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  quantyBtnPrimary: {
    flex: 1,
    borderColor: colors.brand,
    backgroundColor: colors.brandSubtle,
  },
  quantyBtnText: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  quantyBtnPrimaryText: {
    color: colors.brand,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  summaryCard: {
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
    padding: spacing.md,
    gap: spacing.sm,
  },
  summaryHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  summaryTitle: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.bold,
  },
  summaryCollapse: {
    width: MIN_TOUCH,
    height: MIN_TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
  },
  summaryLoadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.xs,
  },
  summaryMuted: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  summaryErrorBox: {
    gap: spacing.xs,
  },
  summaryErrorText: {
    color: colors.danger,
    fontSize: typography.fontSizes.xs,
  },
  summaryRetryButton: {
    minHeight: MIN_TOUCH,
    alignSelf: 'flex-start',
    justifyContent: 'center',
    paddingRight: spacing.md,
  },
  summaryRetry: {
    color: colors.accent,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.bold,
  },
  summaryBody: {
    gap: spacing.xs,
  },
  bulletRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.xs,
  },
  bulletDot: {
    color: colors.accent,
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.sm,
  },
  bulletText: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.sm,
  },
  actionItemsBlock: {
    marginTop: spacing.xs,
    gap: spacing.xs,
  },
  summarySectionLabel: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.bold,
    letterSpacing: typography.letterSpacing.wide,
  },
  otpPill: {
    minHeight: MIN_TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.full,
    backgroundColor: colors.successSubtle,
    borderWidth: 1,
    borderColor: colors.success,
  },
  otpLabel: {
    color: colors.success,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.medium,
  },
  otpCode: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.heavy,
    letterSpacing: typography.letterSpacing.wider,
  },
  otpCopyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xxs,
  },
  otpCopyText: {
    color: colors.success,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.semibold,
  },
  eventBlock: {
    gap: spacing.xxs,
  },
  eventRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  eventAction: {
    minHeight: MIN_TOUCH,
    minWidth: 72,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.accent,
    backgroundColor: colors.accentSubtle,
  },
  eventActionDone: {
    borderColor: colors.success,
    backgroundColor: colors.successSubtle,
  },
  eventActionText: {
    color: colors.accent,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.bold,
  },
  eventError: {
    color: colors.danger,
    fontSize: typography.fontSizes.xs,
    paddingLeft: spacing.base + spacing.xs,
  },
  eventText: {
    flex: 1,
  },
  eventTitle: {
    color: colors.text,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.semibold,
  },
  eventDate: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
  },
}));
