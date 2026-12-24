import React, { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Platform,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import {
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  RefreshCw,
  Search,
  Send,
  Settings,
  Sparkles,
  SquarePen,
  X,
} from 'lucide-react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { rn } from '../lib/mail-utils';
import { apiClient, isApiError } from '../lib/api-client';
import { replyHeaders, type ReplyHeaders } from '../lib/quanty-actions';
import { draftToAddresses } from '../lib/quanty-chat';
import { CleanupReview, FileReplyReview, MeetingReview } from './compose/QuantyReview';
import {
  chatWithQuanty,
  type QuantyChatSuccess,
  type QuantyIntent,
  type QuantyChatMessage,
  type QuantyChatSource,
} from '../lib/api-ai';
import { QuantyMarkdown } from './QuantyMarkdown';
import { QuantySheet } from './QuantySheet';
import {
  MCP_CHECKING,
  MCP_IDLE,
  mcpAccessibilityLabel,
  mcpChipAction,
  shouldCheckMcp,
  statusFromError,
  statusFromManifest,
  type McpStatus,
} from '../lib/quanty-mcp-status';
import {
  canRetryQuantyChat,
  isSourcesExpanded,
  prepareQuantySend,
  quantyChatReducer,
  quantySheetPadding,
  turnCopyKey,
  createQuantyChatState,
  type QuantyChatAction,
  type QuantyChatState,
} from '../lib/quanty-chat-state';
import { quantyMarkdownToPlainText } from '../lib/quanty-markdown';
import type { ComposeParams } from '../screens/ComposeScreen';

export interface QuantyChatModalProps {
  visible: boolean;
  onClose: () => void;
  activeThread?: { threadId: string; subject: string; sender?: string };
  onOpenThread?: (threadId: string) => void;
  onOpenCompose?: (params?: ComposeParams) => void;
  onApplySearch?: (query: string) => void;
  accountId?: string;
  onOpenEvent?: (eventId: string, occurrenceStart?: string) => void;
  onOpenFile?: (fileId: string) => void;
  onOpenPerson?: (contactId: string) => void;
  onOpenSettings?: () => void;
  onOpenSearch?: (query: string) => void;
}

interface ChatTurn extends QuantyChatMessage, Partial<Omit<QuantyChatSuccess, 'ok' | 'reply'>> {
  id: string;
  headers?: ReplyHeaders | null;
  intent?: QuantyIntent;
  failed?: boolean;
}

const SHORTCUTS: { intent: QuantyIntent; label: string }[] = [
  { intent: 'today', label: 'Today' },
  { intent: 'cleanup', label: 'Clean up inbox' },
  { intent: 'meeting', label: 'Meeting' },
  { intent: 'reply-file', label: 'Reply with file' },
];

async function loadReplyHeaders(target: { threadId: string; accountId?: string }): Promise<ReplyHeaders | null> {
  try {
    const [result, accounts] = await Promise.all([apiClient.getThread(target.threadId), apiClient.getAccounts()]);
    return replyHeaders(target, result, accounts);
  } catch {
    return null;
  }
}

const STARTER_PROMPTS = [
  'Summarize my inbox',
  'What needs a reply?',
  'Draft a concise follow-up',
  'Upcoming meetings',
];

const THREAD_PROMPTS = [
  'Summarize this thread',
  'What action is needed?',
  'Draft a reply',
  'Any OTP or deadline?',
];

// The default half sheet leaves roughly 200dp for the body on a phone. Below this measured height
// the welcome drops its decorative badge and uses a 2x2 prompt grid so intro and starters fit.
const COMPACT_WELCOME_HEIGHT = 440;

export function QuantyChatModal(props: QuantyChatModalProps): React.ReactNode {
  // Never reuse chat, approvals or pickers across opens, accounts or threads: a new key remounts the
  // session. The sheet itself unmounts when `visible` turns false, so it animates in on every open.
  // Closing runs the sheet's close animation first, then calls onClose (props.onClose).
  const key = JSON.stringify([props.accountId, props.activeThread?.threadId]);
  if (!props.visible) return null;
  return (
    <QuantySheetHost key={key} {...props} />
  );
}

function QuantySheetHost(props: QuantyChatModalProps): React.ReactNode {
  const [growSignal, setGrowSignal] = useState(0);
  return (
    <QuantySheet onRequestClose={props.onClose} growSignal={growSignal}>
      {(requestClose) => (
        <QuantySession {...props} onClose={requestClose} onFirstAnswer={() => setGrowSignal((value) => value + 1)} />
      )}
    </QuantySheet>
  );
}

function QuantySession({
  onClose, activeThread, accountId, onOpenThread, onOpenCompose, onApplySearch,
  onOpenEvent, onOpenPerson, onOpenFile, onOpenSettings, onOpenSearch, onFirstAnswer,
}: QuantyChatModalProps & { onFirstAnswer?: () => void }): React.ReactNode {
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const styles = useStyles();

  // shims.d.ts types React without useReducer; a functional useState update is equivalent.
  const [state, setState] = useState<QuantyChatState<ChatTurn>>(() => createQuantyChatState<ChatTurn>());
  const dispatch = (action: QuantyChatAction<ChatTurn>) => setState((prev) => quantyChatReducer(prev, action));
  const { turns, input, sending, error, stopped, copiedKey, expandedSources, lastPrompt } = state;
  // The sheet (QuantySheet) owns keyboard avoidance; the bottom inset is applied unless it is open.
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  // Measured body viewport height; the sheet's half snap can leave too little room for the full welcome.
  const [bodyHeight, setBodyHeight] = useState(0);
  const [mcp, setMcp] = useState<McpStatus>(MCP_IDLE);
  const mcpChecked = useRef(false);
  const mcpInFlight = useRef(false);
  const mcpAbort = useRef<AbortController | null>(null);
  const scrollRef = useRef<any>(null);
  const counterRef = useRef(0);

  const active = useRef(true);
  const requesting = useRef(false);
  const requestId = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const scrollTarget = useRef('');
  const copyTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const threadSubject = activeThread?.subject ?? '';
  const search = onOpenSearch ?? onApplySearch;
  const retryAvailable = canRetryQuantyChat(state);
  const pad = quantySheetPadding(insets, Platform.OS, keyboardVisible, { sm: spacing.sm, base: spacing.base });

  // One real GET /mcp per sheet open. The manifest is public, so a good answer only says the MCP
  // server is reachable and lists tools; it does not claim this session is connected. No key is read.
  const checkMcp = (force = false) => {
    if (force) mcpChecked.current = false;
    if (!shouldCheckMcp({ open: true, checkedThisOpen: mcpChecked.current, inFlight: mcpInFlight.current })) return;
    mcpChecked.current = true;
    mcpInFlight.current = true;
    const controller = new AbortController();
    mcpAbort.current = controller;
    setMcp(MCP_CHECKING);
    apiClient.call<unknown>('/mcp', { signal: controller.signal })
      .then((body) => { if (active.current && mcpAbort.current === controller) setMcp(statusFromManifest(body)); })
      .catch((cause: unknown) => { if (active.current && mcpAbort.current === controller) setMcp(statusFromError(cause)); })
      .finally(() => { if (mcpAbort.current === controller) { mcpInFlight.current = false; mcpAbort.current = null; } });
  };

  useEffect(() => {
    checkMcp();
    return () => { mcpAbort.current?.abort(); mcpAbort.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    active.current = true;
    const show = rn.Keyboard.addListener('keyboardDidShow', () => setKeyboardVisible(true));
    const hide = rn.Keyboard.addListener('keyboardDidHide', () => setKeyboardVisible(false));
    return () => {
      active.current = false;
      requestId.current += 1;
      abortRef.current?.abort();
      show.remove();
      hide.remove();
      Object.values(copyTimers.current).forEach(clearTimeout);
    };
  }, []);

  const nextId = (prefix: string): string => {
    counterRef.current += 1;
    return `${prefix}-${counterRef.current}`;
  };

  const cancelRequest = () => {
    // Abort the HTTP call and invalidate the request id so a late answer is dropped either way.
    abortRef.current?.abort();
    abortRef.current = null;
    requestId.current += 1;
    requesting.current = false;
    dispatch({ type: 'request-settled' });
  };

  // accessibilityLiveRegion is an Android-only React Native prop. VoiceOver needs an explicit
  // announcement, so iOS gets one here; Android keeps the live regions and is not announced twice.
  const announce = (message: string) => {
    if (Platform.OS !== 'ios') return;
    const info = AccessibilityInfo as { announceForAccessibility?: (text: string) => void };
    info.announceForAccessibility?.(message);
  };

  // Stop aborts the HTTP call. Chat is read-only on the server, so nothing is left half-done, and a
  // response that still arrives is dropped by the request id. The prompt stays retryable.
  const stopRequest = () => {
    if (!requesting.current) return;
    cancelRequest();
    dispatch({ type: 'request-stopped' });
    announce('Stopped.');
  };

  const newChat = () => {
    cancelRequest();
    Object.values(copyTimers.current).forEach(clearTimeout);
    copyTimers.current = {};
    scrollTarget.current = '';
    dispatch({ type: 'new-chat' });
  };

  const sendPrompt = async (rawText: string, intent?: QuantyIntent, retry = false) => {
    if (requesting.current || !active.current) return;
    const prepared = prepareQuantySend(turns, rawText, {
      intent: retry ? lastPrompt?.intent ?? intent : intent,
      retry,
      id: nextId('u'),
      previousPrompt: lastPrompt,
    });
    if (!prepared) return;
    const prompt = prepared.prompt;
    const target = activeThread?.threadId ? { threadId: activeThread.threadId, accountId } : undefined;
    // Capture the reply context before waiting for Quanty, never from a selected file or a citation.
    const snapshot = target && (prompt.intent === 'reply-file' || (!prompt.intent && /\b(reply|respond|attach\w*|jawab|javaab)\b/i.test(prompt.text)))
      ? loadReplyHeaders(target) : undefined;
    const sentAsTyped = !retry && input.trim() === prompt.text;

    const id = ++requestId.current;
    const controller = new AbortController();
    abortRef.current = controller;
    requesting.current = true;
    scrollTarget.current = prepared.userTurn?.id ?? turns[turns.length - 1]?.id ?? '';
    dispatch({ type: 'request-start', retry, userTurn: prepared.userTurn, prompt });
    const isCurrent = () => active.current && requestId.current === id;
    try {
      const res = await chatWithQuanty({
        messages: prepared.history.slice(-20),
        activeThreadId: target?.threadId,
        accountId,
        intent: prompt.intent,
        module: 'mail',
      }, { signal: controller.signal });
      if (!isCurrent()) return;
      if (!res.ok) {
        dispatch({ type: 'request-failure', message: res.message });
        announce(res.message);
        return;
      }
      const headers = target && (res.intent === 'reply-file' || (!res.intent && res.draft))
        ? await (snapshot ?? loadReplyHeaders(target)) : undefined;
      if (!isCurrent()) return;
      const assistantTurn: ChatTurn = {
        id: nextId('a'), role: 'assistant', content: res.reply, headers,
        intent: res.intent, brief: res.brief, candidates: res.candidates, approvalId: res.approvalId,
        sources: res.sources, draft: res.draft, detectedEvents: res.detectedEvents,
        detectedOtp: res.detectedOtp, searchQuery: res.searchQuery, followUps: res.followUps,
      };
      scrollTarget.current = assistantTurn.id;
      dispatch({ type: 'request-success', assistantTurn });
      onFirstAnswer?.();
      announce(`Quanty replied. ${quantyMarkdownToPlainText(res.reply).slice(0, 240)}`);
    } catch (cause) {
      if (!isCurrent()) return;
      dispatch({
        type: 'request-failure',
        message: isApiError(cause) && cause.status === 429
          ? 'Quanty limit reached. Try again later.' : 'Could not reach Quanty. Check your connection and try again.',
      });
    } finally {
      if (requestId.current === id) {
        abortRef.current = null;
        requesting.current = false;
        if (isCurrent()) dispatch({ type: 'request-settled' });
      }
    }
  };

  const copyText = async (key: string, value: string, failureMessage: string) => {
    try {
      await Clipboard.setStringAsync(value);
      if (!active.current) return;
      dispatch({ type: 'copied', key });
      const previous = copyTimers.current[key];
      if (previous) clearTimeout(previous);
      copyTimers.current[key] = setTimeout(() => {
        delete copyTimers.current[key];
        if (active.current) dispatch({ type: 'copied', key: null });
      }, 2200);
    } catch {
      if (active.current) dispatch({ type: 'local-error', message: failureMessage });
    }
  };

  const compose = onOpenCompose ? (params: ComposeParams) => {
    onClose();
    onOpenCompose(params);
  } : undefined;

  const openDraft = (turn: ChatTurn) => {
    if (!turn.draft || (activeThread && !turn.headers)) return;
    const { subject, body } = turn.draft;
    compose?.(turn.headers ? { ...turn.headers, body } : { accountId, subject, body, to: draftToAddresses(turn.draft) });
  };

  const sourceAction = (source: QuantyChatSource) => {
    switch (source.kind) {
      case 'thread': return onOpenThread && (() => onOpenThread(source.id));
      case 'event': return onOpenEvent && (() => onOpenEvent(source.id, source.start));
      case 'file': return onOpenFile && (() => onOpenFile(source.id));
      case 'person': return onOpenPerson && (() => onOpenPerson(source.id));
    }
  };

  const hasTurns = turns.length > 0;
  const mcpAction = mcpChipAction(mcp);
  const mcpDotStyle = mcp.state === 'reachable' ? styles.dotOk : mcp.state === 'checking' || mcp.state === 'idle' ? styles.dotWait : styles.dotWarn;
  const prompts = activeThread ? THREAD_PROMPTS : STARTER_PROMPTS;
  const compactWelcome = !hasTurns && bodyHeight > 0 && bodyHeight < COMPACT_WELCOME_HEIGHT;

  const shortcuts = (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
      style={styles.shortcuts} contentContainerStyle={styles.shortcutRow}>
      {SHORTCUTS.map(({ intent, label }) => (
        <TouchableOpacity
          key={intent}
          style={styles.shortcut}
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityState={{ disabled: sending }}
          disabled={sending}
          onPress={() => void sendPrompt(input.trim() || label, intent)}
        >
          <Text style={styles.followUpText}>{label}</Text>
        </TouchableOpacity>
      ))}
    </ScrollView>
  );

  return (
    <View style={styles.container}>
      {/* The sheet's own height already stops below the top safe-area inset (snapHeights in
          lib/quanty-sheet.ts), so the header adds breathing room only and not pad.headerTop. */}
      <View style={[
        styles.header,
        { paddingTop: spacing.xs, paddingLeft: pad.side.left, paddingRight: pad.side.right },
      ]}>
        <View style={styles.headerTitleRow}>
          <View style={styles.headerIcon}>
            <Sparkles size={18} color={colors.brand} />
          </View>
          <View style={styles.headerText}>
            <Text style={styles.title} numberOfLines={1} accessibilityRole="header">Quanty</Text>
            <Text style={styles.subtitle} numberOfLines={1}>
              {activeThread && threadSubject ? `Thread: ${threadSubject}` : 'AI mail assistant'}
            </Text>
          </View>
        </View>
        <TouchableOpacity
          style={[styles.closeBtn, !hasTurns && !sending && !input && !error && styles.disabled]}
          onPress={newChat}
          disabled={!hasTurns && !sending && !input && !error}
          accessibilityRole="button"
          accessibilityLabel="New chat"
          accessibilityHint="Clears this conversation and starts a new one"
        >
          <RefreshCw size={18} color={colors.textSecondary} />
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.closeBtn}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close Quanty"
        >
          <X size={20} color={colors.textSecondary} />
        </TouchableOpacity>
      </View>

      <ScrollView
        ref={scrollRef}
        style={styles.body}
        contentContainerStyle={[
          styles.bodyContent,
          { paddingBottom: spacing.lg, paddingLeft: pad.side.left, paddingRight: pad.side.right },
          compactWelcome && styles.bodyContentCompact,
        ]}
        onLayout={(event: { nativeEvent: { layout: { height: number } } }) => {
          const next = event.nativeEvent.layout.height;
          if (!Number.isFinite(next)) return;
          setBodyHeight((previous) => (Math.abs(previous - next) < 1 ? previous : next));
        }}
        keyboardShouldPersistTaps="handled"
      >
        {/* Keep status reachable by scrolling rather than squeezing the chat and input. */}
        <View style={styles.statusRow}>
          {mcpAction === 'none' || mcp.state === 'idle' || mcp.state === 'checking' ? (
            <View style={styles.statusChip} accessible accessibilityLabel={mcpAccessibilityLabel(mcp)} accessibilityLiveRegion="polite">
              <View style={[styles.statusDot, mcpDotStyle]} />
              <Text style={styles.statusText} numberOfLines={1}>{mcp.label || 'Checking connection\u2026'}</Text>
            </View>
          ) : (
            <TouchableOpacity
              style={[styles.statusChip, styles.statusChipTap]}
              onPress={() => (mcpAction === 'retry' ? checkMcp(true) : onOpenSettings ? (onClose(), onOpenSettings()) : undefined)}
              accessibilityRole="button"
              accessibilityLabel={`${mcpAccessibilityLabel(mcp)}. ${mcpAction === 'retry' ? 'Tap to check again' : 'Tap to open settings'}`}
            >
              <View style={[styles.statusDot, mcpDotStyle]} />
              <Text style={styles.statusText} numberOfLines={1}>{mcp.label}</Text>
            </TouchableOpacity>
          )}
          {onOpenSettings ? (
            <TouchableOpacity
              style={styles.settingsLink}
              onPress={() => { onClose(); onOpenSettings(); }}
              accessibilityRole="link"
              accessibilityLabel="Quanty and MCP settings"
            >
              <Settings size={15} color={colors.accent} />
              <Text style={styles.settingsLinkText} numberOfLines={2}>Quanty & MCP settings</Text>
            </TouchableOpacity>
          ) : null}
        </View>
        {!hasTurns ? (
          <View style={[styles.welcome, compactWelcome && styles.welcomeCompact]}>
            {compactWelcome ? null : (
              <View style={styles.welcomeBadge}>
                <Sparkles size={24} color={colors.brand} />
              </View>
            )}
            <Text style={styles.welcomeTitle}>Ask Quanty anything about your mail</Text>
            <Text style={styles.welcomeHint}>
              {activeThread
                ? `Ask for a summary, action items, OTPs, or a reply draft for "${threadSubject || 'this thread'}".`
                : 'Summarize threads, find unread items, copy OTPs, or draft emails in seconds.'}
            </Text>
            <View style={[styles.promptGrid, compactWelcome && styles.promptGridCompact]}>
              {prompts.map((prompt) => (
                <TouchableOpacity
                  key={prompt}
                  style={[styles.promptChip, compactWelcome && styles.promptChipCompact, sending && styles.disabled]}
                  onPress={() => void sendPrompt(prompt)}
                  disabled={sending}
                  accessibilityRole="button"
                  accessibilityLabel={prompt}
                  accessibilityState={{ disabled: sending }}
                >
                  <Text style={styles.promptChipText}>{prompt}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        ) : (
          turns.map((turn) => {
            const sourcesOpen = isSourcesExpanded(state, turn.id);
            const replyKey = turnCopyKey(turn.id, 'reply');
            return (
              <View
                key={turn.id}
                onLayout={(event: { nativeEvent: { layout: { y: number } } }) => {
                  if (scrollTarget.current !== turn.id) return;
                  scrollTarget.current = '';
                  scrollRef.current?.scrollTo({ y: Math.max(0, event.nativeEvent.layout.y - spacing.md), animated: true });
                }}
                style={[styles.turnWrap, turn.role === 'user' ? styles.userTurnWrap : styles.assistantTurnWrap]}
              >
                <View style={[styles.bubble, turn.role === 'user' ? styles.userBubble : styles.assistantBubble]}>
                  {turn.role === 'assistant' ? (
                    <View style={styles.assistantLabelRow}>
                      <Sparkles size={12} color={colors.brand} />
                      <Text style={styles.assistantLabel}>Quanty</Text>
                    </View>
                  ) : null}
                  {turn.role === 'user' ? (
                    <Text style={[styles.bubbleText, styles.userBubbleText]}>{turn.content}</Text>
                  ) : (
                    <QuantyMarkdown text={turn.content} textStyle={styles.bubbleText} live />

                  )}
                </View>

                {turn.role === 'assistant' && turn.content ? (
                  <View style={styles.turnActions}>
                    <TouchableOpacity
                      style={styles.actionPill}
                      onPress={() => void copyText(replyKey, quantyMarkdownToPlainText(turn.content), 'Could not copy the reply.')}
                      accessibilityRole="button"
                      accessibilityLabel={copiedKey === replyKey ? 'Reply copied' : 'Copy reply'}
                    >
                      {copiedKey === replyKey
                        ? <Check size={14} color={colors.success} />
                        : <Copy size={14} color={colors.textSecondary} />}
                      <Text style={styles.actionPillText}>{copiedKey === replyKey ? 'Copied' : 'Copy'}</Text>
                    </TouchableOpacity>
                  </View>
                ) : null}

                {turn.brief ? (
                  <View style={styles.draftCard}>
                    <Text style={styles.cardTitle}>Today · {turn.brief.timeZone}</Text>
                    <Text style={styles.draftSubject}>Unread: {turn.brief.unread ?? 'Unavailable'}</Text>
                    <Text style={styles.draftSubject}>Flagged: {turn.brief.flagged ?? 'Unavailable'}</Text>
                    <Text style={styles.draftSubject}>Meetings: {turn.brief.meetings ?? 'Unavailable'}</Text>
                  </View>
                ) : null}

                {turn.intent === 'cleanup' && turn.candidates?.length && turn.approvalId ? (
                  <CleanupReview candidates={turn.candidates} approvalId={turn.approvalId} />
                ) : null}

                {turn.intent === 'meeting' ? (
                  <MeetingReview accountId={accountId} sources={turn.sources ?? []} onCompose={compose}
                    onEvent={onOpenEvent && ((id, start) => { onClose(); onOpenEvent(id, start); })} />
                ) : null}

                {turn.intent === 'reply-file' ? (
                  turn.headers && compose ? (
                    <FileReplyReview headers={turn.headers} sources={turn.sources ?? []} body={turn.draft?.body ?? ''} onCompose={compose} />
                  ) : (
                    <Text style={styles.draftSubject}>{!activeThread ? 'Open a thread first, then choose Reply with file.'
                      : !compose ? 'Compose is unavailable here.' : 'Could not verify reply details. Reopen the thread and try again.'}</Text>
                  )
                ) : null}

                {turn.detectedOtp ? (
                  <TouchableOpacity
                    style={styles.otpPill}
                    onPress={() => void copyText(turnCopyKey(turn.id, 'otp'), turn.detectedOtp as string, 'Could not copy the code.')}
                    accessibilityRole="button"
                    accessibilityLabel={`Copy OTP ${turn.detectedOtp}`}
                  >
                    <Text style={styles.otpLabel}>One-time code</Text>
                    <Text style={styles.otpCode}>{turn.detectedOtp}</Text>
                    {copiedKey === turnCopyKey(turn.id, 'otp') ? (
                      <View style={styles.otpCopyRow}>
                        <Check size={14} color={colors.success} />
                        <Text style={styles.otpCopyText}>Copied</Text>
                      </View>
                    ) : (
                      <View style={styles.otpCopyRow}>
                        <Copy size={14} color={colors.success} />
                        <Text style={styles.otpCopyText}>Copy</Text>
                      </View>
                    )}
                  </TouchableOpacity>
                ) : null}

                {turn.draft && !turn.intent ? (
                  <View style={styles.draftCard}>
                    <View style={styles.cardHeader}>
                      <FileText size={15} color={colors.brand} />
                      <Text style={styles.cardTitle}>Draft ready</Text>
                    </View>
                    {turn.headers || (!activeThread && draftToAddresses(turn.draft).length > 0) ? (
                      <Text style={styles.draftMeta} numberOfLines={1}>
                        To: {turn.headers?.to.join(', ') ?? draftToAddresses(turn.draft).join(', ')}
                      </Text>
                    ) : null}
                    {turn.headers?.subject || turn.draft.subject ? (
                      <Text style={styles.draftSubject} numberOfLines={1}>
                        {turn.headers?.subject ?? turn.draft.subject}
                      </Text>
                    ) : null}
                    {turn.draft.body ? (
                      <Text style={styles.draftBody} numberOfLines={4}>
                        {turn.draft.body}
                      </Text>
                    ) : null}
                    {activeThread && !turn.headers ? (
                      <Text style={styles.errorText}>Could not verify reply details. Reopen this thread and try again.</Text>
                    ) : compose ? (
                      <TouchableOpacity
                        style={styles.primaryAction}
                        onPress={() => openDraft(turn)}
                        accessibilityRole="button"
                        accessibilityLabel="Open draft in Compose"
                      >
                        <SquarePen size={15} color={colors.onBrand} />
                        <Text style={styles.primaryActionText}>Open in Compose</Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                ) : null}

                {turn.searchQuery && search ? (
                  <TouchableOpacity
                    style={styles.searchChip}
                    onPress={() => {
                      const q = turn.searchQuery as string;
                      onClose();
                      search(q);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={`Search inbox for ${turn.searchQuery}`}
                  >
                    <Search size={14} color={colors.accent} />
                    <Text style={styles.searchChipText} numberOfLines={1}>
                      Search: {turn.searchQuery}
                    </Text>
                    <ChevronRight size={14} color={colors.accent} />
                  </TouchableOpacity>
                ) : null}

                {turn.intent !== 'meeting' && turn.detectedEvents && turn.detectedEvents.length > 0 ? (
                  <View style={styles.eventsCard}>
                    {turn.detectedEvents.map((ev, idx) => (
                      <View key={`${ev.title}-${idx}`} style={styles.eventRow}>
                        <Calendar size={14} color={colors.accent} />
                        <View style={styles.eventText}>
                          <Text style={styles.eventTitle} numberOfLines={1}>
                            {ev.title}
                          </Text>
                          {ev.dateHint ? (
                            <Text style={styles.eventDate} numberOfLines={1}>
                              {ev.dateHint}
                            </Text>
                          ) : null}
                        </View>
                      </View>
                    ))}
                  </View>
                ) : null}

                {turn.sources && turn.sources.length > 0 ? (
                  <View style={styles.sourcesWrap}>
                    <TouchableOpacity
                      style={styles.sourcesToggle}
                      onPress={() => dispatch({ type: 'toggle-sources', turnId: turn.id })}
                      accessibilityRole="button"
                      accessibilityLabel={`Sources, ${turn.sources.length}`}
                      accessibilityState={{ expanded: sourcesOpen }}
                    >
                      <ChevronDown
                        size={15}
                        color={colors.muted}
                        style={{ transform: [{ rotate: sourcesOpen ? '180deg' : '0deg' }] }}
                      />
                      <Text style={styles.sourcesLabel}>SOURCES ({turn.sources.length})</Text>
                    </TouchableOpacity>
                    {sourcesOpen ? (
                      <View style={styles.sourceChipsRow}>
                        {turn.sources.map((src) => {
                          const open = sourceAction(src);
                          const key = `${src.kind}-${src.id}`;
                          const label = <Text style={styles.sourceChipText} numberOfLines={1}>{src.title}</Text>;
                          return open ? (
                            <TouchableOpacity
                              key={key}
                              style={styles.sourceChip}
                              onPress={() => { onClose(); open(); }}
                              accessibilityRole="button"
                              accessibilityLabel={`Open ${src.kind}: ${src.title}`}
                            >
                              {label}
                            </TouchableOpacity>
                          ) : (
                            <View key={key} style={styles.sourceChip} accessibilityLabel={`Source: ${src.title}`}>
                              {label}
                            </View>
                          );
                        })}
                      </View>
                    ) : null}
                  </View>
                ) : null}

                {turn.role === 'assistant' && turn.followUps && turn.followUps.length > 0 ? (
                  <View style={styles.followUpsRow}>
                    {turn.followUps.map((q) => (
                      <TouchableOpacity
                        key={q}
                        style={styles.followUpChip}
                        onPress={() => void sendPrompt(q)}
                        disabled={sending}
                        accessibilityRole="button"
                        accessibilityLabel={q}
                        accessibilityState={{ disabled: sending }}
                      >
                        <Text style={styles.followUpText}>{q}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                ) : null}
              </View>
            );
          })
        )}

        {sending ? (
          <View style={styles.thinkingRow}>
            <ActivityIndicator size="small" color={colors.brand} />
            <Text style={styles.thinkingText} accessibilityLiveRegion="polite">Quanty is thinking...</Text>
          </View>
        ) : null}

        {stopped && retryAvailable ? (
          <View style={styles.stoppedBox}>
            <Text style={styles.stoppedText} accessibilityLiveRegion="polite">Stopped.</Text>
            <TouchableOpacity
              style={styles.stoppedRetryBtn}
              onPress={() => { if (lastPrompt) void sendPrompt(lastPrompt.text, lastPrompt.intent, true); }}
              accessibilityRole="button"
              accessibilityLabel="Retry"
            >
              <RefreshCw size={14} color={colors.accent} />
              <Text style={styles.followUpText}>Retry</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {error ? (
          <View style={styles.errorBox}>
            <Text style={styles.errorText} accessibilityRole="alert" accessibilityLiveRegion="assertive">{error}</Text>
            {retryAvailable ? (
              <TouchableOpacity
                style={styles.retryBtn}
                onPress={() => { if (lastPrompt) void sendPrompt(lastPrompt.text, lastPrompt.intent, true); }}
                disabled={sending}
                accessibilityRole="button"
                accessibilityLabel="Retry"
                accessibilityState={{ disabled: sending }}
              >
                <RefreshCw size={14} color={colors.danger} />
                <Text style={styles.retryText}>Retry</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        ) : null}
        {keyboardVisible ? shortcuts : null}
      </ScrollView>

      <View style={[
        styles.composerWrap,
        { paddingBottom: pad.composerBottom, paddingLeft: pad.side.left, paddingRight: pad.side.right },
      ]}>
        {!keyboardVisible ? shortcuts : null}
        <View style={styles.inputRow}>
          <TextInput
            style={[styles.input, keyboardVisible && { maxHeight: 76 }]}
            value={input}
            onChangeText={(value: string) => dispatch({ type: 'set-input', value })}
            placeholder={activeThread ? 'Ask about this thread...' : 'Ask Quanty about your mail...'}
            placeholderTextColor={colors.muted}
            multiline
            maxLength={4000}
            editable={!sending}
            accessibilityLabel="Message Quanty"
          />
          {sending ? (
            <TouchableOpacity
              style={styles.sendBtn}
              onPress={() => {
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
                stopRequest();
              }}
              accessibilityRole="button"
              accessibilityLabel="Stop"
              accessibilityHint="Stops waiting for Quanty's answer"
            >
              <View style={styles.stopGlyph} />
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              style={[styles.sendBtn, !input.trim() && styles.sendBtnDisabled]}
              onPress={() => {
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
                void sendPrompt(input);
              }}
              disabled={!input.trim()}
              accessibilityRole="button"
              accessibilityLabel="Send message to Quanty"
              accessibilityState={{ disabled: !input.trim() }}
            >
              <Send size={18} color={colors.onBrand} />
            </TouchableOpacity>
          )}
        </View>
        <Text style={styles.disclaimer}>Quanty can make mistakes. Check important details.</Text>
      </View>
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.base,
    paddingBottom: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
    backgroundColor: colors.surfaceElevated,
  },
  headerTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flex: 1,
  },
  headerIcon: {
    width: 36,
    height: 36,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.brandSubtle,
  },
  headerText: {
    flex: 1,
  },
  title: {
    color: colors.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.bold,
  },
  subtitle: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingVertical: spacing.xs,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
    backgroundColor: colors.surfaceElevated,
  },
  statusChip: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minHeight: 32,
  },
  statusChipTap: { minHeight: 44 },
  statusDot: { width: 8, height: 8, borderRadius: radii.full },
  dotOk: { backgroundColor: colors.success },
  dotWarn: { backgroundColor: colors.warning },
  dotWait: { backgroundColor: colors.muted },
  statusText: { flexShrink: 1, color: colors.textSecondary, fontSize: typography.fontSizes.xs },
  settingsLink: {
    maxWidth: '58%',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingLeft: spacing.sm,
  },
  settingsLinkText: { flexShrink: 1, color: colors.accent, fontSize: typography.fontSizes.xs, fontWeight: typography.fontWeights.semibold },
  disclaimer: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
    textAlign: 'center',
    paddingTop: spacing.xs,
  },
  closeBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
  },
  disabled: {
    opacity: 0.4,
  },
  body: {
    flex: 1,
  },
  bodyContent: {
    padding: spacing.base,
    gap: spacing.md,
  },
  bodyContentCompact: {
    paddingTop: spacing.sm,
    paddingBottom: spacing.sm,
  },
  welcome: {
    alignItems: 'center',
    paddingTop: spacing.xl,
    gap: spacing.sm,
  },
  welcomeCompact: {
    paddingTop: 0,
    gap: spacing.xs,
  },
  welcomeBadge: {
    width: 52,
    height: 52,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.brandSubtle,
  },
  welcomeTitle: {
    color: colors.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.bold,
    textAlign: 'center',
  },
  welcomeHint: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    textAlign: 'center',
    lineHeight: typography.lineHeights.sm,
  },
  promptGrid: {
    width: '100%',
    gap: spacing.sm,
    marginTop: spacing.md,
  },
  promptGridCompact: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  promptChip: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.md,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  promptChipCompact: {
    flexGrow: 1,
    flexBasis: '46%',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  promptChipText: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
  turnWrap: {
    gap: spacing.sm,
  },
  userTurnWrap: {
    alignItems: 'flex-end',
  },
  assistantTurnWrap: {
    alignItems: 'flex-start',
  },
  bubble: {
    maxWidth: '92%',
    borderRadius: radii.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  userBubble: {
    backgroundColor: colors.brand,
  },
  assistantBubble: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
  },
  assistantLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginBottom: spacing.xs,
  },
  assistantLabel: {
    color: colors.brand,
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.bold,
    letterSpacing: typography.letterSpacing.wide,
  },
  bubbleText: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.sm,
  },
  userBubbleText: {
    color: colors.onBrand,
  },
  turnActions: {
    flexDirection: 'row',
  },
  actionPill: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.full,
  },
  actionPillText: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.semibold,
  },
  otpPill: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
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
    fontSize: typography.fontSizes.base,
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
  draftCard: {
    width: '100%',
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
    padding: spacing.md,
    gap: spacing.xs,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  cardTitle: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.bold,
  },
  draftMeta: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  draftSubject: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  draftBody: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.xs,
    lineHeight: typography.lineHeights.xs,
  },
  primaryAction: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    marginTop: spacing.xs,
    minHeight: 44,
    borderRadius: radii.md,
    backgroundColor: colors.brand,
  },
  primaryActionText: {
    color: colors.onBrand,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  searchChip: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    maxWidth: '100%',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radii.full,
    backgroundColor: colors.accentSubtle,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  searchChipText: {
    color: colors.accent,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.semibold,
    flexShrink: 1,
  },
  eventsCard: {
    width: '100%',
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.surface,
    padding: spacing.sm,
    gap: spacing.sm,
  },
  eventRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  eventText: {
    flex: 1,
  },
  eventTitle: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  eventDate: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  sourcesWrap: {
    gap: spacing.xs,
  },
  sourcesToggle: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  sourcesLabel: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.bold,
    letterSpacing: typography.letterSpacing.wide,
  },
  sourceChipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  sourceChip: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radii.full,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  sourceChipText: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.xs,
    maxWidth: 200,
  },
  followUpsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  followUpChip: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.full,
    backgroundColor: colors.accentSubtle,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  followUpText: {
    color: colors.accent,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.semibold,
  },
  thinkingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.xs,
  },
  thinkingText: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  stoppedBox: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingLeft: spacing.md,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
  },
  stoppedText: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
  },
  stoppedRetryBtn: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
  },
  errorBox: {
    padding: spacing.md,
    borderRadius: radii.md,
    backgroundColor: colors.dangerSubtle,
    borderWidth: 1,
    borderColor: colors.danger,
    gap: spacing.sm,
  },
  errorText: {
    color: colors.danger,
    fontSize: typography.fontSizes.sm,
  },
  retryBtn: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'flex-start',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.danger,
  },
  retryText: {
    color: colors.danger,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  composerWrap: {
    paddingHorizontal: spacing.base,
    paddingTop: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
    backgroundColor: colors.surfaceElevated,
  },
  shortcuts: { flexGrow: 0, marginBottom: spacing.sm },
  shortcutRow: { gap: spacing.sm },
  shortcut: {
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radii.full,
    backgroundColor: colors.accentSubtle,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.sm,
  },
  input: {
    flex: 1,
    minHeight: 44,
    maxHeight: 110,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    color: colors.text,
    backgroundColor: colors.background,
    fontSize: typography.fontSizes.sm,
  },
  sendBtn: {
    width: 44,
    height: 44,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.brand,
  },
  sendBtnDisabled: {
    opacity: 0.45,
  },
  stopGlyph: {
    width: 14,
    height: 14,
    borderRadius: radii.xs,
    backgroundColor: colors.onBrand,
  },
}));
