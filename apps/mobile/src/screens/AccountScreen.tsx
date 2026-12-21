/**
 * QuantMail Mobile - Connected accounts
 * Lists the user's mailboxes from GET /v1/accounts. Supports switching the active mailbox,
 * syncing, connecting another address (AddAccountModal) and disconnecting. Every action calls
 * the real API and shows failures inline.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, RefreshControl, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AlertTriangle, Check, Plus, RefreshCw, Trash2 } from 'lucide-react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { Account, AccountProvider } from '../types';
import { storage } from '../lib/storage';
import { clearOfflineCache } from '../lib/offline-cache';
import { avatarColor, initialsFor } from '../lib/mail-utils';
import { disconnectAccount, errorText, listAccounts, resumeAccount, syncAccount } from '../lib/api-settings';
import { InlineState, SettingsSection, SheetHeader } from '../components/settings/SettingsPrimitives';
import { DisconnectModal } from '../components/settings/DisconnectModal';
import { AddAccountModal } from '../components/settings/AddAccountModal';

/** UI grouping of backend providers. */
export type UiProviderType = 'QUANTMAIL' | 'GMAIL' | 'OUTLOOK' | 'IMAP';

export function toUiProvider(provider: AccountProvider): UiProviderType {
  if (provider === 'GMAIL') return 'GMAIL';
  if (provider === 'OUTLOOK') return 'OUTLOOK';
  if (provider === 'IMAP' || provider === 'CUSTOM') return 'IMAP';
  return 'QUANTMAIL';
}

const PROVIDER_NAMES: Record<UiProviderType, string> = {
  QUANTMAIL: 'QuantMail',
  GMAIL: 'Gmail',
  OUTLOOK: 'Outlook',
  IMAP: 'IMAP',
};

export interface AccountScreenProps {
  onClose?: () => void;
  onAccountChanged?: (account: Account | null) => void;
  initialOpenConnect?: boolean;
}

type RowNotice = { accountId: string; kind: 'ok' | 'error'; message: string };

