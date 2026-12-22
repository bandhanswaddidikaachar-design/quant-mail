/**
 * QuantMail Mobile - shared chrome for Settings sub-screens.
 * Sub-screens render inside SettingsScreen (no navigator routes): back chevron, centered title and an
 * optional brand check action, in the Outlook iOS style (grouped cards on a tinted background).
 */

import React from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Check, ChevronLeft } from 'lucide-react-native';
import { makeStyles, useTheme } from '../../theme/ThemeProvider';
import { radii, spacing, typography } from '../../theme/spacing';
import { isApiError } from '../../lib/api-client';
import { errorText, Prefs } from '../../lib/api-settings';

/** Props every settings sub-screen receives from SettingsScreen. */
export interface SubScreenProps {
  prefs: Prefs;
  /** Persists a prefs patch with PUT /v1/prefs. Rejects with the server error on failure. */
  onSave: (patch: Prefs) => Promise<void>;
  onBack: () => void;
}

/** A 400 from PUT /v1/prefs means the server does not know (or rejects) that key. */
export function saveErrorText(err: unknown): string {
  if (isApiError(err) && err.status === 400) {
    return `QuantMail could not accept this setting${err.message ? `: ${err.message}` : ''}. Your server may not support it yet.`;
  }
  return errorText(err, 'Could not save this setting.');
}

export interface SubScreenShellProps {
  title: string;
  onBack: () => void;
  /** Right-side check action (Save). Omit for read-only pages. */
  onDone?: () => void;
  doneDisabled?: boolean;
  doneBusy?: boolean;
  doneLabel?: string;
  children: React.ReactNode;
}

export function SubScreenShell({
  title,
  onBack,
  onDone,
  doneDisabled = false,
  doneBusy = false,
  doneLabel = 'Save',
  children,
}: SubScreenShellProps): React.ReactNode {
  const insets = useSafeAreaInsets();
  const styles = useStyles();
  const { colors } = useTheme();

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      <View style={styles.header}>
        <TouchableOpacity
          style={styles.headerSide}
          onPress={onBack}
          accessibilityRole="button"
          accessibilityLabel="Back"
        >
          <ChevronLeft size={24} color={colors.textSecondary} />
        </TouchableOpacity>
        <Text style={styles.title} numberOfLines={1} accessibilityRole="header">
          {title}
        </Text>
        <View style={[styles.headerSide, styles.headerRight]}>
          {onDone ? (
            doneBusy ? (
              <ActivityIndicator size="small" color={colors.accent} />
            ) : (
              <TouchableOpacity
                style={styles.doneHit}
                onPress={onDone}
                disabled={doneDisabled}
                accessibilityRole="button"
                accessibilityLabel={doneLabel}
                accessibilityState={{ disabled: doneDisabled }}
              >
                <Check size={22} color={doneDisabled ? colors.textDisabled : colors.accent} />
              </TouchableOpacity>
            )
          ) : null}
        </View>
      </View>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView
          contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.huge }]}
          keyboardShouldPersistTaps="handled"
        >
          {children}
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

const useStyles = makeStyles((c) => ({
  flex: { flex: 1 },
  container: {
    flex: 1,
    backgroundColor: c.background,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.xs,
    backgroundColor: c.surface,
    borderBottomWidth: 1,
    borderBottomColor: c.borderSubtle,
  },
  headerSide: {
    width: 56,
    minHeight: 44,
    justifyContent: 'center',
  },
  doneHit: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  headerRight: {
    alignItems: 'flex-end',
  },
  title: {
    flex: 1,
    textAlign: 'center',
    color: c.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.semibold,
  },
  content: {
    padding: spacing.base,
  },
}));

/** Shared field styles used by the sub-screens. */
export const useFieldStyles = makeStyles((c) => ({
  label: {
    color: c.textSecondary,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
    marginBottom: spacing.xs,
    marginTop: spacing.sm,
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
  multiline: {
    minHeight: 120,
    textAlignVertical: 'top',
  },
  help: {
    color: c.muted,
    fontSize: typography.fontSizes.xs,
    lineHeight: typography.lineHeights.xs,
    marginTop: spacing.xs,
  },
  notice: {
    color: c.success,
    fontSize: typography.fontSizes.sm,
    marginTop: spacing.md,
  },
  errorBlock: {
    marginBottom: spacing.md,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  chip: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radii.full,
    backgroundColor: c.surface,
    borderWidth: 1,
    borderColor: c.border,
  },
  chipOn: {
    backgroundColor: c.accentSubtle,
    borderColor: c.accent,
  },
  chipText: {
    color: c.text,
    fontSize: typography.fontSizes.sm,
  },
  chipTextOn: {
    color: c.accent,
    fontWeight: typography.fontWeights.semibold,
  },
  primaryButton: {
    marginTop: spacing.lg,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
    backgroundColor: c.accent,
  },
  primaryButtonDisabled: {
    opacity: 0.5,
  },
  primaryButtonText: {
    color: c.textInverse,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.semibold,
  },
}));
