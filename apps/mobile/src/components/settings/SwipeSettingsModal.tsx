import React, { useEffect, useRef, useState } from 'react';
import { Modal, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Archive, ChevronDown, Clock, Mail, Plus, Star, Trash2, X, XCircle } from 'lucide-react-native';
import { makeStyles, ThemeColors, useTheme } from '../../theme/ThemeProvider';
import { radii, spacing, typography } from '../../theme/spacing';
import { storage } from '../../lib/storage';
import { errorText, Prefs, readCachedPrefs, savePrefs } from '../../lib/api-settings';
import { SheetHeader } from './SettingsPrimitives';
import { PinIcon } from '../mail-icons';
import { resolveSwipePrefs, SWIPE_PREFS_KEY, type ThreadAction } from '../../lib/swipe-core';

export const SWIPE_PREFS_STORAGE_KEY = SWIPE_PREFS_KEY;

export type SwipeActionValue = 'archive' | 'trash' | 'mark_read' | 'star' | 'pin' | 'snooze' | 'none';
export type SwipeSide = 'left' | 'right';

/** Ordered actions per side. The first entry is the short swipe, the second the long swipe. */
export interface SwipePrefs {
  left: SwipeActionValue[];
  right: SwipeActionValue[];
}

export const MAX_ACTIONS_PER_SIDE = 2;

/** Matches ThreadCard's built-in default (left: archive, right: toggle read). */
export const DEFAULT_SWIPE_PREFS: SwipePrefs = {
  left: ['archive'],
  right: ['mark_read'],
};

type PaletteKey = 'success' | 'danger' | 'accent' | 'secondaryAccent' | 'warning' | 'muted';

interface SwipeActionMeta {
  value: SwipeActionValue;
  label: string;
  description: string;
  colorKey: PaletteKey;
  renderIcon: (color: string, size?: number) => React.ReactNode;
}

export const SWIPE_ACTION_OPTIONS: SwipeActionMeta[] = [
  {
    value: 'archive',
    label: 'Archive',
    description: 'Move the thread out of Inbox',
    colorKey: 'success',
    renderIcon: (c, s = 16) => <Archive size={s} color={c} />,
  },
  {
    value: 'trash',
    label: 'Trash',
    description: 'Move the thread to Trash',
    colorKey: 'danger',
    renderIcon: (c, s = 16) => <Trash2 size={s} color={c} />,
  },
  {
    value: 'mark_read',
    label: 'Mark read or unread',
    description: 'Toggle the read state',
    colorKey: 'accent',
    renderIcon: (c, s = 16) => <Mail size={s} color={c} />,
  },
  {
    value: 'star',
    label: 'Star',
    description: 'Toggle the star',
    colorKey: 'secondaryAccent',
    renderIcon: (c, s = 16) => <Star size={s} color={c} />,
  },
  {
    value: 'pin',
    label: 'Pin',
    description: 'Pin or unpin the thread',
    colorKey: 'accent',
    renderIcon: (c, s = 16) => <PinIcon size={s} color={c} />,
  },
  {
    value: 'snooze',
    label: 'Snooze',
    description: 'Hide until later',
    colorKey: 'warning',
    renderIcon: (c, s = 16) => <Clock size={s} color={c} />,
  },
];

const NONE_META: SwipeActionMeta = {
  value: 'none',
  label: 'None',
  description: 'No action',
  colorKey: 'muted',
  renderIcon: (c, s = 16) => <XCircle size={s} color={c} />,
};

export function swipeActionColor(c: ThemeColors, value: SwipeActionValue): string {
  return c[metaFor(value).colorKey];
}

function metaFor(value: SwipeActionValue): SwipeActionMeta {
  return SWIPE_ACTION_OPTIONS.find((opt) => opt.value === value) || NONE_META;
}

export function getSwipeActionLabel(value: string | SwipeActionValue[]): string {
  if (Array.isArray(value)) {
    return value.length ? value.map((v) => metaFor(v).label).join(', ') : NONE_META.label;
  }
  return metaFor(value as SwipeActionValue).label;
}

const settingValue: Record<ThreadAction, SwipeActionValue> = {
  toggleRead: 'mark_read', toggleFlag: 'star', togglePin: 'pin', snooze: 'snooze', archive: 'archive', trash: 'trash',
};

export function normalizeSwipePrefs(raw: unknown): SwipePrefs {
  const { left, right } = resolveSwipePrefs(raw);
  return { left: left.map((a) => settingValue[a]), right: right.map((a) => settingValue[a]) };
}

/** Server prefs (`swipeActions`) win; otherwise the cached prefs, then the local ThreadCard mirror. */
export async function loadSwipePrefs(remote?: Prefs | null): Promise<SwipePrefs> {
  try {
    const source = remote ?? (await readCachedPrefs());
    if (source?.swipeActions) return normalizeSwipePrefs(source.swipeActions);
    const raw = await storage.getItem(SWIPE_PREFS_STORAGE_KEY);
    return raw ? normalizeSwipePrefs(JSON.parse(raw)) : DEFAULT_SWIPE_PREFS;
  } catch {
    return DEFAULT_SWIPE_PREFS;
  }
}

