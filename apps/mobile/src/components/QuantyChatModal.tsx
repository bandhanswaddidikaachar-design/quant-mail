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
  Sparkles,
  SquarePen,
  X,
} from 'lucide-react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { errorMessage } from '../lib/mail-utils';
import {
  chatWithQuanty,
  type AiDetectedEvent,
  type QuantyChatDraft,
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
}

interface ChatTurn extends QuantyChatMessage {
  id: string;
  sources?: QuantyChatSource[];
  draft?: QuantyChatDraft;
  detectedEvents?: AiDetectedEvent[];
  detectedOtp?: string | null;
  searchQuery?: string;
  followUps?: string[];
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

export function QuantyChatModal({
  visible,
  onClose,
  activeThread,
  onOpenThread,
  onOpenCompose,
  onApplySearch,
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

  const threadId = activeThread?.threadId ?? '';
  const threadSubject = activeThread?.subject ?? '';
  const threadSender = activeThread?.sender ?? '';

  useEffect(() => {
    if (!visible) return;
    setTurns([]);
    setInput('');
    setError(null);
    setSending(false);
    setCopiedOtp(null);
  }, [visible, threadId, threadSubject, threadSender]);

  const nextId = (prefix: string): string => {
    counterRef.current += 1;
    return `${prefix}-${counterRef.current}`;
  };

  const sendPrompt = async (rawText: string) => {
    const text = rawText.trim();
    if (!text || sending) return;
    const userTurn: ChatTurn = { id: nextId('u'), role: 'user', content: text };
    const history: QuantyChatMessage[] = [
      ...turns.map((t) => ({ role: t.role, content: t.content })),
      { role: 'user', content: text },
    ];
    setTurns((prev) => [...prev, userTurn]);
    setInput('');
    setError(null);
    setSending(true);
    try {
      const res = await chatWithQuanty({
        messages: history,
        ...(activeThread?.threadId ? { activeThreadId: activeThread.threadId } : {}),
      });
      if (!res || res.ok === false) {
        const failMsg =
          res && typeof res === 'object' && 'message' in res && typeof res.message === 'string'
            ? res.message
            : 'Quanty is temporarily unavailable.';
        setError(failMsg);
        return;
      }
      const assistantTurn: ChatTurn = {
        id: nextId('a'),
        role: 'assistant',
        content: res.reply || 'Done.',
        sources: Array.isArray(res.sources) ? res.sources : [],
        draft: res.draft,
        detectedEvents: Array.isArray(res.detectedEvents) ? res.detectedEvents : [],
        detectedOtp: res.detectedOtp ?? null,
        searchQuery: res.searchQuery,
        followUps: Array.isArray(res.followUps) ? res.followUps : [],
      };
      setTurns((prev) => [...prev, assistantTurn]);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSending(false);
      setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 60);
    }
  };

  const copyOtp = async (code: string) => {
    try {
      await Clipboard.setStringAsync(code);
      setCopiedOtp(code);
      setTimeout(() => setCopiedOtp((prev) => (prev === code ? null : prev)), 2200);
    } catch {
      // ignore clipboard error
    }
  };

  const openDraft = (draft: QuantyChatDraft) => {
    onClose();
    onOpenCompose?.({
      subject: draft.subject || (activeThread?.subject ? `Re: ${activeThread.subject}` : ''),
      body: draft.body || '',
      ...(draft.to ? { to: [draft.to] } : {}),
    });
  };

  const hasTurns = turns.length > 0;
  const prompts = activeThread ? THREAD_PROMPTS : STARTER_PROMPTS;

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} presentationStyle="pageSheet">
      <KeyboardAvoidingView
        style={styles.container}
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

                {turn.draft ? (
                  <View style={styles.draftCard}>
                    <View style={styles.cardHeader}>
                      <FileText size={15} color={colors.brand} />
                      <Text style={styles.cardTitle}>Draft ready</Text>
                    </View>
                    {turn.draft.to ? (
                      <Text style={styles.draftMeta} numberOfLines={1}>
                        To: {turn.draft.to}
                      </Text>
                    ) : null}
                    {turn.draft.subject ? (
                      <Text style={styles.draftSubject} numberOfLines={1}>
                        {turn.draft.subject}
                      </Text>
                    ) : null}
                    {turn.draft.body ? (
                      <Text style={styles.draftBody} numberOfLines={4}>
                        {turn.draft.body}
                      </Text>
                    ) : null}
                    <TouchableOpacity
                      style={styles.primaryAction}
                      onPress={() => openDraft(turn.draft as QuantyChatDraft)}
                      accessibilityRole="button"
                      accessibilityLabel="Open draft in Compose"
                    >
                      <SquarePen size={15} color={colors.onBrand} />
                      <Text style={styles.primaryActionText}>Open in Compose</Text>
                    </TouchableOpacity>
                  </View>
                ) : null}

                {turn.searchQuery ? (
                  <TouchableOpacity
                    style={styles.searchChip}
                    onPress={() => {
                      const q = turn.searchQuery as string;
                      onClose();
                      onApplySearch?.(q);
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

                {turn.detectedEvents && turn.detectedEvents.length > 0 ? (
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
                      {turn.sources.map((src) => (
                        <TouchableOpacity
                          key={`${src.kind}-${src.id}`}
                          style={styles.sourceChip}
                          onPress={() => {
                            if (src.kind === 'thread' && onOpenThread) {
                              onClose();
                              onOpenThread(src.id);
                            }
                          }}
                          disabled={src.kind !== 'thread' || !onOpenThread}
                          accessibilityRole="button"
                          accessibilityLabel={src.title}
                        >
                          <Text style={styles.sourceChipText} numberOfLines={1}>
                            {src.title}
                          </Text>
                        </TouchableOpacity>
                      ))}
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

        <View style={[styles.composerWrap, { paddingBottom: Math.max(insets.bottom, spacing.sm) }]}>
          <View style={styles.inputRow}>
            <TextInput
              style={styles.input}
              value={input}
              onChangeText={setInput}
              placeholder={activeThread ? 'Ask about this thread...' : 'Ask Quanty about your mail...'}
              placeholderTextColor={colors.muted}
              multiline
              maxLength={1000}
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
    </Modal>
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
