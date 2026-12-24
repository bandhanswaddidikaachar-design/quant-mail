import React, { useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, ScrollView, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { makeStyles, useTheme } from '../../theme/ThemeProvider';
import { radii, spacing, typography } from '../../theme/spacing';
import { Account } from '../../types';
import { UserProfile } from '../../lib/api-client';
import { errorText, FeedbackCategory, sendFeedback } from '../../lib/api-settings';
import { InlineState, SheetHeader } from './SettingsPrimitives';

export const FEEDBACK_RECIPIENT = 'feedback@quantmail.in';
export const APP_VERSION_LABEL = '0.1.0';

export interface FeedbackSheetModalProps {
  visible: boolean;
  accounts: Account[];
  activeAccount: Account | null;
  userProfile: UserProfile | null;
  onClose: () => void;
}

const CATEGORIES: { key: FeedbackCategory; label: string }[] = [
  { key: 'bug', label: 'Bug' },
  { key: 'idea', label: 'Idea' },
  { key: 'question', label: 'Question' },
  { key: 'other', label: 'Other' },
];

export function FeedbackSheetModal({
  visible,
  accounts,
  activeAccount,
  userProfile,
  onClose,
}: FeedbackSheetModalProps): React.ReactNode {
  const insets = useSafeAreaInsets();
  const styles = useStyles();
  const { colors } = useTheme();
  const [category, setCategory] = useState<FeedbackCategory>('idea');
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentId, setSentId] = useState<string | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sender = activeAccount || accounts[0] || null;
  const senderEmail = sender?.email || userProfile?.email || '';

  useEffect(() => {
    if (visible) {
      setCategory('idea');
      setBody('');
      setError(null);
      setSentId(null);
    }
    return () => {
      if (closeTimer.current) clearTimeout(closeTimer.current);
    };
  }, [visible]);

  const canSend = body.trim().length > 0 && !sending && !sentId;

  const handleSend = async () => {
    if (!body.trim()) {
      setError('Write a few words before sending.');
      return;
    }
    setSending(true);
    setError(null);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    const diagnostics = [
      '',
      '---',
      `App version: ${APP_VERSION_LABEL}`,
      `Platform: ${Platform.OS}`,
      senderEmail ? `Account: ${senderEmail}` : null,
    ]
      .filter(Boolean)
      .join('\n');
    try {
      const res = await sendFeedback({ message: `${body.trim()}\n${diagnostics}`, category });
      setSentId(res?.id || 'sent');
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
      closeTimer.current = setTimeout(onClose, 1200);
    } catch (err) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => undefined);
      setError(errorText(err, 'Feedback could not be sent.'));
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={[styles.container, { paddingTop: Platform.OS === 'android' ? insets.top : 0 }]}
      >
        <SheetHeader
          title="Send feedback"
          onClose={onClose}
          actionLabel={sentId ? 'Sent' : 'Send'}
          onAction={handleSend}
          actionDisabled={!canSend}
          actionBusy={sending}
        />
        <ScrollView
          contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xxl }]}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        >
          <Text style={styles.label}>What kind of feedback?</Text>
          <View style={styles.chipRow}>
            {CATEGORIES.map((item) => {
              const active = item.key === category;
              return (
                <TouchableOpacity
                  key={item.key}
                  style={[styles.chip, active && styles.chipActive]}
                  onPress={() => setCategory(item.key)}
                  disabled={sending || !!sentId}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: active }}
                >
                  <Text style={[styles.chipText, active && styles.chipTextActive]}>{item.label}</Text>
                </TouchableOpacity>
              );
            })}
          </View>

          <TextInput
            style={styles.bodyInput}
            value={body}
            onChangeText={(text: string) => {
              setBody(text);
              if (error) setError(null);
            }}
            placeholder="Tell us what works, what is broken, or what you would like to see."
            placeholderTextColor={colors.muted}
            multiline
            textAlignVertical="top"
            editable={!sending && !sentId}
            autoFocus
            accessibilityLabel="Feedback message"
          />

          {error ? <InlineState error={error} onRetry={canSend ? handleSend : undefined} /> : null}
          {sentId ? (
            <View style={styles.successBanner} accessibilityRole="alert">
              <Text style={styles.successText}>Thanks. Your feedback reached the QuantMail team.</Text>
            </View>
          ) : null}

          <Text style={styles.footnote}>
            Sent to {FEEDBACK_RECIPIENT} with your app version ({APP_VERSION_LABEL}) and platform
            {senderEmail ? `, from ${senderEmail}` : ''}.
          </Text>
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const useStyles = makeStyles((c) => ({
  container: { flex: 1, backgroundColor: c.modalBackground },
  content: { padding: spacing.base, gap: spacing.md },
  label: {
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
    color: c.textSecondary,
  },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  chip: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surface,
  },
  chipActive: { borderColor: c.accent, backgroundColor: c.accentSubtle },
  chipText: { fontSize: typography.fontSizes.sm, color: c.textSecondary, fontWeight: typography.fontWeights.medium },
  chipTextActive: { color: c.accent, fontWeight: typography.fontWeights.semibold },
  bodyInput: {
    minHeight: 180,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radii.lg,
    backgroundColor: c.surface,
    padding: spacing.md,
    fontSize: typography.fontSizes.base,
    lineHeight: typography.lineHeights.base,
    color: c.text,
  },
  successBanner: {
    borderRadius: radii.md,
    backgroundColor: c.successSubtle,
    padding: spacing.md,
  },
  successText: { fontSize: typography.fontSizes.sm, color: c.success, fontWeight: typography.fontWeights.medium },
  footnote: { fontSize: typography.fontSizes.xs, color: c.muted, lineHeight: typography.lineHeights.xs },
}));
