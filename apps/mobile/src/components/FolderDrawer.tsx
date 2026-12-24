import React, { useEffect, useMemo, useRef } from 'react';
import { Modal, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Archive,
  Clock,
  Inbox,
  Mail,
  Send,
  Trash2,
  AlertTriangle,
  Users,
  FileText,
  Tag,
  Filter,
  Settings,
  X,
} from 'lucide-react-native';
import { makeStyles, ThemeColors, useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { Account, Folder } from '../types';
import { avatarColor, initialsFor, rn } from '../lib/mail-utils';
import type { MailLabel, MailView } from '../lib/api-mail';

export interface FolderDrawerProps {
  visible: boolean;
  accounts: Account[];
  activeAccountId: string | null;
  activeFolder: Folder;
  unreadCounts?: Partial<Record<Folder, number>>;
  onSelectAccount: (account: Account) => void;
  onSelectFolder: (folder: Folder) => void;
  onOpenContacts?: () => void;
  onOpenTemplates?: () => void;
  /** Opens the Settings screen (the Settings tab is hidden from the tab bar). */
  onOpenSettings?: () => void;
  onClose: () => void;
  /** Labels from GET /v1/labels. */
  labels?: MailLabel[];
  /** Saved views from GET /v1/views. */
  views?: MailView[];
  activeLabelId?: string | null;
  activeViewId?: string | null;
  onSelectLabel?: (label: MailLabel) => void;
  onSelectView?: (view: MailView) => void;
  /** Inline error when labels/views could not be loaded. */
  listsError?: string | null;
  onRetryLists?: () => void;
}

const MIN_TOUCH_TARGET = 44;

const FOLDER_ORDER: ReadonlyArray<Folder> = [
  'INBOX',
  'SENT',
  'DRAFTS',
  'SNOOZED',
  'SCHEDULED',
  'ARCHIVE',
  'SPAM',
  'TRASH',
];

const FOLDER_META: Record<Folder, { label: string; Icon: any }> = {
  INBOX: { label: 'Inbox', Icon: Inbox },
  SENT: { label: 'Sent', Icon: Send },
  DRAFTS: { label: 'Drafts', Icon: Mail },
  SNOOZED: { label: 'Snoozed', Icon: Clock },
  SCHEDULED: { label: 'Scheduled', Icon: Clock },
  ARCHIVE: { label: 'Archive', Icon: Archive },
  SPAM: { label: 'Spam', Icon: AlertTriangle },
  TRASH: { label: 'Trash', Icon: Trash2 },
};

const PROVIDER_LABELS: Record<string, string> = {
  QUANT_MOX: 'Quant Mox',
  GMAIL: 'Gmail',
  GMAIL_OAUTH: 'Gmail',
  OUTLOOK: 'Outlook',
  OUTLOOK_GRAPH: 'Outlook',
  CUSTOM_IMAP: 'Custom IMAP',
  IMAP: 'IMAP',
  CUSTOM: 'Custom',
};

function statusTone(status: string, colors: ThemeColors): string {
  if (status === 'ERROR' || status === 'SYNC_ERROR' || status === 'NEEDS_REAUTH') return colors.danger;
  if (status === 'PAUSED' || status === 'DISCONNECTED') return colors.muted;
  return colors.success;
}

export function FolderDrawer({
  visible,
  accounts,
  activeAccountId,
  activeFolder,
  unreadCounts,
  onSelectAccount,
  onSelectFolder,
  onOpenContacts,
  onOpenTemplates,
  onOpenSettings,
  onClose,
  labels = [],
  views = [],
  activeLabelId = null,
  activeViewId = null,
  onSelectLabel,
  onSelectView,
  listsError = null,
  onRetryLists,
}: FolderDrawerProps): React.ReactNode {
  const { colors } = useTheme();
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const translateX = useRef(new rn.Animated.Value(0)).current;
  const width = useMemo(() => Math.min(320, rn.Dimensions.get('window').width * 0.84), []);

  useEffect(() => {
    if (!visible) return;
    translateX.setValue(-width);
    rn.Animated.timing(translateX, {
      toValue: 0,
      duration: 220,
      easing: rn.Easing.out(rn.Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [visible, width, translateX]);

  const close = () => {
    rn.Animated.timing(translateX, {
      toValue: -width,
      duration: 170,
      easing: rn.Easing.in(rn.Easing.cubic),
      useNativeDriver: true,
    }).start(() => onClose());
  };

  const activeAccount = accounts.find((account) => account.accountId === activeAccountId) ?? null;
  const primaryAccount = accounts.find((account) => account.provider === 'QUANT_MOX') ?? null;
  const connectedAccounts = accounts.filter((account) => account.accountId !== primaryAccount?.accountId);

  const openSettings = () => {
    onClose();
    onOpenSettings?.();
  };

  const renderAccountRow = (account: Account, isPrimary: boolean) => {
    const active = account.accountId === activeAccountId;
    return (
      <TouchableOpacity
        key={account.accountId}
        activeOpacity={0.8}
        onPress={() => onSelectAccount(account)}
        onLongPress={onOpenSettings ? openSettings : undefined}
        accessibilityRole="button"
        accessibilityState={{ selected: active }}
        accessibilityLabel={`Switch to ${account.email}`}
        accessibilityHint={onOpenSettings ? 'Long press to open Settings' : undefined}
        style={[styles.accountRow, active && styles.accountRowActive]}
      >
        <View style={[styles.avatar, { backgroundColor: avatarColor(account.email) }]}>
          <Text style={styles.avatarText}>{initialsFor(account.displayName || account.email)}</Text>
        </View>
        <View style={styles.accountText}>
          <View style={styles.accountNameRow}>
            <Text style={styles.accountName} numberOfLines={1}>
              {account.displayName || account.email}
            </Text>
            {isPrimary ? (
              <View style={styles.primaryBadge}>
                <Text style={styles.primaryBadgeText}>PRIMARY</Text>
              </View>
            ) : null}
          </View>
          <Text style={styles.accountEmail} numberOfLines={1}>
            {account.email}
          </Text>
          <Text style={styles.provider} numberOfLines={1}>
            {PROVIDER_LABELS[account.provider] ?? account.provider}
          </Text>
        </View>
        <View style={[styles.statusDot, { backgroundColor: statusTone(account.status, colors) }]} />
      </TouchableOpacity>
    );
  };

  return (
    <Modal visible={visible} transparent animationType="none" onRequestClose={close}>
      <View style={styles.overlay}>
        <TouchableOpacity
          style={styles.backdrop}
          activeOpacity={1}
          accessible={false}
          importantForAccessibility="no"
          onPress={close}
        />
        <rn.Animated.View
          accessibilityViewIsModal
          onAccessibilityEscape={close}
          style={[
            styles.drawer,
            {
              width,
              paddingTop: insets.top + spacing.md,
              paddingLeft: insets.left,
              paddingBottom: insets.bottom,
              transform: [{ translateX }],
            },
          ]}
        >
          <View style={styles.brandRow}>
            <Text style={styles.brand} accessibilityRole="header">
              QUANTMAIL
            </Text>
            <View style={styles.brandActions}>
              {onOpenSettings ? (
                <TouchableOpacity
                  style={styles.brandButton}
                  onPress={openSettings}
                  accessibilityRole="button"
                  accessibilityLabel="Settings"
                >
                  <Settings size={20} color={colors.textSecondary} />
                </TouchableOpacity>
              ) : null}
              <TouchableOpacity
                style={styles.brandButton}
                onPress={close}
                accessibilityRole="button"
                accessibilityLabel="Close drawer"
              >
                <X size={22} color={colors.textSecondary} />
              </TouchableOpacity>
            </View>
          </View>

          <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
            {accounts.length === 0 ? (
              <>
                <Text style={styles.sectionLabel}>ACCOUNTS</Text>
                <Text style={styles.empty}>No connected accounts yet.</Text>
              </>
            ) : (
              <>
                {primaryAccount ? (
                  <>
                    <Text style={styles.sectionLabel}>PRIMARY ACCOUNT</Text>
                    {renderAccountRow(primaryAccount, true)}
                  </>
                ) : null}
                <Text style={styles.sectionLabel}>CONNECTED ACCOUNTS</Text>
                {connectedAccounts.length === 0 ? (
                  <Text style={styles.empty}>No external accounts connected.</Text>
                ) : (
                  connectedAccounts.map((account) => renderAccountRow(account, false))
                )}
              </>
            )}

            <View style={styles.divider} />
            <Text style={styles.sectionLabel}>FOLDERS</Text>

            {FOLDER_ORDER.map((folder) => {
              const meta = FOLDER_META[folder];
              const active = folder === activeFolder && !activeLabelId && !activeViewId;
              const count = unreadCounts?.[folder] ?? 0;
              const Icon = meta.Icon;
              return (
                <TouchableOpacity
                  key={folder}
                  activeOpacity={0.8}
                  onPress={() => onSelectFolder(folder)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={meta.label}
                  style={[styles.folderRow, active && styles.folderRowActive]}
                >
                  <View style={[styles.folderIcon, active && styles.folderIconActive]}>
                    <Icon size={17} color={active ? colors.brand : colors.textSecondary} />
                  </View>
                  <Text style={[styles.folderLabel, active && styles.folderLabelActive]}>{meta.label}</Text>
                  {count > 0 ? (
                    <View style={styles.countPill}>
                      <Text style={styles.countText}>{count > 99 ? '99+' : count}</Text>
                    </View>
                  ) : null}
                </TouchableOpacity>
              );
            })}

            {onSelectView && views.length > 0 ? (
              <>
                <View style={styles.divider} />
                <Text style={styles.sectionLabel}>VIEWS</Text>
                {views.map((view) => {
                  const active = view.id === activeViewId;
                  return (
                    <TouchableOpacity
                      key={`view-${view.id}`}
                      activeOpacity={0.8}
                      onPress={() => onSelectView(view)}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      accessibilityLabel={`${view.name} view`}
                      style={[styles.folderRow, active && styles.folderRowActive]}
                    >
                      <View style={[styles.folderIcon, active && styles.folderIconActive]}>
                        {view.icon ? (
                          <Text style={styles.emojiIcon}>{view.icon}</Text>
                        ) : (
                          <Filter size={17} color={active ? colors.accent : colors.textSecondary} />
                        )}
                      </View>
                      <Text
                        style={[styles.folderLabel, active && styles.folderLabelActive]}
                        numberOfLines={1}
                      >
                        {view.name}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </>
            ) : null}

            {onSelectLabel ? (
              <>
                <View style={styles.divider} />
                <Text style={styles.sectionLabel}>LABELS</Text>
                {labels.length === 0 && !listsError ? (
                  <Text style={styles.empty}>No labels yet. Add one from a conversation.</Text>
                ) : null}
                {labels.map((label) => {
                  const active = label.id === activeLabelId;
                  return (
                    <TouchableOpacity
                      key={`label-${label.id}`}
                      activeOpacity={0.8}
                      onPress={() => onSelectLabel(label)}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      accessibilityLabel={`${label.name} label`}
                      style={[styles.folderRow, active && styles.folderRowActive]}
                    >
                      <View style={[styles.folderIcon, active && styles.folderIconActive]}>
                        <Tag size={16} color={label.color || colors.textSecondary} />
                      </View>
                      <Text
                        style={[styles.folderLabel, active && styles.folderLabelActive]}
                        numberOfLines={1}
                      >
                        {label.name}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </>
            ) : null}

            {listsError ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>{listsError}</Text>
                {onRetryLists ? (
                  <TouchableOpacity
                    style={styles.retryButton}
                    onPress={onRetryLists}
                    accessibilityRole="button"
                    accessibilityLabel="Retry loading labels and views"
                  >
                    <Text style={styles.retry}>Retry</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            ) : null}

            {(onOpenContacts || onOpenTemplates) ? (
              <>
                <View style={styles.divider} />
                <Text style={styles.sectionLabel}>WORKSPACE</Text>
                {onOpenContacts ? (
                  <TouchableOpacity
                    activeOpacity={0.8}
                    onPress={() => {
                      onClose();
                      onOpenContacts();
                    }}
                    accessibilityRole="button"
                    accessibilityLabel="Contacts"
                    style={styles.folderRow}
                  >
                    <View style={styles.folderIcon}>
                      <Users size={17} color={colors.accent} />
                    </View>
                    <Text style={styles.folderLabel}>Contacts</Text>
                  </TouchableOpacity>
                ) : null}
                {onOpenTemplates ? (
                  <TouchableOpacity
                    activeOpacity={0.8}
                    onPress={() => {
                      onClose();
                      onOpenTemplates();
                    }}
                    accessibilityRole="button"
                    accessibilityLabel="Templates"
                    style={styles.folderRow}
                  >
                    <View style={styles.folderIcon}>
                      <FileText size={17} color={colors.secondaryAccent} />
                    </View>
                    <Text style={styles.folderLabel}>Templates</Text>
                  </TouchableOpacity>
                ) : null}
              </>
            ) : null}
          </ScrollView>

          {onOpenSettings ? (
            <TouchableOpacity
              style={styles.footer}
              activeOpacity={0.8}
              onPress={openSettings}
              accessibilityRole="button"
              accessibilityLabel={`Account and settings${activeAccount ? ` for ${activeAccount.email}` : ''}`}
            >
              <View style={styles.footerRow}>
                <View
                  style={[
                    styles.avatar,
                    { backgroundColor: avatarColor(activeAccount?.email ?? 'QuantMail') },
                  ]}
                >
                  <Text style={styles.avatarText}>
                    {initialsFor(activeAccount?.displayName || activeAccount?.email || 'QM')}
                  </Text>
                </View>
                <View style={styles.accountText}>
                  <Text style={styles.footerLabel} numberOfLines={1}>
                    {activeAccount ? activeAccount.email : 'No account selected'}
                  </Text>
                  <Text style={styles.footerMeta}>Account and settings</Text>
                </View>
                <Settings size={18} color={colors.textSecondary} />
              </View>
            </TouchableOpacity>
          ) : (
            <View style={styles.footer}>
              <Text style={styles.footerLabel} numberOfLines={1}>
                {activeAccount ? activeAccount.email : 'No account selected'}
              </Text>
              <Text style={styles.footerMeta}>QuantMail</Text>
            </View>
          )}
        </rn.Animated.View>
      </View>
    </Modal>
  );
}

const useStyles = makeStyles((colors) => ({
  overlay: {
    flex: 1,
    flexDirection: 'row',
    backgroundColor: colors.overlay,
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  drawer: {
    height: '100%',
    backgroundColor: colors.background,
    borderRightWidth: 1,
    borderRightColor: colors.border,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.base,
    paddingBottom: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  brand: {
    flexShrink: 1,
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.heavy,
    letterSpacing: typography.letterSpacing.wider,
  },
  brandActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.base,
  },
  brandButton: {
    width: MIN_TOUCH_TARGET,
    height: MIN_TOUCH_TARGET,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
  },
  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  scroll: {
    paddingHorizontal: spacing.sm,
    paddingTop: spacing.md,
    paddingBottom: spacing.xl,
    gap: spacing.xxs,
  },
  sectionLabel: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.bold,
    letterSpacing: typography.letterSpacing.wider,
    paddingHorizontal: spacing.sm,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xs,
  },
  empty: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    paddingHorizontal: spacing.sm,
  },
  accountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    borderRadius: radii.md,
  },
  accountRowActive: {
    backgroundColor: colors.surface,
  },
  avatar: {
    width: 34,
    height: 34,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    color: colors.textInverse,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.heavy,
  },
  accountText: {
    flex: 1,
  },
  accountNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  accountName: {
    flexShrink: 1,
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  primaryBadge: {
    paddingHorizontal: spacing.xs,
    paddingVertical: 1,
    borderRadius: radii.full,
    backgroundColor: colors.accentSubtle,
  },
  primaryBadgeText: {
    color: colors.accent,
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.bold,
    letterSpacing: typography.letterSpacing.wide,
  },
  accountEmail: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.xs,
  },
  provider: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
    letterSpacing: typography.letterSpacing.wide,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: radii.full,
  },
  divider: {
    height: 1,
    backgroundColor: colors.borderSubtle,
    marginVertical: spacing.sm,
    marginHorizontal: spacing.sm,
  },
  folderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    borderRadius: radii.md,
    borderLeftWidth: 2,
    borderLeftColor: 'transparent',
  },
  folderRowActive: {
    backgroundColor: colors.brandSubtle,
    borderLeftColor: colors.brand,
  },
  folderIcon: {
    width: 30,
    height: 30,
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
  },
  folderIconActive: {
    backgroundColor: colors.accentSubtle,
  },
  folderLabel: {
    flex: 1,
    color: colors.textSecondary,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.medium,
  },
  folderLabelActive: {
    color: colors.accent,
    fontWeight: typography.fontWeights.semibold,
  },
  countPill: {
    minWidth: 22,
    paddingHorizontal: spacing.xs,
    paddingVertical: 2,
    borderRadius: radii.full,
    backgroundColor: colors.accent,
    alignItems: 'center',
  },
  countText: {
    color: colors.textInverse,
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.bold,
  },
  footer: {
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.md,
  },
  footerLabel: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.xs,
  },
  footerMeta: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
    letterSpacing: typography.letterSpacing.wide,
    marginTop: 2,
  },
  emojiIcon: {
    fontSize: typography.fontSizes.base,
  },
  errorBox: {
    marginTop: spacing.sm,
    marginHorizontal: spacing.sm,
    padding: spacing.sm,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.danger,
    gap: spacing.xs,
  },
  errorText: {
    color: colors.danger,
    fontSize: typography.fontSizes.xs,
  },
  retryButton: {
    minWidth: MIN_TOUCH_TARGET,
    minHeight: MIN_TOUCH_TARGET,
    justifyContent: 'center',
    alignSelf: 'flex-start',
  },
  retry: {
    color: colors.accent,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
}));

