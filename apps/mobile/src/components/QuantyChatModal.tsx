import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import {
  Calendar,
  Check,
  ChevronRight,
  Copy,
  FileText,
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
import { CleanupReview, FileReplyReview, MeetingReview } from './compose/QuantyReview';
import {
  chatWithQuanty,
  type QuantyChatSuccess,
  type QuantyIntent,
  type QuantyChatMessage,
  type QuantyChatSource,
} from '../lib/api-ai';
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

export function QuantyChatModal(props: QuantyChatModalProps): React.ReactNode {
  // Keep the Modal for its dismissal animation, but never reuse chat, approvals, or pickers
  // across opens, accounts or threads. Late requests belong only to the unmounted session.
  const key = JSON.stringify([props.accountId, props.activeThread?.threadId]);
  return (
    <Modal visible={props.visible} animationType="slide" onRequestClose={props.onClose} presentationStyle="pageSheet">
      {props.visible ? <QuantySession key={key} {...props} /> : null}
    </Modal>
  );
}

function QuantySession({
  onClose, activeThread, accountId, onOpenThread, onOpenCompose, onApplySearch,
  onOpenEvent, onOpenPerson, onOpenFile, onOpenSettings, onOpenSearch,
}: QuantyChatModalProps): React.ReactNode {
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const styles = useStyles();

  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedOtp, setCopiedOtp] = useState<string | null>(null);
  const scrollRef = useRef<any>(null);
  const counterRef = useRef(0);

  const active = useRef(true);
  const requesting = useRef(false);
  const scrollTarget = useRef('');
  const otpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const threadSubject = activeThread?.subject ?? '';
  const search = onOpenSearch ?? onApplySearch;

  useEffect(() => {
    active.current = true;
    const show = rn.Keyboard.addListener('keyboardDidShow', () => setKeyboardVisible(true));
    const hide = rn.Keyboard.addListener('keyboardDidHide', () => setKeyboardVisible(false));
    return () => {
      active.current = false;
      show.remove();
      hide.remove();
      if (otpTimer.current) clearTimeout(otpTimer.current);
    };
  }, []);

  const nextId = (prefix: string): string => {
    counterRef.current += 1;
    return `${prefix}-${counterRef.current}`;
  };

  const sendPrompt = async (rawText: string, intent?: QuantyIntent) => {
    const text = rawText.trim();
    if (!text || requesting.current || !active.current) return;
    requesting.current = true;
    const target = activeThread?.threadId ? { threadId: activeThread.threadId, accountId } : undefined;
    // Capture the reply context before waiting for Quanty, never from a selected file or a citation.
    const snapshot = target && (intent === 'reply-file' || (!intent && /\b(reply|respond|attach\w*|jawab|javaab)\b/i.test(text)))
      ? loadReplyHeaders(target) : undefined;
    const userTurn: ChatTurn = { id: nextId('u'), role: 'user', content: text };
    scrollTarget.current = userTurn.id;
    setTurns((prev) => [...prev, userTurn]);
    setInput('');
    setError(null);
    setSending(true);
    try {
      const res = await chatWithQuanty({
        messages: [...turns.slice(-19), userTurn], activeThreadId: target?.threadId, accountId, intent, module: 'mail',
      });
      if (!active.current) return;
      if (!res.ok) {
        setError(res.message);
        return;
      }
      const headers = target && (res.intent === 'reply-file' || (!res.intent && res.draft))
        ? await (snapshot ?? loadReplyHeaders(target)) : undefined;
      if (!active.current) return;
      const assistantTurn: ChatTurn = {
        id: nextId('a'), role: 'assistant', content: res.reply, headers,
        intent: res.intent, brief: res.brief, candidates: res.candidates, approvalId: res.approvalId,
        sources: res.sources, draft: res.draft, detectedEvents: res.detectedEvents,
        detectedOtp: res.detectedOtp, searchQuery: res.searchQuery, followUps: res.followUps,
      };
      scrollTarget.current = assistantTurn.id;
      setTurns((prev) => [...prev, assistantTurn]);
    } catch (cause) {
      if (active.current) setError(isApiError(cause) && cause.status === 429
        ? 'Quanty limit reached. Try again later.' : 'Could not reach Quanty. Check your connection and try again.');
    } finally {
      requesting.current = false;
      if (active.current) setSending(false);
    }
  };

  const copyOtp = async (code: string) => {
    try {
      await Clipboard.setStringAsync(code);
      if (!active.current) return;
      setCopiedOtp(code);
      if (otpTimer.current) clearTimeout(otpTimer.current);
      otpTimer.current = setTimeout(() => setCopiedOtp(null), 2200);
    } catch {
      // ignore clipboard error
    }
  };

  const compose = onOpenCompose ? (params: ComposeParams) => {
    onClose();
    onOpenCompose(params);
  } : undefined;

  const openDraft = (turn: ChatTurn) => {
    if (!turn.draft || (activeThread && !turn.headers)) return;
    const { subject, body, to } = turn.draft;
    compose?.(turn.headers ? { ...turn.headers, body } : { accountId, subject, body, to: to ? [to] : [] });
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
  const prompts = activeThread ? THREAD_PROMPTS : STARTER_PROMPTS;

  return (
      <KeyboardAvoidingView
        style={styles.container}
        enabled={Platform.OS === 'ios'}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={[styles.header, { paddingTop: Platform.OS === 'android' ? insets.top + spacing.sm : spacing.sm }]}>
          <View style={styles.headerTitleRow}>
            <View style={styles.headerIcon}>
              <Sparkles size={18} color={colors.brand} />
            </View>
            <View style={styles.headerText}>
              <Text style={styles.title} numberOfLines={1}>
                Quanty
              </Text>
              <Text style={styles.subtitle} numberOfLines={1}>
                {activeThread && threadSubject ? `Thread: ${threadSubject}` : 'AI mail assistant'}
              </Text>
            </View>
          </View>
          {onOpenSettings ? (
            <TouchableOpacity style={styles.closeBtn} onPress={() => { onClose(); onOpenSettings(); }}
              accessibilityRole="button" accessibilityLabel="Open settings">
              <Settings size={19} color={colors.textSecondary} />
            </TouchableOpacity>
          ) : null}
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
          contentContainerStyle={[styles.bodyContent, { paddingBottom: spacing.lg }]}
          keyboardShouldPersistTaps="handled"
        >
          {!hasTurns ? (
            <View style={styles.welcome}>
              <View style={styles.welcomeBadge}>
                <Sparkles size={24} color={colors.brand} />
              </View>
              <Text style={styles.welcomeTitle}>Ask Quanty anything about your mail</Text>
              <Text style={styles.welcomeHint}>
                {activeThread
                  ? `Ask for a summary, action items, OTPs, or a reply draft for "${threadSubject || 'this thread'}".`
                  : 'Summarize threads, find unread items, copy OTPs, or draft emails in seconds.'}
              </Text>
              <View style={styles.promptGrid}>
                {prompts.map((prompt) => (
                  <TouchableOpacity
                    key={prompt}
                    style={styles.promptChip}
                    onPress={() => void sendPrompt(prompt)}
                    accessibilityRole="button"
                    accessibilityLabel={prompt}
                  >
                    <Text style={styles.promptChipText}>{prompt}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
          ) : (
            turns.map((turn) => (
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
                  <Text style={[styles.bubbleText, turn.role === 'user' && styles.userBubbleText]}>
                    {turn.content}
                  </Text>
                </View>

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
                    onPress={() => void copyOtp(turn.detectedOtp as string)}
                    accessibilityRole="button"
                    accessibilityLabel={`Copy OTP ${turn.detectedOtp}`}
                  >
                    <Text style={styles.otpLabel}>One-time code</Text>
                    <Text style={styles.otpCode}>{turn.detectedOtp}</Text>
                    {copiedOtp === turn.detectedOtp ? (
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
                    {turn.headers || (!activeThread && turn.draft.to) ? (
                      <Text style={styles.draftMeta} numberOfLines={1}>
                        To: {turn.headers?.to.join(', ') ?? turn.draft.to}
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
                      <TouchableOpacity style={styles.primaryAction} onPress={() => openDraft(turn)}
                        accessibilityRole="button" accessibilityLabel="Open draft in Compose">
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
                    <Text style={styles.sourcesLabel}>SOURCES</Text>
                    <View style={styles.sourceChipsRow}>
                      {turn.sources.map((src) => {
                        const open = sourceAction(src);
                        const key = `${src.kind}-${src.id}`;
                        const label = <Text style={styles.sourceChipText} numberOfLines={1}>{src.title}</Text>;
                        return open ? (
                          <TouchableOpacity key={key} style={styles.sourceChip} onPress={() => { onClose(); open(); }}
                            accessibilityRole="button" accessibilityLabel={`Open ${src.kind}: ${src.title}`}>
                            {label}
                          </TouchableOpacity>
                        ) : <View key={key} style={styles.sourceChip}>{label}</View>;
                      })}
                    </View>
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
                      >
                        <Text style={styles.followUpText}>{q}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                ) : null}
              </View>
            ))
          )}

          {sending ? (
            <View style={styles.thinkingRow}>
              <ActivityIndicator size="small" color={colors.brand} />
              <Text style={styles.thinkingText}>Quanty is thinking...</Text>
            </View>
          ) : null}

          {error ? (
            <View style={styles.errorBox} accessibilityLiveRegion="polite">
              <Text style={styles.errorText}>{error}</Text>
            </View>
          ) : null}
        </ScrollView>

        <View style={[styles.composerWrap, { paddingBottom: keyboardVisible ? spacing.sm : Math.max(insets.bottom, spacing.sm) }]}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
            style={styles.shortcuts} contentContainerStyle={styles.shortcutRow}>
            {SHORTCUTS.map(({ intent, label }) => (
              <TouchableOpacity key={intent} style={styles.shortcut} accessibilityRole="button" disabled={sending}
                onPress={() => void sendPrompt(input.trim() || label, intent)}>
                <Text style={styles.followUpText}>{label}</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>
          <View style={styles.inputRow}>
            <TextInput
              style={styles.input}
              value={input}
              onChangeText={setInput}
              placeholder={activeThread ? 'Ask about this thread...' : 'Ask Quanty about your mail...'}
              placeholderTextColor={colors.muted}
              multiline
              maxLength={4000}
              editable={!sending}
              onSubmitEditing={() => void sendPrompt(input)}
              accessibilityLabel="Message Quanty"
            />
            <TouchableOpacity
              style={[styles.sendBtn, (!input.trim() || sending) && styles.sendBtnDisabled]}
              onPress={() => void sendPrompt(input)}
              disabled={!input.trim() || sending}
              accessibilityRole="button"
              accessibilityLabel="Send message to Quanty"
            >
              <Send size={18} color={colors.onBrand} />
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoidingView>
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
  closeBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
  },
  body: {
    flex: 1,
  },
  bodyContent: {
    padding: spacing.base,
    gap: spacing.md,
  },
  welcome: {
    alignItems: 'center',
    paddingTop: spacing.xl,
    gap: spacing.sm,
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
  promptChip: {
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.md,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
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
  otpPill: {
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
    minHeight: 40,
    borderRadius: radii.md,
    backgroundColor: colors.brand,
  },
  primaryActionText: {
    color: colors.onBrand,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  searchChip: {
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
  errorBox: {
    padding: spacing.md,
    borderRadius: radii.md,
    backgroundColor: colors.dangerSubtle,
    borderWidth: 1,
    borderColor: colors.danger,
  },
  errorText: {
    color: colors.danger,
    fontSize: typography.fontSizes.sm,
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
    justifyContent: 'center', minHeight: 40, paddingHorizontal: spacing.md,
    borderRadius: radii.full, backgroundColor: colors.accentSubtle,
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
}));
