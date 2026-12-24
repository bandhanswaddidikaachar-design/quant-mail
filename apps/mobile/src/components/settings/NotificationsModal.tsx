import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Modal, Platform, ScrollView, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import { Check, Plus, X } from 'lucide-react-native';
import { makeStyles, useTheme } from '../../theme/ThemeProvider';
import { radii, spacing, typography } from '../../theme/spacing';
import {
  errorText,
  fetchPrefs,
  NotificationMode,
  NotificationPrefs,
  readCachedPrefs,
  registerPushDevice,
  savePrefs,
} from '../../lib/api-settings';
import { isValidEmail, rn } from '../../lib/mail-utils';
import { apiClient } from '../../lib/api-client';
import { registerPushNotifications, shouldResumePushRegistration } from '../../lib/push';
import { storage } from '../../lib/storage';
import { InlineState, ObsidianSwitch, SettingsRow, SettingsSection, SheetHeader } from './SettingsPrimitives';

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = { enabled: false, mode: 'all', senders: [] };

export type PushPermission = 'granted' | 'denied' | 'undetermined';

export interface PushRegistrationResult {
  permission: PushPermission;
  registered: boolean;
  blocked?: boolean;
  error?: string;
}

export interface PushPermissionStatus {
  permission: PushPermission;
  canAskAgain: boolean;
}

export const NOTIFICATIONS_BLOCKED_MESSAGE =
  'Notifications are blocked for QuantMail on this phone. No alerts will arrive until you allow them in system settings.';

export function normalizeNotificationPrefs(raw: unknown): NotificationPrefs {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<NotificationPrefs>;
  const mode: NotificationMode =
    value.mode === 'primary' || value.mode === 'senders' || value.mode === 'none' ? value.mode : 'all';
  const senders = Array.isArray(value.senders)
    ? Array.from(new Set(value.senders.filter((s) => typeof s === 'string').map((s) => s.trim().toLowerCase())))
    : [];
  return { enabled: value.enabled === true, mode, senders };
}

export async function getPushPermissionStatus(): Promise<PushPermissionStatus> {
  try {
    const res = await Notifications.getPermissionsAsync();
    const permission: PushPermission =
      res.status === 'granted' ? 'granted' : res.status === 'denied' ? 'denied' : 'undetermined';
    return { permission: permission === 'undetermined' && res.canAskAgain === false ? 'denied' : permission, canAskAgain: res.canAskAgain !== false };
  } catch {
    return { permission: 'undetermined', canAskAgain: false };
  }
}

export async function getPushPermission(): Promise<PushPermission> {
  return (await getPushPermissionStatus()).permission;
}

function expoProjectId(): string | undefined {
  const c: any = Constants;
  return c?.expoConfig?.extra?.eas?.projectId ?? c?.easConfig?.projectId ?? undefined;
}

/**
 * Asks for OS notification permission, fetches a push token and registers it with
 * POST /v1/push/devices. Never reports success unless the backend accepted the token.
 */
export async function registerForPushNotifications(): Promise<PushRegistrationResult> {
  const current = await getPushPermissionStatus();
  let permission = current.permission;
  const canAskAgain = current.canAskAgain;
  // Only ask the OS on a first-time choice. A denied or blocked permission is never
  // re-prompted from here; the modal points the person to system settings instead.
  if (permission === 'undetermined' && canAskAgain) {
    try {
      const req = await Notifications.requestPermissionsAsync();
      permission = req.status === 'granted' ? 'granted' : req.status === 'denied' ? 'denied' : 'undetermined';
    } catch (err) {
      return { permission, registered: false, error: errorText(err, 'Notification permission request failed.') };
    }
  }
  if (permission !== 'granted') {
    return {
      permission,
      registered: false,
      blocked: permission === 'denied',
      error: permission === 'denied'
        ? NOTIFICATIONS_BLOCKED_MESSAGE
        : 'Notifications are turned off for QuantMail in system settings.',
    };
  }
  try {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('default', {
        name: 'Mail',
        importance: Notifications.AndroidImportance.HIGH,
      });
    }
    const projectId = expoProjectId();
    const token = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined);
    await registerPushDevice({ token: token.data, platform: Platform.OS });
    return { permission, registered: true };
  } catch (err) {
    return { permission, registered: false, error: errorText(err, 'Could not register this device for push.') };
  }
}

export async function openSystemNotificationSettings(): Promise<void> {
  const linking: any = rn.Linking;
  try {
    if (typeof linking.openSettings === 'function') {
      await linking.openSettings();
    } else if (Platform.OS === 'ios') {
      await linking.openURL('app-settings:');
    }
  } catch {
    // No settings handler on this platform.
  }
}