export const AccountScreen: React.FC<AccountScreenProps> = ({
  onClose,
  onAccountChanged,
  initialOpenConnect = false,
}) => {
  const insets = useSafeAreaInsets();
  const styles = useStyles();
  const { colors } = useTheme();

  const [accounts, setAccounts] = useState<Account[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<RowNotice | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [connectOpen, setConnectOpen] = useState(initialOpenConnect);
  const [disconnectTarget, setDisconnectTarget] = useState<Account | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);

  const showNotice = (next: RowNotice) => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    setNotice(next);
    if (next.kind === 'ok') noticeTimer.current = setTimeout(() => setNotice(null), 2500);
  };

  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    },
    []
  );

  const load = useCallback(async (isRefresh: boolean) => {
    if (isRefresh) setRefreshing(true);
    setLoadError(null);
    const storedActive = await storage.getActiveAccountId();
    setActiveId(storedActive);
    try {
      const list = await listAccounts();
      setAccounts(list);
      await storage.saveAccounts(list);
      if (!list.some((a) => a.accountId === storedActive)) {
        const fallback = list[0]?.accountId ?? null;
        await storage.setActiveAccountId(fallback);
        setActiveId(fallback);
      }
    } catch (err) {
      setAccounts(await storage.getAccounts());
      setLoadError(errorText(err, 'Could not load your accounts.'));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    load(false);
  }, [load]);

  const replaceAccount = (updated: Account) =>
    setAccounts((prev) => prev.map((a) => (a.accountId === updated.accountId ? { ...a, ...updated } : a)));

  const makeActive = async (account: Account) => {
    if (busyId || account.accountId === activeId) return;
    setBusyId(account.accountId);
    try {
      await storage.setActiveAccountId(account.accountId);
      setActiveId(account.accountId);
      onAccountChanged?.(account);
      try {
        const resumed = await resumeAccount(account.accountId);
        if (resumed) replaceAccount(resumed);
        showNotice({ accountId: account.accountId, kind: 'ok', message: `Switched to ${account.email}` });
      } catch (err) {
        showNotice({
          accountId: account.accountId,
          kind: 'error',
          message: `Switched, but sync could not resume: ${errorText(err)}`,
        });
      }
    } catch (err) {
      showNotice({ accountId: account.accountId, kind: 'error', message: errorText(err, 'Could not switch.') });
    } finally {
      setBusyId(null);
    }
  };

  const runSync = async (account: Account) => {
    if (busyId) return;
    setBusyId(account.accountId);
    try {
      const res = await syncAccount(account.accountId);
      const problems = res?.errors?.filter(Boolean) ?? [];
      if (problems.length > 0) {
        showNotice({ accountId: account.accountId, kind: 'error', message: problems.join(' · ') });
      } else {
        const count = typeof res?.syncedCount === 'number' ? res.syncedCount : null;
        showNotice({
          accountId: account.accountId,
          kind: 'ok',
          message: count === null ? 'Sync finished' : `Synced ${count} ${count === 1 ? 'message' : 'messages'}`,
        });
      }
      load(false);
    } catch (err) {
      showNotice({ accountId: account.accountId, kind: 'error', message: errorText(err, 'Sync failed.') });
    } finally {
      setBusyId(null);
    }
  };

  const confirmDisconnect = async () => {
    if (!disconnectTarget) return;
    setDisconnecting(true);
    setDisconnectError(null);
    try {
      await disconnectAccount(disconnectTarget.accountId);
      await clearOfflineCache(disconnectTarget.accountId).catch(() => undefined);
      const remaining = accounts.filter((a) => a.accountId !== disconnectTarget.accountId);
      setAccounts(remaining);
      await storage.saveAccounts(remaining);
      if (disconnectTarget.accountId === activeId) {
        const next = remaining[0] ?? null;
        await storage.setActiveAccountId(next?.accountId ?? null);
        setActiveId(next?.accountId ?? null);
        onAccountChanged?.(next);
      }
      setDisconnectTarget(null);
    } catch (err) {
      setDisconnectError(errorText(err, 'Could not disconnect this address.'));
    } finally {
      setDisconnecting(false);
    }
  };

  const handleConnected = (account: Account) => {
    setConnectOpen(false);
    setAccounts((prev) => [account, ...prev.filter((a) => a.accountId !== account.accountId)]);
    setActiveId(account.accountId);
    onAccountChanged?.(account);
    showNotice({ accountId: account.accountId, kind: 'ok', message: `Connected ${account.email}` });
    load(false);
  };

  const statusText = (account: Account): string | null => {
    if (account.status === 'ERROR') return 'Needs attention';
    if (account.status === 'PAUSED') return 'Paused';
    if (account.status === 'SYNCING') return 'Syncing';
    return null;
  };

  const primaryAccount = accounts.find((a) => a.provider === 'QUANT_MOX') ?? null;
  const connectedAccounts = accounts.filter((a) => a.accountId !== primaryAccount?.accountId);

  const renderAccountRow = (account: Account, index: number, total: number, isPrimary: boolean) => {
    const isActive = account.accountId === activeId;
    const busy = busyId === account.accountId;
    const status = statusText(account);
    const rowNotice = notice?.accountId === account.accountId ? notice : null;
    return (
      <View key={account.accountId} style={[styles.row, index === total - 1 ? null : styles.rowDivider]}>
        <TouchableOpacity
          style={styles.rowMain}
          onPress={() => makeActive(account)}
          disabled={busyId !== null}
          accessibilityRole="button"
          accessibilityLabel={`${account.email}${isActive ? ', active' : ''}`}
          accessibilityHint={isActive ? undefined : 'Makes this the active mailbox'}
        >
          <View style={[styles.avatar, { backgroundColor: avatarColor(account.email) }]}>
            <Text style={styles.avatarText}>{initialsFor(account.displayName || account.email)}</Text>
          </View>
          <View style={styles.rowText}>
            <View style={styles.emailRow}>
              <Text style={styles.email} numberOfLines={1}>
                {account.email}
              </Text>
              {isPrimary ? (
                <View style={styles.primaryBadge}>
                  <Text style={styles.primaryBadgeText}>PRIMARY</Text>
                </View>
              ) : null}
            </View>
            <View style={styles.metaLine}>
              <Text style={styles.meta}>{PROVIDER_NAMES[toUiProvider(account.provider)]}</Text>
              {status ? (
                <View style={styles.statusPill}>
                  {account.status === 'ERROR' ? <AlertTriangle size={11} color={colors.warning} /> : null}
                  <Text style={styles.statusText}>{status}</Text>
                </View>
              ) : null}
            </View>
          </View>
          {busy ? (
            <ActivityIndicator size="small" color={colors.muted} />
          ) : isActive ? (
            <Check size={18} color={colors.accent} />
          ) : null}
        </TouchableOpacity>

        <View style={styles.actions}>
          <TouchableOpacity
            style={styles.actionButton}
            onPress={() => runSync(account)}
            disabled={busyId !== null}
            accessibilityRole="button"
            accessibilityLabel={`Sync ${account.email}`}
          >
            <RefreshCw size={14} color={colors.textSecondary} />
            <Text style={styles.actionText}>Sync</Text>
          </TouchableOpacity>
          {!isPrimary ? (
            <TouchableOpacity
              style={styles.actionButton}
              onPress={() => {
                setDisconnectError(null);
                setDisconnectTarget(account);
              }}
              disabled={busyId !== null}
              accessibilityRole="button"
              accessibilityLabel={`Disconnect ${account.email}`}
            >
              <Trash2 size={14} color={colors.danger} />
              <Text style={[styles.actionText, { color: colors.danger }]}>Disconnect</Text>
            </TouchableOpacity>
          ) : null}
        </View>

        {rowNotice ? (
          rowNotice.kind === 'error' ? (
            <InlineState error={rowNotice.message} />
          ) : (
            <Text style={styles.noticeOk}>{rowNotice.message}</Text>
          )
        ) : null}
      </View>
    );
  };

  return (
    <View style={[styles.container, { paddingTop: Platform.OS === 'android' ? insets.top : 0 }]}>
      <SheetHeader
        title="Accounts"
        onClose={() => onClose?.()}
        actionLabel="Add"
        onAction={() => setConnectOpen(true)}
      />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xxl }]}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => load(true)} tintColor={colors.muted} />}
      >
        {loadError ? (
          <View style={styles.block}>
            <InlineState error={loadError} onRetry={() => load(true)} />
          </View>
        ) : null}

        {loading && accounts.length === 0 ? (
          <InlineState loading />
        ) : accounts.length === 0 ? (
          <InlineState empty="No mailboxes connected. Add Gmail, Outlook or any IMAP address." />
        ) : (
          <>
            {primaryAccount ? (
              <SettingsSection title="Primary account">
                {renderAccountRow(primaryAccount, 0, 1, true)}
              </SettingsSection>
            ) : null}
            <SettingsSection title="Connected accounts" footer="Tap an address to make it your active mailbox.">
              {connectedAccounts.length === 0 ? (
                <Text style={styles.emptyConnected}>No external accounts connected yet.</Text>
              ) : (
                connectedAccounts.map((account, index) =>
                  renderAccountRow(account, index, connectedAccounts.length, false),
                )
              )}
            </SettingsSection>
          </>
        )}

        <TouchableOpacity style={styles.addButton} onPress={() => setConnectOpen(true)} accessibilityRole="button">
          <Plus size={18} color={colors.accent} />
          <Text style={styles.addText}>Add another address</Text>
        </TouchableOpacity>
      </ScrollView>

      <AddAccountModal visible={connectOpen} onClose={() => setConnectOpen(false)} onConnected={handleConnected} />
      <DisconnectModal
        visible={disconnectTarget !== null}
        email={disconnectTarget?.email ?? ''}
        isDisconnecting={disconnecting}
        error={disconnectError}
        onCancel={() => {
          if (!disconnecting) setDisconnectTarget(null);
        }}
        onConfirm={confirmDisconnect}
      />
    </View>
  );
};