/** Writes the local mirror ThreadCard reads, then PUTs `swipeActions` to /v1/prefs. */
export async function persistSwipePrefs(next: SwipePrefs): Promise<void> {
  await storage.setItem(SWIPE_PREFS_STORAGE_KEY, JSON.stringify(next));
  await savePrefs({ swipeActions: { left: [...next.left], right: [...next.right] } });
}

export interface SwipeSettingsModalProps {
  visible: boolean;
  initialPrefs: SwipePrefs;
  onClose: () => void;
  onSave: (prefs: SwipePrefs) => void;
}

export function SwipeSettingsModal({ visible, initialPrefs, onClose, onSave }: SwipeSettingsModalProps): React.ReactNode {
  const insets = useSafeAreaInsets();
  const styles = useStyles();
  const { colors } = useTheme();
  const [prefs, setPrefs] = useState<SwipePrefs>(initialPrefs);
  const [pickerSide, setPickerSide] = useState<SwipeSide | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const pendingSave = useRef(Promise.resolve());

  useEffect(() => {
    if (visible) {
      setPrefs(initialPrefs);
      setPickerSide(null);
      setSaveError(null);
    }
  }, [visible, initialPrefs]);

  const commit = async (next: SwipePrefs) => {
    setPrefs(next);
    onSave(next);
    setSaveError(null);
    setSaving(true);
    // A fast add/reorder must not let an older PUT replace the newer pair.
    const write = pendingSave.current.catch(() => undefined).then(() => persistSwipePrefs(next));
    pendingSave.current = write;
    try {
      await write;
    } catch (err) {
      if (pendingSave.current === write) {
        setSaveError(`Saved on this device only. ${errorText(err, 'Could not sync to your account.')}`);
      }
    } finally {
      if (pendingSave.current === write) setSaving(false);
    }
  };

  const addAction = (side: SwipeSide, value: SwipeActionValue) => {
    Haptics.selectionAsync();
    setPickerSide(null);
    if (prefs[side].includes(value) || prefs[side].length >= MAX_ACTIONS_PER_SIDE) return;
    commit({ ...prefs, [side]: [...prefs[side], value] });
  };

  const removeAction = (side: SwipeSide, value: SwipeActionValue) => {
    Haptics.selectionAsync();
    commit({ ...prefs, [side]: prefs[side].filter((v) => v !== value) });
  };

  const swapOrder = (side: SwipeSide) => {
    if (prefs[side].length < 2) return;
    Haptics.selectionAsync();
    commit({ ...prefs, [side]: [prefs[side][1], prefs[side][0]] });
  };

  const renderSide = (side: SwipeSide, title: string, hint: string) => {
    const list = prefs[side];
    const available = SWIPE_ACTION_OPTIONS.filter((opt) => !list.includes(opt.value));
    const canAdd = list.length < MAX_ACTIONS_PER_SIDE && available.length > 0;
    return (
      <View style={styles.group}>
        <Text style={styles.groupTitle} accessibilityRole="header">
          {title}
        </Text>
        <Text style={styles.groupHint}>{hint}</Text>

        <View style={styles.card}>
          {list.length === 0 ? (
            <View style={styles.actionRow}>
              <Text style={styles.emptyText}>No action. Swiping does nothing.</Text>
            </View>
          ) : (
            list.map((value, idx) => {
              const meta = metaFor(value);
              const tint = colors[meta.colorKey];
              return (
                <View key={`${side}-${value}`} style={[styles.actionRow, styles.rowDivider]}>
                  <View style={[styles.actionTile, { backgroundColor: tint }]}>
                    {meta.renderIcon(colors.onBrand, 15)}
                  </View>
                  <View style={styles.actionTextWrap}>
                    <Text style={styles.actionTitle}>{meta.label}</Text>
                    <Text style={styles.actionSubtitle}>{idx === 0 ? 'Short swipe' : 'Long swipe'}</Text>
                  </View>
                  {list.length > 1 && idx === 1 ? (
                    <TouchableOpacity
                      onPress={() => swapOrder(side)}
                      style={styles.iconButton}
                      accessibilityRole="button"
                      accessibilityLabel={`Make ${meta.label} the short swipe`}
                    >
                      <ChevronDown size={16} color={colors.muted} style={{ transform: [{ rotate: '180deg' }] }} />
                    </TouchableOpacity>
                  ) : null}
                  <TouchableOpacity
                    onPress={() => removeAction(side, value)}
                    style={styles.iconButton}
                    accessibilityRole="button"
                    accessibilityLabel={`Remove ${meta.label}`}
                  >
                    <X size={16} color={colors.muted} />
                  </TouchableOpacity>
                </View>
              );
            })
          )}

          {canAdd ? (
            <TouchableOpacity
              style={styles.actionRow}
              onPress={() => {
                Haptics.selectionAsync();
                setPickerSide(pickerSide === side ? null : side);
              }}
              accessibilityRole="button"
              accessibilityLabel={`Add ${title.toLowerCase()} action`}
            >
              <View style={styles.addTile}>
                <Plus size={15} color={colors.accent} />
              </View>
              <Text style={styles.addText}>Add action</Text>
            </TouchableOpacity>
          ) : null}
        </View>

        {pickerSide === side ? (
          <View style={[styles.card, styles.pickerCard]}>
            {available.map((opt, idx) => (
              <TouchableOpacity
                key={`${side}-pick-${opt.value}`}
                style={[styles.actionRow, idx < available.length - 1 && styles.rowDivider]}
                onPress={() => addAction(side, opt.value)}
                accessibilityRole="button"
              >
                <View style={styles.optionIcon}>{opt.renderIcon(colors[opt.colorKey], 16)}</View>
                <View style={styles.actionTextWrap}>
                  <Text style={styles.actionTitle}>{opt.label}</Text>
                  <Text style={styles.actionSubtitle}>{opt.description}</Text>
                </View>
              </TouchableOpacity>
            ))}
          </View>
        ) : null}
      </View>
    );
  };

  const leftFirst = prefs.left[0] ?? 'none';
  const rightFirst = prefs.right[0] ?? 'none';

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={[styles.container, { paddingTop: insets.top > 20 ? 0 : insets.top }]}>
        <SheetHeader title="Swipe actions" onClose={onClose} actionLabel="Done" onAction={onClose} actionBusy={saving} />
        <ScrollView
          contentContainerStyle={[styles.scrollContent, { paddingBottom: insets.bottom + 32 }]}
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.previewRow} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
            <View style={[styles.previewTile, { backgroundColor: swipeActionColor(colors, rightFirst) }]}>
              {metaFor(rightFirst).renderIcon(colors.onBrand, 16)}
            </View>
            <View style={styles.previewBody}>
              <View style={styles.previewLineShort} />
              <View style={styles.previewLineLong} />
            </View>
            <View style={[styles.previewTile, { backgroundColor: swipeActionColor(colors, leftFirst) }]}>
              {metaFor(leftFirst).renderIcon(colors.onBrand, 16)}
            </View>
          </View>

          {saveError ? <Text style={styles.errorText}>{saveError}</Text> : null}

          {renderSide('right', 'Swipe right', 'Drag a message from left to right.')}
          {renderSide('left', 'Swipe left', 'Drag a message from right to left.')}
        </ScrollView>
      </View>
    </Modal>
  );
}