const MODES: { key: NotificationMode; label: string; subtitle: string }[] = [
  { key: 'all', label: 'All new mail', subtitle: 'Notify for every message in your inbox' },
  { key: 'primary', label: 'Primary only', subtitle: 'Skip promotions, updates and social mail' },
  { key: 'senders', label: 'Selected senders', subtitle: 'Only people you add below' },
  { key: 'none', label: 'None', subtitle: 'Keep the badge, no alerts' },
];

export interface NotificationsModalProps {
  visible: boolean;
  onClose: () => void;
  onChanged?: (prefs: NotificationPrefs) => void;
}

export function NotificationsModal({ visible, onClose, onChanged }: NotificationsModalProps): React.ReactNode {
  const insets = useSafeAreaInsets();
  const styles = useStyles();
  const { colors } = useTheme();
  const [prefs, setPrefs] = useState<NotificationPrefs>(DEFAULT_NOTIFICATION_PREFS);
  const [permission, setPermission] = useState<PushPermission>('undetermined');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [senderDraft, setSenderDraft] = useState('');
  const [senderError, setSenderError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const visibleRef = useRef(visible);
  const prefsRef = useRef(prefs);
  const permissionRef = useRef(permission);
  const loadingRef = useRef(false);
  const savingRef = useRef(false);
  const loadSeqRef = useRef(0);
  const permissionSeqRef = useRef(0);
  const permissionRequestRef = useRef(0);
  const editVersionRef = useRef(0);
  const authEpochRef = useRef(0);
  const resumeRef = useRef(false);
  const resumeRegisteredRef = useRef<string | null>(null);
  const pendingResumeRef = useRef(false);
  const pendingOwnerRef = useRef<string | null>(null);
  const pendingEpochRef = useRef<number | null>(null);
  const resumeAttemptRef = useRef(0);

  visibleRef.current = visible;
  prefsRef.current = prefs;
  permissionRef.current = permission;

  const setPrefsSafe = (next: NotificationPrefs) => {
    prefsRef.current = next;
    if (mountedRef.current) setPrefs(next);
  };
  const setPermissionSafe = (next: PushPermission, seq: number) => {
    if (!mountedRef.current || seq !== permissionSeqRef.current) return;
    permissionRef.current = next;
    setPermission(next);
  };
  const setLoadingSafe = (next: boolean) => {
    loadingRef.current = next;
    if (mountedRef.current) setLoading(next);
  };
  const setSavingSafe = (next: boolean) => {
    savingRef.current = next;
    if (mountedRef.current) setSaving(next);
  };
  const clearPendingResume = () => {
    pendingResumeRef.current = false;
    pendingOwnerRef.current = null;
    pendingEpochRef.current = null;
  };

  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = storage.onAuthChange(() => {
      authEpochRef.current += 1;
      loadSeqRef.current += 1;
      permissionSeqRef.current += 1;
      permissionRequestRef.current += 1;
      editVersionRef.current += 1;
      resumeRef.current = false;
      resumeAttemptRef.current += 1;
      resumeRegisteredRef.current = null;
      clearPendingResume();
      setPrefsSafe(DEFAULT_NOTIFICATION_PREFS);
      permissionRef.current = 'undetermined';
      if (mountedRef.current) {
        setPermission('undetermined');
        setSenderDraft('');
        setSenderError(null);
        setLoadError(null);
        setSaveError(null);
      }
      setLoadingSafe(false);
      setSavingSafe(false);
    });
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      permissionSeqRef.current += 1;
      permissionRequestRef.current += 1;
      resumeAttemptRef.current += 1;
      resumeRef.current = false;
      clearPendingResume();
      unsubscribe();
    };
  }, []);

  const attemptResumePending = useCallback(async () => {
    if (!pendingResumeRef.current) return;
    const ownerId = pendingOwnerRef.current;
    const epoch = pendingEpochRef.current;
    if (!ownerId || epoch === null) return;
    if (!mountedRef.current || !visibleRef.current) return;
    if (authEpochRef.current !== epoch || apiClient.getOwnerId() !== ownerId) return;
    if (permissionRef.current !== 'granted') return;
    if (!prefsRef.current.enabled) {
      clearPendingResume();
      return;
    }
    if (resumeRegisteredRef.current === ownerId) {
      clearPendingResume();
      return;
    }
    if (
      !shouldResumePushRegistration({
        previousPermission: 'granted',
        nextPermission: 'granted',
        pending: true,
        enabled: true,
        loading: loadingRef.current,
        saving: savingRef.current,
        inFlight: resumeRef.current,
        alreadyRegistered: false,
        sameAccount: true,
      })
    ) {
      return;
    }
    const attemptId = ++resumeAttemptRef.current;
    resumeRef.current = true;
    try {
      const result = await registerPushNotifications(undefined, {
        isCurrent: () =>
          resumeAttemptRef.current === attemptId &&
          mountedRef.current &&
          visibleRef.current &&
          authEpochRef.current === epoch &&
          apiClient.getOwnerId() === ownerId &&
          permissionRef.current === 'granted' &&
          prefsRef.current.enabled &&
          pendingResumeRef.current &&
          pendingOwnerRef.current === ownerId &&
          pendingEpochRef.current === epoch,
      });
      if (!mountedRef.current || !visibleRef.current) return;
      if (resumeAttemptRef.current !== attemptId) return;
      if (authEpochRef.current !== epoch || apiClient.getOwnerId() !== ownerId) return;
      if (!result.ok) return;
      if (pendingEpochRef.current !== epoch || pendingOwnerRef.current !== ownerId) return;
      resumeRegisteredRef.current = ownerId;
      clearPendingResume();
    } finally {
      if (resumeAttemptRef.current === attemptId) resumeRef.current = false;
    }
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const permSeq = ++permissionSeqRef.current;
    permissionRequestRef.current += 1;
    const editVersion = editVersionRef.current;
    const current = () => mountedRef.current && visibleRef.current && seq === loadSeqRef.current;
    setLoadingSafe(true);
    if (mountedRef.current) setLoadError(null);
    try {
      const cached = await readCachedPrefs();
      if (!current() || editVersion !== editVersionRef.current) return;
      setPrefsSafe(normalizeNotificationPrefs(cached.notifications));
      const nextPermission = await getPushPermission();
      setPermissionSafe(nextPermission, permSeq);
      if (!current() || editVersion !== editVersionRef.current) return;
      try {
        const remote = await fetchPrefs();
        if (!current() || editVersion !== editVersionRef.current) return;
        setPrefsSafe(normalizeNotificationPrefs(remote.notifications));
      } catch (err) {
        if (current() && editVersion === editVersionRef.current) {
          setLoadError(errorText(err, 'Could not load notification settings.'));
        }
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setLoadingSafe(false);
        void attemptResumePending();
      }
    }
  }, [attemptResumePending]);

  useEffect(() => {
    if (visible) {
      setSenderDraft('');
      setSenderError(null);
      setSaveError(null);
      load();
    } else {
      loadSeqRef.current += 1;
      permissionSeqRef.current += 1;
      permissionRequestRef.current += 1;
      resumeAttemptRef.current += 1;
      resumeRef.current = false;
      setLoadingSafe(false);
    }
  }, [visible, load]);

  // Re-check OS permission after the person returns from system settings. When permission is
  // granted and alerts are already enabled for this account, retain the transition and bind
  // the token without prompting once any prefs load/save finishes.
  useEffect(() => {
    if (!visible) return undefined;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        const requestId = ++permissionRequestRef.current;
        const epoch = authEpochRef.current;
        const ownerId = apiClient.getOwnerId();
        const previousPermission = permissionRef.current;
        void (async () => {
          let next: PushPermission;
          try {
            next = await getPushPermission();
          } catch {
            return;
          }
          if (
            !mountedRef.current ||
            !visibleRef.current ||
            requestId !== permissionRequestRef.current
          ) {
            return;
          }
          const permSeq = ++permissionSeqRef.current;
          setPermissionSafe(next, permSeq);
          if (next !== 'granted') {
            resumeRegisteredRef.current = null;
            clearPendingResume();
            return;
          }
          const sameAccount =
            !!ownerId && authEpochRef.current === epoch && apiClient.getOwnerId() === ownerId;
          if (!sameAccount) {
            clearPendingResume();
            return;
          }
          if (previousPermission !== 'granted' || pendingResumeRef.current) {
            pendingResumeRef.current = true;
            pendingOwnerRef.current = ownerId;
            pendingEpochRef.current = epoch;
          }
          if (
            !shouldResumePushRegistration({
              previousPermission,
              nextPermission: next,
              pending: pendingResumeRef.current,
              enabled: prefsRef.current.enabled,
              loading: loadingRef.current,
              saving: savingRef.current,
              inFlight: resumeRef.current,
              alreadyRegistered: resumeRegisteredRef.current === ownerId,
              sameAccount,
            })
          ) {
            if (!loadingRef.current && !savingRef.current && !prefsRef.current.enabled) {
              clearPendingResume();
            }
            return;
          }
          await attemptResumePending();
        })();
      }
    });
    return () => subscription.remove();
  }, [visible, attemptResumePending]);

  const persist = async (next: NotificationPrefs, previous: NotificationPrefs) => {
    const epoch = authEpochRef.current;
    editVersionRef.current += 1;
    setPrefsSafe(next);
    setSavingSafe(true);
    setSaveError(null);
    try {
      await savePrefs({ notifications: next });
      if (authEpochRef.current !== epoch) return;
      onChanged?.(next);
    } catch (err) {
      if (authEpochRef.current === epoch) setPrefsSafe(previous);
      if (mountedRef.current && authEpochRef.current === epoch) {
        setSaveError(errorText(err, 'Notification settings were not saved.'));
      }
    } finally {
      if (authEpochRef.current === epoch) {
        setSavingSafe(false);
        void attemptResumePending();
      }
    }
  };

  const toggleEnabled = async (enabled: boolean) => {
    if (loadingRef.current || savingRef.current) return;
    const previous = prefsRef.current;
    const epoch = authEpochRef.current;
    if (enabled) {
      if (permissionRef.current === 'denied') {
        setSaveError('Allow notifications for QuantMail in system settings first.');
        return;
      }
      setSavingSafe(true);
      setSaveError(null);
      const result = await registerForPushNotifications();
      if (!mountedRef.current) return;
      if (authEpochRef.current !== epoch) {
        setSavingSafe(false);
        return;
      }
      permissionRequestRef.current += 1;
      const permSeq = ++permissionSeqRef.current;
      setPermissionSafe(result.permission, permSeq);
      if (!result.registered) {
        setSavingSafe(false);
        setSaveError(result.error ?? 'Push registration failed.');
        return;
      }
      editVersionRef.current += 1;
      clearPendingResume();
    } else {
      resumeRegisteredRef.current = null;
      clearPendingResume();
    }
    if (enabled !== previous.enabled) await persist({ ...previous, enabled }, previous);
    else setSavingSafe(false);
  };

  const setMode = (mode: NotificationMode) => {
    if (loadingRef.current || savingRef.current) return;
    const previous = prefsRef.current;
    if (mode === previous.mode) return;
    persist({ ...previous, mode }, previous);
  };

  const addSender = () => {
    if (loadingRef.current || savingRef.current) return;
    const previous = prefsRef.current;
    const address = senderDraft.trim().toLowerCase();
    if (!isValidEmail(address)) {
      setSenderError('Enter a valid email address.');
      return;
    }
    if (previous.senders.includes(address)) {
      setSenderError('That sender is already on the list.');
      return;
    }
    setSenderError(null);
    setSenderDraft('');
    persist({ ...previous, senders: [...previous.senders, address] }, previous);
  };

  const removeSender = (address: string) => {
    if (loadingRef.current || savingRef.current) return;
    const previous = prefsRef.current;
    persist({ ...previous, senders: previous.senders.filter((s) => s !== address) }, previous);
  };

  const permissionLabel =
    permission === 'granted' ? 'Allowed' : permission === 'denied' ? 'Blocked' : 'Not asked yet';
  const notificationsBlocked = permission === 'denied';

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={[styles.container, { paddingTop: Platform.OS === 'android' ? insets.top : 0 }]}>
        <SheetHeader title="Notifications" onClose={onClose} actionLabel="Done" onAction={onClose} actionBusy={saving} />
        <ScrollView
          contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xxl }]}
          keyboardShouldPersistTaps="handled"
        >
          {loadError ? <InlineState error={loadError} onRetry={load} /> : null}
          {loading && !loadError ? <InlineState loading /> : null}

          {notificationsBlocked ? (
            <View style={styles.blockedBanner} accessibilityRole="alert">
              <Text style={styles.blockedTitle}>Alerts are blocked on this phone</Text>
              <Text style={styles.blockedText}>
                {prefs.enabled
                  ? 'QuantMail notifications are on, but this phone is blocking them. No new mail alerts will arrive until you allow notifications for QuantMail in system settings.'
                  : 'No new mail alerts will arrive on this phone until you allow notifications for QuantMail in system settings.'}
              </Text>
              <TouchableOpacity
                style={styles.blockedButton}
                onPress={openSystemNotificationSettings}
                accessibilityRole="button"
                accessibilityLabel="Open system settings"
              >
                <Text style={styles.blockedButtonText}>Open system settings</Text>
              </TouchableOpacity>
            </View>
          ) : null}

          <SettingsSection footer="QuantMail registers this device with the server so new mail can reach you.">
            <SettingsRow
              label="Push notifications"
              subtitle={`System permission: ${permissionLabel}`}
              rightElement={
                <ObsidianSwitch
                  value={prefs.enabled}
                  onValueChange={toggleEnabled}
                  disabled={loading || saving}
                  accessibilityLabel="Push notifications"
                />
              }
            />
            {permission === 'undetermined' && prefs.enabled ? (
              <SettingsRow
                label="Allow notifications on this phone"
                subtitle="Your account has alerts on. This device still needs permission."
                onPress={() => void toggleEnabled(true)}
                disabled={loading || saving}
                showChevron
                isLast
              />
            ) : !notificationsBlocked ? (
              <SettingsRow
                label="Open system settings"
                subtitle="Change sounds, banners and lock screen alerts"
                onPress={openSystemNotificationSettings}
                showChevron
                isLast
              />
            ) : null}
          </SettingsSection>

          {saveError ? <InlineState error={saveError} /> : null}

          <SettingsSection title="Notify me about">
            {MODES.map((mode, index) => {
              const active = prefs.mode === mode.key;
              return (
                <SettingsRow
                  key={mode.key}
                  label={mode.label}
                  subtitle={mode.subtitle}
                  onPress={() => setMode(mode.key)}
                  disabled={loading || !prefs.enabled || saving}
                  isLast={index === MODES.length - 1}
                  rightElement={active ? <Check size={18} color={colors.accent} /> : undefined}
                />
              );
            })}
          </SettingsSection>

          {prefs.mode === 'senders' ? (
            <SettingsSection title="Senders" footer="You will only be notified when these people email you.">
              <View style={styles.addRow}>
                <TextInput
                  style={styles.input}
                  value={senderDraft}
                  onChangeText={(text: string) => {
                    setSenderDraft(text);
                    if (senderError) setSenderError(null);
                  }}
                  placeholder="name@example.com"
                  placeholderTextColor={colors.muted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="email-address"
                  returnKeyType="done"
                  onSubmitEditing={addSender}
                  editable={!loading && !saving}
                  accessibilityLabel="Sender email"
                />
                <TouchableOpacity
                  style={styles.addButton}
                  onPress={addSender}
                  disabled={loading || saving || !senderDraft.trim()}
                  accessibilityRole="button"
                  accessibilityLabel="Add sender"
                >
                  <Plus size={18} color={colors.textInverse} />
                </TouchableOpacity>
              </View>
              {senderError ? <Text style={styles.fieldError}>{senderError}</Text> : null}
              {prefs.senders.length === 0 ? (
                <Text style={styles.emptyText}>No senders yet.</Text>
              ) : (
                prefs.senders.map((address, index) => (
                  <SettingsRow
                    key={address}
                    label={address}
                    isLast={index === prefs.senders.length - 1}
                    rightElement={
                      <TouchableOpacity
                        onPress={() => removeSender(address)}
                        disabled={loading || saving}
                        accessibilityRole="button"
                        accessibilityLabel={`Remove ${address}`}
                        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      >
                        <X size={16} color={colors.muted} />
                      </TouchableOpacity>
                    }
                  />
                ))
              )}
            </SettingsSection>
          ) : null}
        </ScrollView>
      </View>
    </Modal>
  );
}

