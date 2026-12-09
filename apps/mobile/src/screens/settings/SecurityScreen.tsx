/**
 * Settings > Security: signed-in devices and passkeys.
 * Sessions: GET /v1/auth/sessions, DELETE /v1/auth/sessions/:id, POST /v1/auth/sessions/revoke-others,
 * POST /v1/auth/sign-out-everywhere. Passkeys: list, rename and remove. Creating a passkey needs the
 * native credential APIs, so this screen points people to the web app for that.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { KeyRound, Laptop, LogOut, Monitor, Smartphone } from 'lucide-react-native';
import { makeStyles, useTheme } from '../../theme/ThemeProvider';
import { spacing, typography } from '../../theme/spacing';
import { InlineState, SettingsRow, SettingsSection } from '../../components/settings/SettingsPrimitives';
import { errorText } from '../../lib/api-settings';
import {
  AuthSession,
  deletePasskey,
  listPasskeys,
  listSessions,
  Passkey,
  rateLimitText,
  renamePasskey,
  revokeOtherSessions,
  revokeSession,
  signOutEverywhere,
} from '../../lib/api-security';
import { SubScreenShell, useFieldStyles } from './SubScreenShell';

const MAX_PASSKEY_NAME = 64;

function formatWhen(iso: string | null): string {
  if (!iso) return 'Never';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  const diffMinutes = Math.round((Date.now() - date.getTime()) / 60_000);
  if (diffMinutes < 2) return 'Active now';
  if (diffMinutes < 60) return `${diffMinutes} minutes ago`;
  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours} hour${diffHours === 1 ? '' : 's'} ago`;
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function messageFor(err: unknown, fallback: string): string {
  return rateLimitText(err) ?? errorText(err, fallback);
}

function SessionIcon({ label, color }: { label: string; color: string }): React.ReactNode {
  const l = label.toLowerCase();
  if (l.includes('ios') || l.includes('android') || l.includes('iphone')) return <Smartphone size={18} color={color} />;
  if (l.includes('mac') || l.includes('windows') || l.includes('linux')) return <Laptop size={18} color={color} />;
  return <Monitor size={18} color={color} />;
}

export function SecurityScreen({ onBack }: { onBack: () => void }): React.ReactNode {
  const styles = useStyles();
  const f = useFieldStyles();
  const { colors } = useTheme();

  const [sessions, setSessions] = useState<AuthSession[]>([]);
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [s, p] = await Promise.all([listSessions(), listPasskeys()]);
      setSessions(s);
      setPasskeys(p);
    } catch (err) {
      setLoadError(messageFor(err, 'Could not load your security settings.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (key: string, action: () => Promise<void>, fallback: string) => {
    if (busy) return;
    setBusy(key);
    setActionError(null);
    setNotice(null);
    try {
      await action();
    } catch (err) {
      setActionError(messageFor(err, fallback));
    } finally {
      setBusy(null);
    }
  };

  const confirmRevoke = (session: AuthSession) => {
    Alert.alert('Sign out this device?', `${session.deviceLabel} will need to sign in again.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign out',
        style: 'destructive',
        onPress: () =>
          void run(
            `session:${session.id}`,
            async () => {
              await revokeSession(session.id);
              setSessions((list) => list.filter((s) => s.id !== session.id));
              setNotice(`Signed out ${session.deviceLabel}.`);
            },
            'Could not sign out that device.',
          ),
      },
    ]);
  };

  const confirmRevokeOthers = () => {
    Alert.alert('Sign out of all other devices?', 'You stay signed in on this device.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign out others',
        style: 'destructive',
        onPress: () =>
          void run(
            'others',
            async () => {
              const revoked = await revokeOtherSessions();
              setSessions((list) => list.filter((s) => s.current));
              setNotice(revoked === 0 ? 'No other devices were signed in.' : `Signed out ${revoked} other device${revoked === 1 ? '' : 's'}.`);
            },
            'Could not sign out your other devices.',
          ),
      },
    ]);
  };

  const confirmEverywhere = () => {
    Alert.alert('Sign out everywhere?', 'Every device, including this one, will need to sign in again.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign out everywhere',
        style: 'destructive',
        // Clears the local session; the auth listener returns the app to sign-in.
        onPress: () => void run('everywhere', async () => void (await signOutEverywhere()), 'Could not sign out everywhere.'),
      },
    ]);
  };

  const startRename = (passkey: Passkey) => {
    setRenamingId(passkey.id);
    setRenameDraft(passkey.name);
    setActionError(null);
  };

  const saveRename = (passkey: Passkey) => {
    const name = renameDraft.trim();
    if (name.length < 1 || name.length > MAX_PASSKEY_NAME) {
      setActionError(`Passkey names must be 1 to ${MAX_PASSKEY_NAME} characters.`);
      return;
    }
    if (name === passkey.name) {
      setRenamingId(null);
      return;
    }
    void run(
      `rename:${passkey.id}`,
      async () => {
        const updated = await renamePasskey(passkey.id, name);
        setPasskeys((list) => list.map((p) => (p.id === passkey.id ? updated : p)));
        setRenamingId(null);
      },
      'Could not rename the passkey.',
    );
  };

  const confirmRemovePasskey = (passkey: Passkey) => {
    Alert.alert(`Remove “${passkey.name}”?`, 'You will no longer be able to sign in with this passkey.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: () =>
          void run(
            `remove:${passkey.id}`,
            async () => {
              await deletePasskey(passkey.id);
              setPasskeys((list) => list.filter((p) => p.id !== passkey.id));
              setNotice(`Removed ${passkey.name}.`);
            },
            'Could not remove the passkey.',
          ),
      },
    ]);
  };

  const otherCount = sessions.filter((s) => !s.current).length;

  return (
    <SubScreenShell title="Security" onBack={onBack}>
      {loading || loadError ? <InlineState loading={loading} error={loadError} onRetry={() => void load()} /> : null}
      {actionError ? (
        <Text style={styles.error} accessibilityLiveRegion="polite">
          {actionError}
        </Text>
      ) : null}
      {notice ? (
        <Text style={styles.notice} accessibilityLiveRegion="polite">
          {notice}
        </Text>
      ) : null}

      {!loading && !loadError ? (
        <>
          <SettingsSection title="Where you're signed in" footer="Sessions expire after 7 days without use.">
            {sessions.map((session, index) => (
              <SettingsRow
                key={session.id}
                icon={<SessionIcon label={session.deviceLabel} color={colors.textSecondary} />}
                label={session.deviceLabel}
                subtitle={session.current ? 'This device' : `Last active ${formatWhen(session.lastSeenAt).toLowerCase()}`}
                isLast={index === sessions.length - 1}
                rightElement={
                  session.current ? null : (
                    <TouchableOpacity
                      onPress={() => confirmRevoke(session)}
                      disabled={busy !== null}
                      accessibilityRole="button"
                      accessibilityLabel={`Sign out ${session.deviceLabel}`}
                      hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                    >
                      <Text style={styles.linkDanger}>{busy === `session:${session.id}` ? 'Signing out…' : 'Sign out'}</Text>
                    </TouchableOpacity>
                  )
                }
              />
            ))}
          </SettingsSection>

          <SettingsSection>
            <SettingsRow
              icon={<LogOut size={18} color={colors.textSecondary} />}
              label={busy === 'others' ? 'Signing out…' : 'Sign out of all other devices'}
              onPress={confirmRevokeOthers}
              disabled={busy !== null || otherCount === 0}
            />
            <SettingsRow
              icon={<LogOut size={18} color={colors.danger} />}
              label={busy === 'everywhere' ? 'Signing out…' : 'Sign out everywhere'}
              onPress={confirmEverywhere}
              destructive
              disabled={busy !== null}
              isLast
            />
          </SettingsSection>

          <SettingsSection
            title="Passkeys"
            footer="To add a passkey, open QuantMail on the web and go to Settings > Security."
          >
            {passkeys.length === 0 ? (
              <SettingsRow icon={<KeyRound size={18} color={colors.textSecondary} />} label="No passkeys yet." isLast />
            ) : (
              passkeys.map((passkey, index) => {
                const isLast = index === passkeys.length - 1;
                if (renamingId === passkey.id) {
                  return (
                    <View key={passkey.id} style={[styles.renameRow, !isLast && styles.rowDivider]}>
                      <TextInput
                        style={[f.input, styles.renameInput]}
                        value={renameDraft}
                        onChangeText={setRenameDraft}
                        maxLength={MAX_PASSKEY_NAME}
                        autoFocus
                        returnKeyType="done"
                        onSubmitEditing={() => saveRename(passkey)}
                        accessibilityLabel="Passkey name"
                      />
                      <TouchableOpacity onPress={() => saveRename(passkey)} disabled={busy !== null} accessibilityRole="button">
                        <Text style={styles.link}>{busy === `rename:${passkey.id}` ? 'Saving…' : 'Save'}</Text>
                      </TouchableOpacity>
                      <TouchableOpacity onPress={() => setRenamingId(null)} accessibilityRole="button">
                        <Text style={styles.linkMuted}>Cancel</Text>
                      </TouchableOpacity>
                    </View>
                  );
                }
                const kind = passkey.deviceType === 'multiDevice' ? 'Synced' : 'This device only';
                return (
                  <SettingsRow
                    key={passkey.id}
                    icon={<KeyRound size={18} color={colors.textSecondary} />}
                    label={passkey.name}
                    subtitle={`${kind} · Last used ${formatWhen(passkey.lastUsedAt).toLowerCase()}`}
                    isLast={isLast}
                    rightElement={
                      <View style={styles.actions}>
                        <TouchableOpacity
                          onPress={() => startRename(passkey)}
                          disabled={busy !== null}
                          accessibilityRole="button"
                          accessibilityLabel={`Rename ${passkey.name}`}
                          hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
                        >
                          <Text style={styles.link}>Rename</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          onPress={() => confirmRemovePasskey(passkey)}
                          disabled={busy !== null}
                          accessibilityRole="button"
                          accessibilityLabel={`Remove ${passkey.name}`}
                          hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
                        >
                          <Text style={styles.linkDanger}>Remove</Text>
                        </TouchableOpacity>
                      </View>
                    }
                  />
                );
              })
            )}
          </SettingsSection>
        </>
      ) : null}
    </SubScreenShell>
  );
}

const useStyles = makeStyles((c) => ({
  error: {
    color: c.danger,
    fontSize: typography.fontSizes.sm,
    marginBottom: spacing.md,
  },
  notice: {
    color: c.success,
    fontSize: typography.fontSizes.sm,
    marginBottom: spacing.md,
  },
  link: {
    color: c.accent,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  linkMuted: {
    color: c.textSecondary,
    fontSize: typography.fontSizes.sm,
  },
  linkDanger: {
    color: c.danger,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  actions: {
    flexDirection: 'row',
    gap: spacing.md,
  },
  renameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.sm,
  },
  renameInput: {
    flex: 1,
    paddingVertical: spacing.sm,
  },
  rowDivider: {
    borderBottomWidth: 1,
    borderBottomColor: c.borderSubtle,
  },
}));
