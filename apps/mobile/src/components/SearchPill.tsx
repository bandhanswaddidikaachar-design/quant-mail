/**
 * QuantMail Mobile - the single bottom search pill (Wave 66).
 * One field for every search. The trailing slot is where the Quanty button sits
 * (native-6 QuantyPillButton); the pill itself never opens Quanty.
 */
import React from 'react';
import { Text, TextInput, TouchableOpacity, View } from 'react-native';
import { Search, X } from 'lucide-react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';

export interface SearchPillProps {
  value: string;
  onChangeText: (value: string) => void;
  placeholder: string;
  onFocusChange?: (focused: boolean) => void;
  onSubmit?: () => void;
  /** Rendered at the right end of the pill, after the clear button (Quanty). */
  trailing?: React.ReactNode;
  /** Shown under the field for screen readers, e.g. "2 filters on". */
  accessibilityHint?: string;
}

export function SearchPill({
  value,
  onChangeText,
  placeholder,
  onFocusChange,
  onSubmit,
  trailing,
  accessibilityHint,
}: SearchPillProps): React.ReactNode {
  const { colors } = useTheme();
  const styles = useStyles();
  return (
    <View style={styles.pill}>
      <Search size={16} color={colors.muted} />
      <TextInput
        value={value}
        onChangeText={onChangeText}
        onFocus={() => onFocusChange?.(true)}
        onBlur={() => onFocusChange?.(false)}
        onSubmitEditing={onSubmit}
        placeholder={placeholder}
        placeholderTextColor={colors.muted}
        style={styles.input}
        textAlignVertical="center"
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        accessibilityLabel="Search mail, events, people and files"
        accessibilityHint={accessibilityHint}
      />
      {value.length > 0 ? (
        <TouchableOpacity
          onPress={() => onChangeText('')}
          style={styles.iconButton}
          accessibilityRole="button"
          accessibilityLabel="Clear search"
        >
          <X size={15} color={colors.muted} />
        </TouchableOpacity>
      ) : null}
      {trailing ? <View style={styles.trailing}>{trailing}</View> : null}
    </View>
  );
}

/** Section title used by the results panel, kept here so the pill and its panel share one look. */
export function SearchSectionTitle({ title }: { title: string }): React.ReactNode {
  const styles = useStyles();
  return (
    <Text style={styles.section} accessibilityRole="header">
      {title}
    </Text>
  );
}

const useStyles = makeStyles((colors) => ({
  pill: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minHeight: 48,
    paddingVertical: spacing.xxs,
    paddingLeft: spacing.md,
    paddingRight: spacing.xs,
    borderRadius: radii.full,
    backgroundColor: colors.surfaceElevated,
    borderWidth: 1,
    borderColor: colors.border,
    shadowColor: '#000000',
    shadowOpacity: 0.2,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  input: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    color: colors.text,
    fontSize: typography.fontSizes.base,
    paddingVertical: spacing.xxs,
    marginLeft: spacing.xs,
  },
  iconButton: {
    width: 44,
    height: 44,
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  trailing: {
    minWidth: 44,
    minHeight: 44,
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  section: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
    paddingHorizontal: spacing.base,
    paddingTop: spacing.md,
    paddingBottom: spacing.xs,
  },
}));