const useStyles = makeStyles((c) => ({
  container: {
    flex: 1,
    backgroundColor: c.modalBackground,
  },
  content: {
    padding: spacing.base,
  },
  block: {
    marginBottom: spacing.base,
  },
  row: {
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.md,
    gap: spacing.sm,
  },
  rowDivider: {
    borderBottomWidth: 1,
    borderBottomColor: c.borderSubtle,
  },
  rowMain: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  avatar: {
    width: 36,
    height: 36,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    color: '#FFFFFF',
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  rowText: {
    flex: 1,
    minWidth: 0,
  },
  emailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  email: {
    flexShrink: 1,
    color: c.text,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.medium,
  },
  primaryBadge: {
    paddingHorizontal: spacing.xs,
    paddingVertical: 1,
    borderRadius: radii.full,
    backgroundColor: c.accentSubtle,
  },
  primaryBadgeText: {
    color: c.accent,
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.bold,
    letterSpacing: typography.letterSpacing.wide,
  },
  emptyConnected: {
    color: c.muted,
    fontSize: typography.fontSizes.sm,
    padding: spacing.base,
  },
  metaLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginTop: spacing.xxs,
  },
  meta: {
    color: c.textSecondary,
    fontSize: typography.fontSizes.sm,
  },
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xxs,
    backgroundColor: c.surfaceHover,
    borderRadius: radii.full,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xxs,
  },
  statusText: {
    color: c.textSecondary,
    fontSize: typography.fontSizes.xs,
  },
  actions: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingLeft: 36 + spacing.md,
  },
  actionButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  actionText: {
    color: c.textSecondary,
    fontSize: typography.fontSizes.sm,
  },
  noticeOk: {
    color: c.success,
    fontSize: typography.fontSizes.sm,
    paddingLeft: 36 + spacing.md,
  },
  addButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.md,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surface,
  },
  addText: {
    color: c.accent,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.medium,
  },
}));
