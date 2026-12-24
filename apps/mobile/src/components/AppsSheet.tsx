import React, { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, ActivityIndicator, Modal, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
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
const CloseIcon = icon('X');
const SettingsIcon = icon('Settings');

const MIN_TOUCH_TARGET = 44;

export interface AppsSheetProps {
  visible: boolean;
  onClose: () => void;
  /** Opens the real Quanty chat. */
  onOpenQuanty: () => void;
  /** Opens the real Settings route; the Settings row is disabled when omitted. */
  onOpenSettings?: () => void;
}

export function AppsSheet({ visible, onClose, onOpenQuanty, onOpenSettings }: AppsSheetProps): React.ReactNode {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reduceMotion, setReduceMotion] = useState(false);
  // Bumped each time the sheet hides so a launch that finishes after a close is ignored.
  const sessionRef = useRef(0);

  // The Modal stays mounted while hidden, so state from the last session must be reset here,
  // otherwise the previous launch error shows again when the sheet reopens.
  useEffect(() => {
    if (visible) return;
    sessionRef.current += 1;
    setError(null);
    setOpening(null);
  }, [visible]);

  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((on: boolean) => {
        if (alive) setReduceMotion(on);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [visible]);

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
    const session = sessionRef.current;
    setOpening(app.id);
    const ok = await openExternalUrl(url);
    if (session !== sessionRef.current) return;
    setOpening(null);
    if (ok) onClose();
    else setError(`Couldn't open ${app.label}. Check your connection and try again.`);
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType={reduceMotion ? 'none' : 'slide'}
      onRequestClose={onClose}
    >
      <View style={styles.overlay}>
        <TouchableOpacity
          style={styles.backdrop}
          activeOpacity={1}
          onPress={onClose}
          accessible={false}
          importantForAccessibility="no"
        />
        <View
          style={[styles.sheet, { paddingBottom: spacing.lg + insets.bottom }]}
          accessibilityViewIsModal
          onAccessibilityEscape={onClose}
        >
          <View style={styles.handle} />
          <View style={styles.header}>
            <Text style={styles.title} accessibilityRole="header">
              Quant apps
            </Text>
            <TouchableOpacity
              style={styles.closeButton}
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel="Close apps"
            >
              <CloseIcon size={20} color={colors.text} />
            </TouchableOpacity>
          </View>
          {/* Handle, title and close stay fixed; rows scroll on short screens and large text. */}
          <ScrollView style={styles.list} showsVerticalScrollIndicator={false}>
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
                    <Text style={styles.description} numberOfLines={2}>{app.description}</Text>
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
            <TouchableOpacity
              style={[styles.row, (!onOpenSettings || opening !== null) && styles.rowDisabled]}
              onPress={() => {
                onClose();
                onOpenSettings?.();
              }}
              disabled={!onOpenSettings || opening !== null}
              accessibilityRole="button"
              accessibilityLabel="Settings"
              accessibilityHint="Open settings"
              accessibilityState={{ disabled: !onOpenSettings || opening !== null }}
            >
              <View style={styles.iconTile}>
                <SettingsIcon size={20} color={colors.accent} />
              </View>
              <View style={styles.textCol}>
                <Text style={styles.label} numberOfLines={1}>Settings</Text>
              </View>
            </TouchableOpacity>
            {error ? (
              <Text style={styles.error} accessibilityLiveRegion="polite" accessibilityRole="alert">
                {error}
              </Text>
            ) : null}
          </ScrollView>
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
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    marginBottom: spacing.sm,
  },
  title: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.semibold,
  },
  closeButton: {
    width: MIN_TOUCH_TARGET,
    height: MIN_TOUCH_TARGET,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
  },
  list: {
    flexGrow: 0,
    flexShrink: 1,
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