const useStyles = makeStyles((c) => ({
  container: {
    flex: 1,
    backgroundColor: c.background,
  },
  scrollContent: {
    padding: spacing.base,
    gap: spacing.xl,
  },
  previewRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
    backgroundColor: c.surface,
    borderRadius: radii.lg,
    overflow: 'hidden',
    minHeight: 64,
  },
  previewTile: {
    width: 56,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewBody: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    gap: spacing.xs,
  },
  previewLineShort: {
    width: '40%',
    height: 8,
    borderRadius: radii.xs,
    backgroundColor: c.surfaceActive,
  },
  previewLineLong: {
    width: '85%',
    height: 8,
    borderRadius: radii.xs,
    backgroundColor: c.surfaceHover,
  },
  group: {
    gap: spacing.xs,
  },
  groupTitle: {
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.semibold,
    color: c.text,
    paddingHorizontal: spacing.xs,
  },
  groupHint: {
    fontSize: typography.fontSizes.xs,
    color: c.muted,
    paddingHorizontal: spacing.xs,
    marginBottom: spacing.xs,
  },
  card: {
    backgroundColor: c.surface,
    borderRadius: radii.lg,
    overflow: 'hidden',
  },
  pickerCard: {
    marginTop: spacing.sm,
    borderWidth: 1,
    borderColor: c.border,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.md,
    gap: spacing.md,
    minHeight: 52,
  },
  rowDivider: {
    borderBottomWidth: 1,
    borderBottomColor: c.borderSubtle,
  },
  actionTile: {
    width: 28,
    height: 28,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addTile: {
    width: 28,
    height: 28,
    borderRadius: radii.md,
    backgroundColor: c.accentSubtle,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionIcon: {
    width: 28,
    alignItems: 'center',
  },
  actionTextWrap: {
    flex: 1,
  },
  actionTitle: {
    fontSize: typography.fontSizes.base,
    color: c.text,
  },
  actionSubtitle: {
    fontSize: typography.fontSizes.xs,
    color: c.muted,
    marginTop: 1,
  },
  addText: {
    fontSize: typography.fontSizes.base,
    color: c.accent,
    fontWeight: typography.fontWeights.medium,
  },
  emptyText: {
    fontSize: typography.fontSizes.sm,
    color: c.muted,
  },
  iconButton: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    marginVertical: -spacing.sm,
    marginRight: -spacing.sm,
  },
  errorText: {
    fontSize: typography.fontSizes.xs,
    color: c.danger,
    paddingHorizontal: spacing.xs,
  },
}));