const useStyles = makeStyles((c) => ({
  container: { flex: 1, backgroundColor: c.modalBackground },
  content: { padding: spacing.base },
  blockedBanner: {
    backgroundColor: c.warningSubtle,
    borderRadius: radii.lg,
    padding: spacing.base,
    marginBottom: spacing.md,
    gap: spacing.sm,
  },
  blockedTitle: { color: c.text, fontSize: typography.fontSizes.sm, fontWeight: typography.fontWeights.semibold },
  blockedText: { color: c.textSecondary, fontSize: typography.fontSizes.sm, lineHeight: typography.lineHeights.sm },
  blockedButton: {
    alignSelf: 'flex-start',
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    backgroundColor: c.accent,
  },
  blockedButtonText: {
    color: c.textInverse,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
  addRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.md },
  input: {
    flex: 1,
    minHeight: 40,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    fontSize: typography.fontSizes.base,
    color: c.text,
    backgroundColor: c.background,
  },
  addButton: {
    width: 40,
    height: 40,
    borderRadius: radii.md,
    backgroundColor: c.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fieldError: { color: c.danger, fontSize: typography.fontSizes.xs, paddingHorizontal: spacing.md, paddingBottom: spacing.sm },
  emptyText: { color: c.muted, fontSize: typography.fontSizes.sm, padding: spacing.md },
}));
