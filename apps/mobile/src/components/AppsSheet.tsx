import React, { useState } from 'react';
import { ActivityIndicator, Modal, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Lucide from 'lucide-react-native';
import { makeStyles, useTheme, type ThemeColors } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { openExternalUrl } from '../lib/mail-utils';
import { ADD_APP_PLACEHOLDER, QUANT_APPS, isAllowedAppUrl, type QuantApp } from '../lib/quant-apps';

// The lucide shim declares only a subset; resolve by name with a safe fallback (as calendar/icons.ts).
const library = Lucide as unknown as Record<string, any>;
const icon = (name: string): any => library[name] ?? library.Circle ?? (() => null);
const ICONS: Record<string, any> = {
  quanty: icon('Sparkles'),
  quantgit: icon('GitBranch'),
  quantzing: icon('MessageSquare'),
  quantcooks: icon('Clapperboard'),
  quantid: icon('ShieldCheck'),
};
const PlusIcon = icon('Plus');
const ExternalIcon = icon('ExternalLink');

const MIN_TOUCH_TARGET = 44;

export interface AppsSheetProps {
  visible: boolean;
  onClose: () => void;
  /** Opens the real Quanty chat. */
  onOpenQuanty: () => void;
}

export function AppsSheet({ visible, onClose, onOpenQuanty }: AppsSheetProps): React.ReactNode {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const open = async (app: QuantApp): Promise<void> => {
    if (opening) return;
    Haptics.selectionAsync().catch(() => undefined);
    setError(null);
    if (app.action.kind === 'quanty') {
      onClose();
      onOpenQuanty();
      return;
    }
    const url = app.action.url;
    if (!isAllowedAppUrl(url)) {
      setError(`${app.label} can't be opened.`);
      return;
    }
    setOpening(app.id);
    const ok = await openExternalUrl(url);
    setOpening(null);
    if (ok) onClose();
    else setError(`Couldn't open ${app.label}. Check your connection and try again.`);
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.overlay}>
        <TouchableOpacity
          style={styles.backdrop}
          activeOpacity={1}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close apps"
        />
        <View
          style={[styles.sheet, { paddingBottom: spacing.lg + insets.bottom }]}
          accessibilityViewIsModal
        >
          <View style={styles.handle} />
          <Text style={styles.title} accessibilityRole="header">
            Quant apps
          </Text>
          {QUANT_APPS.map((app) => {
            const Icon = ICONS[app.id] ?? icon('Circle');
            const external = app.action.kind === 'external';
            return (
              <TouchableOpacity
                key={app.id}
                style={styles.row}
                onPress={() => {
                  void open(app);
                }}
                disabled={opening !== null}
                accessibilityRole={external ? 'link' : 'button'}
                accessibilityLabel={external ? `Open ${app.label} in browser` : `Open ${app.label}`}
                accessibilityHint={app.description}
                accessibilityState={{ busy: opening === app.id, disabled: opening !== null }}
              >
                <View style={styles.iconTile}>
                  <Icon size={20} color={colors.accent} />
                </View>
                <View style={styles.textCol}>
                  <Text style={styles.label} numberOfLines={1}>{app.label}</Text>
                  <Text style={styles.description} numberOfLines={1}>{app.description}</Text>
                </View>
                {opening === app.id ? (
                  <ActivityIndicator size="small" color={colors.muted} />
                ) : external ? (
                  <ExternalIcon size={16} color={colors.muted} />
                ) : null}
              </TouchableOpacity>
            );
          })}
          <View
            style={[styles.row, styles.rowDisabled]}
            accessible
            accessibilityRole="button"
            accessibilityLabel={`${ADD_APP_PLACEHOLDER.label}, ${ADD_APP_PLACEHOLDER.description}`}
            accessibilityState={{ disabled: true }}
          >
            <View style={[styles.iconTile, styles.iconTileMuted]}>
              <PlusIcon size={20} color={colors.muted} />
            </View>
            <View style={styles.textCol}>
              <Text style={[styles.label, styles.labelMuted]}>{ADD_APP_PLACEHOLDER.label}</Text>
              <Text style={styles.description}>{ADD_APP_PLACEHOLDER.description}</Text>
            </View>
          </View>
          {error ? (
            <Text style={styles.error} accessibilityLiveRegion="polite" accessibilityRole="alert">
              {error}
            </Text>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

const useStyles = makeStyles((colors: ThemeColors) => StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: colors.overlay,
  },
  backdrop: {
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
    maxHeight: '82%',
  },
  handle: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    borderRadius: radii.full,
    backgroundColor: colors.border,
    marginBottom: spacing.md,
  },
  title: {
    color: colors.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.semibold,
    marginBottom: spacing.sm,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: MIN_TOUCH_TARGET + spacing.md,
    paddingVertical: spacing.sm,
  },
  rowDisabled: {
    opacity: 0.6,
  },
  iconTile: {
    width: 40,
    height: 40,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accentSubtle,
  },
  iconTileMuted: {
    backgroundColor: colors.surface,
  },
  textCol: {
    flex: 1,
    minWidth: 0,
  },
  label: {
    color: colors.text,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.semibold,
  },
  labelMuted: {
    color: colors.muted,
  },
  description: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
  },
  error: {
    color: colors.danger,
    fontSize: typography.fontSizes.sm,
    marginTop: spacing.sm,
  },
}));
