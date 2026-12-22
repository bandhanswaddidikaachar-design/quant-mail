/**
 * Global Undo Send snackbar. Mounted once inside NavigationContainer (above the navigators) so
 * the Undo window outlives the composer and any screen change.
 */
import React, { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Alert, AppState, Text, TouchableOpacity, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { useNavigation } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { makeStyles } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { storage } from '../lib/storage';
import { presentUndoSend, runUndoSendAction, type UndoSendState } from '../lib/undo-send-core';
import { captureSendSession, invalidateSendSession, isCurrentSendSession, undoSend } from '../lib/undo-send';

/** Approximate resting tab bar height; the host sits above it on tab screens. */
const TAB_BAR_CLEARANCE = 49;

export function UndoSendHost(): React.ReactNode {
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<any>();
  const [state, setState] = useState<UndoSendState>(() => undoSend.getState());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const announced = useRef<string | null>(null);

  useEffect(() => {
    const unsubscribe = undoSend.subscribe(setState);
    setState(undoSend.getState());
    return unsubscribe;
  }, []);

  // Restore a persisted queue after a cold start, drop it on sign-out, re-sync on foreground.
  useEffect(() => {
    // RootNavigator restores the account before mounting the signed-in stack. Do not use
    // a cached profile to start network work (or expose messages) during onboarding.
    let hydrated = false;
    const whenReady = () => {
      if (!hydrated && navigation.isReady() && isCurrentSendSession(captureSendSession())) {
        hydrated = true;
        void undoSend.hydrate().catch(() => { hydrated = false; });
      }
    };
    const unsubscribeNav = navigation.addListener('state', whenReady);
    const unsubscribeAuth = storage.onAuthChange(() => {
      hydrated = true; // New login: never inherit an earlier session's persisted queue.
      invalidateSendSession();
    });
    whenReady();
    const app = AppState.addEventListener('change', (next) => {
      if (next === 'active') {
        whenReady();
        undoSend.resync();
        setNowMs(Date.now());
      }
    });
    return () => {
      unsubscribeNav();
      unsubscribeAuth();
      app.remove();
    };
  }, [navigation]);

  const ticking = state.entries.some((e) => e.phase === 'pending' || e.phase === 'dispatching');
  useEffect(() => {
    if (!ticking) return;
    setNowMs(Date.now());
    const interval = setInterval(() => setNowMs(Date.now()), 250);
    return () => clearInterval(interval);
  }, [ticking]);

  const shown = presentUndoSend(state, Math.max(nowMs, Date.now()));

  useEffect(() => {
    if (!shown || announced.current === shown.key + shown.spoken) return;
    announced.current = shown.key + shown.spoken;
    (AccessibilityInfo as any).announceForAccessibility?.(shown.spoken);
  }, [shown?.key, shown?.spoken]);

  if (!shown) {
    announced.current = null;
    return null;
  }

  const buzz = (): void => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
  };

  // Capture the session shown to the user, not whichever session is live on a delayed tap.
  const session = captureSendSession();
  const onAction = async (): Promise<void> => {
    if (!isCurrentSendSession(session)) return;
    buzz();
    const result = await runUndoSendAction(undoSend, shown);
    if (result.status !== 'restored' || !isCurrentSendSession(session)) return;
    const open = () => {
      if (!isCurrentSendSession(session) || !navigation.isReady()) return;
      // A new composer may already be open. Don't replace its unsaved editor state.
      navigation.dispatch({ type: 'PUSH', payload: { name: 'Compose', params: { draftId: result.draftId } } });
    };
    if (result.checkAttachments) {
      Alert.alert('Check attachments', 'The app restarted. Files may be missing or out of date in the saved draft. Verify them before sending.', [
        { text: 'Keep in Drafts', style: 'cancel' }, { text: 'Open draft', onPress: open },
      ]);
    } else open();
  };

  const onSave = (): void => {
    const entryId = shown.entryId;
    if (!entryId || shown.busy || !isCurrentSendSession(session)) return;
    const save = (): void => {
      if (isCurrentSendSession(session)) void undoSend.dismiss(entryId);
    };
    if (shown.confirmUnverified) {
      Alert.alert('Attachments not verified', 'Attachments cannot be confirmed after a restart. Save the draft anyway?', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Save', onPress: save },
      ]);
    } else {
      save();
    }
  };

  const bottom = insets.bottom + spacing.md + TAB_BAR_CLEARANCE;
  const color = shown.tone === 'error' ? styles.textError : styles.text;

  return (
    <View
      pointerEvents="box-none"
      style={[styles.wrap, { bottom, paddingLeft: Math.max(insets.left, spacing.md), paddingRight: Math.max(insets.right, spacing.md) }]}
    >
      <View style={styles.bar}>
        <Text style={[styles.message, color]} numberOfLines={3} accessibilityLiveRegion="polite" accessibilityLabel={shown.spoken}>
          {shown.text}
        </Text>
        {shown.action ? (
          <TouchableOpacity
            onPress={() => void onAction()}
            style={styles.button}
            accessibilityRole="button"
            accessibilityLabel={shown.action.accessibilityLabel}
          >
            <Text style={styles.action}>{shown.action.label}</Text>
          </TouchableOpacity>
        ) : null}
        {shown.dismissable && shown.entryId ? (
          <TouchableOpacity
            onPress={onSave}
            style={styles.button}
            accessibilityRole="button"
            accessibilityLabel="Save to Drafts and dismiss"
          >
            <Text style={styles.dismiss}>Save</Text>
          </TouchableOpacity>
        ) : null}
        {shown.progress !== null ? (
          <View style={styles.track} pointerEvents="none">
            <View style={[styles.fill, { width: `${Math.round(shown.progress * 100)}%` }]} />
          </View>
        ) : null}
      </View>
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  wrap: { position: 'absolute', left: 0, right: 0, zIndex: 50, elevation: 12 },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 52,
    paddingLeft: spacing.base,
    paddingRight: spacing.xs,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
    overflow: 'hidden',
    shadowColor: '#000000',
    shadowOpacity: 0.3,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 8,
  },
  message: { flex: 1, fontSize: typography.fontSizes.base, fontWeight: typography.fontWeights.medium, paddingVertical: spacing.sm },
  text: { color: colors.text },
  textError: { color: colors.danger },
  button: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.md },
  action: { color: colors.accent, fontSize: typography.fontSizes.base, fontWeight: typography.fontWeights.bold },
  dismiss: { color: colors.textSecondary, fontSize: typography.fontSizes.base, fontWeight: typography.fontWeights.medium },
  track: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 3, backgroundColor: 'transparent' },
  fill: { height: 3, backgroundColor: colors.accent },
}));
