import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { makeStyles, useTheme, type ThemeColors } from '../../theme/ThemeProvider';
import { radii, spacing, typography } from '../../theme/spacing';
import { formatBytes } from '../../lib/mail-utils';
import { fileBadgeOf } from './attachments';

export interface AttachmentChipItem {
  id: string;
  filename: string;
  sizeBytes: number;
  required?: boolean;
}

export interface AttachmentChipsProps {
  items: AttachmentChipItem[];
  onRemove: (id: string) => void;
  disabled?: boolean;
}

export function AttachmentChips({ items, onRemove, disabled }: AttachmentChipsProps): React.ReactNode {
  const styles = useStyles();
  const { colors } = useTheme();
  if (items.length === 0) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.row}
      keyboardShouldPersistTaps="handled"
    >
      {items.map((item) => {
        const badge = fileBadgeOf(item.filename, colors);
        return (
          <View key={item.id} style={styles.chip}>
            <View style={[styles.badge, { backgroundColor: badge.color }]}>
              <Text style={styles.badgeText} numberOfLines={1}>
                {badge.label}
              </Text>
            </View>
            <View style={styles.meta}>
              <Text style={styles.name} numberOfLines={1}>
                {item.filename}
              </Text>
              <Text style={styles.size}>{formatBytes(item.sizeBytes)}</Text>
            </View>
            {!item.required ? (
              <TouchableOpacity
                style={styles.remove}
                onPress={() => onRemove(item.id)}
                disabled={disabled}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                accessibilityRole="button"
                accessibilityLabel={`Remove ${item.filename}`}
              >
                <Text style={styles.removeText}>x</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        );
      })}
    </ScrollView>
  );
}

const useStyles = makeStyles((colors: ThemeColors) => StyleSheet.create({
  row: {
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    paddingRight: spacing.base,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingLeft: spacing.sm,
    paddingRight: spacing.xl,
    paddingVertical: spacing.sm,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    maxWidth: 240,
  },
  badge: {
    minWidth: 32,
    height: 32,
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 3,
  },
  badgeText: {
    color: colors.onBrand,
    fontSize: 9,
    fontWeight: typography.fontWeights.heavy,
  },
  meta: {
    flexShrink: 1,
  },
  name: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
  size: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  remove: {
    position: 'absolute',
    top: 4,
    right: 8,
  },
  removeText: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.bold,
  },
}));
