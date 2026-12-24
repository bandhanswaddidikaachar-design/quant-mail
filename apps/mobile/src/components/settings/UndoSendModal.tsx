import React from 'react';
import { Modal, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Check } from 'lucide-react-native';
import { makeStyles, useTheme } from '../../theme/ThemeProvider';
import { radii, spacing, typography } from '../../theme/spacing';
import {
  normalizeUndoSendSeconds,
  selectionForUndoSend,
  undoSendOptionLabel,
  undoSendOptions,
} from '../../lib/undo-send-options';
import { SheetHeader } from './SettingsPrimitives';

export interface UndoSendModalProps {
  visible: boolean;
  current: number;
  onClose: () => void;
  onSelect: (seconds: number) => void;
}

/**
 * Undo Send picker for Settings (Android Alert only shows three buttons).
 * Replaces the native Alert: every web duration (0/5/10/20/30/45/60) plus a valid
 * stored current value stays reachable, the list scrolls on short screens, and
 * Back, Close, Cancel, or an outside tap dismiss with onClose and no write.
 */
export function UndoSendModal({ visible, current, onClose, onSelect }: UndoSendModalProps): React.ReactNode {
  const insets = useSafeAreaInsets();
  const styles = useStyles();
  const { colors } = useTheme();
  const activeSeconds = normalizeUndoSendSeconds(current);
  const options = undoSendOptions(current);

  const choose = (seconds: number) => {
    const next = selectionForUndoSend(current, seconds);
    // Selecting the current duration (or an invalid value) only closes; no pref write.
    if (next !== null) onSelect(next);
    onClose();
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.overlay}>
        <TouchableOpacity
          style={styles.backdrop}
          activeOpacity={1}
          onPress={onClose}
          accessible={false}
          importantForAccessibility="no"
        />
        <View style={styles.card} accessibilityViewIsModal>
          <SheetHeader title="Undo send" onClose={onClose} />
          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.list}
            showsVerticalScrollIndicator={false}
          >
            <Text style={styles.description}>How long QuantMail holds a message before sending it.</Text>
            <View accessibilityRole="radiogroup">
              {options.map((seconds) => {
                const selected = seconds === activeSeconds;
                const label = undoSendOptionLabel(seconds);
                return (
                  <TouchableOpacity
                    key={seconds}
                    style={[styles.option, selected && styles.optionSelected]}
                    onPress={() => choose(seconds)}
                    activeOpacity={0.75}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selected }}
                    accessibilityLabel={`${label}${selected ? ', current' : ''}`}
                  >
                    <Text style={[styles.optionText, selected && styles.optionTextSelected]}>{label}</Text>
                    {selected ? (
                      <>
                        <Text style={styles.currentBadge}>Current</Text>
                        <Check size={18} color={colors.accent} />
                      </>
                    ) : null}
                  </TouchableOpacity>
                );
              })}
            </View>
          </ScrollView>
          <View style={[styles.footer, { paddingBottom: insets.bottom + spacing.md }]}>
            <TouchableOpacity
              style={styles.cancelButton}
              onPress={onClose}
              activeOpacity={0.75}
              accessibilityRole="button"
              accessibilityLabel="Cancel"
            >
              <Text style={styles.cancelText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const useStyles = makeStyles((c) => ({
  overlay: {
    flex: 1,
    backgroundColor: c.overlay,
    justifyContent: 'flex-end',
  },
  backdrop: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  card: {
    width: '100%',
    maxHeight: '85%',
    backgroundColor: c.modalBackground,
    borderTopLeftRadius: radii.xl,
    borderTopRightRadius: radii.xl,
    borderTopWidth: 1,
    borderColor: c.border,
    overflow: 'hidden',
  },
  scroll: {
    flexShrink: 1,
  },
  list: {
    paddingHorizontal: spacing.base,
    paddingTop: spacing.sm,
    paddingBottom: spacing.base,
  },
  description: {
    fontSize: typography.fontSizes.sm,
    color: c.textSecondary,
    lineHeight: typography.lineHeights.sm,
    marginBottom: spacing.xs,
    paddingHorizontal: spacing.xs,
  },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 52,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    marginTop: spacing.xs,
    gap: spacing.sm,
    borderRadius: radii.md,
    backgroundColor: c.surface,
    borderWidth: 1,
    borderColor: c.surface,
  },
  optionSelected: {
    backgroundColor: c.accentSubtle,
    borderColor: c.accent,
  },
  optionText: {
    flex: 1,
    fontSize: typography.fontSizes.base,
    color: c.text,
  },
  optionTextSelected: {
    fontWeight: typography.fontWeights.semibold,
  },
  currentBadge: {
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.medium,
    color: c.accent,
  },
  footer: {
    paddingHorizontal: spacing.base,
    paddingTop: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: c.borderSubtle,
    backgroundColor: c.modalBackground,
  },
  cancelButton: {
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surface,
  },
  cancelText: {
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.semibold,
    color: c.text,
  },
}));
