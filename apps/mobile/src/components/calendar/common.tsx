/**
 * Shared building blocks for the Calendar, People and Files screens:
 * header bar, loading/empty/error state, bottom sheets, option picker, FAB.
 */

import React from 'react';
import { ActivityIndicator, Modal, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { makeStyles, useTheme } from '../../theme/ThemeProvider';
import { useScrollChrome } from '../../lib/scroll-chrome';
import { rn } from '../../lib/mail-utils';
import { IconAlert, IconBack, IconCheck, IconPlus } from './icons';

const useStyles = makeStyles((c) => ({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingBottom: 8,
    backgroundColor: c.background,
    borderBottomWidth: 1,
    borderBottomColor: c.borderSubtle,
  },
  headerTitle: { flex: 1, color: c.text, fontSize: 18, fontWeight: '600', paddingHorizontal: 8 },
  iconBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 22 },
  headerText: { color: c.accent, fontSize: 16, fontWeight: '600', paddingHorizontal: 10 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
  stateTitle: { color: c.text, fontSize: 16, fontWeight: '600', marginTop: 12, textAlign: 'center' },
  stateHint: { color: c.textSecondary, fontSize: 14, marginTop: 6, textAlign: 'center' },
  retry: {
    marginTop: 16,
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: c.accent,
  },
  retryText: { color: c.accent, fontSize: 15, fontWeight: '600' },
  fab: {
    position: 'absolute',
    right: 20,
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: c.accent,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 3 },
    elevation: 6,
  },
  backdrop: { flex: 1, backgroundColor: c.overlay, justifyContent: 'flex-end' },
  sheet: {
    backgroundColor: c.modalBackground,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    maxHeight: '85%',
  },
  grabber: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: c.border, marginTop: 8 },
  sheetTitle: { color: c.text, fontSize: 16, fontWeight: '600', paddingHorizontal: 20, paddingTop: 12, paddingBottom: 8 },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingVertical: 14,
  },
  optionLabel: { flex: 1, color: c.text, fontSize: 16 },
  optionDanger: { color: c.danger },
}));

export function HeaderBar(props: {
  title?: string;
  onBack?: () => void;
  backIcon?: React.ReactNode;
  right?: React.ReactNode;
  left?: React.ReactNode;
  children?: React.ReactNode;
}): React.ReactElement {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.header, { paddingTop: insets.top + 6 }]}>
      {props.left}
      {props.onBack ? (
        <TouchableOpacity style={styles.iconBtn} onPress={props.onBack} accessibilityLabel="Back">
          {props.backIcon ?? <IconBack size={24} color={colors.text} />}
        </TouchableOpacity>
      ) : null}
      {props.children ?? <Text style={styles.headerTitle} numberOfLines={1}>{props.title ?? ''}</Text>}
      {props.right}
    </View>
  );
}

export function HeaderIconButton(props: {
  onPress: () => void;
  label: string;
  children: React.ReactNode;
}): React.ReactElement {
  const styles = useStyles();
  return (
    <TouchableOpacity style={styles.iconBtn} onPress={props.onPress} accessibilityLabel={props.label}>
      {props.children}
    </TouchableOpacity>
  );
}

export function HeaderTextButton(props: { onPress: () => void; label: string; disabled?: boolean }): React.ReactElement {
  const styles = useStyles();
  return (
    <TouchableOpacity onPress={props.onPress} disabled={props.disabled} accessibilityLabel={props.label}>
      <Text style={[styles.headerText, props.disabled ? { opacity: 0.4 } : null]}>{props.label}</Text>
    </TouchableOpacity>
  );
}

export function StateView(props: {
  loading?: boolean;
  error?: string | null;
  empty?: boolean;
  emptyTitle?: string;
  emptyHint?: string;
  emptyIcon?: React.ReactNode;
  onRetry?: () => void;
}): React.ReactElement | null {
  const styles = useStyles();
  const { colors } = useTheme();
  if (props.loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={colors.accent} />
      </View>
    );
  }
  if (props.error) {
    return (
      <View style={styles.center}>
        <IconAlert size={32} color={colors.danger} />
        <Text style={styles.stateTitle}>Something went wrong</Text>
        <Text style={styles.stateHint}>{props.error}</Text>
        {props.onRetry ? (
          <TouchableOpacity style={styles.retry} onPress={props.onRetry} accessibilityLabel="Retry">
            <Text style={styles.retryText}>Retry</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    );
  }
  if (props.empty) {
    return (
      <View style={styles.center}>
        {props.emptyIcon}
        <Text style={styles.stateTitle}>{props.emptyTitle ?? 'Nothing here'}</Text>
        {props.emptyHint ? <Text style={styles.stateHint}>{props.emptyHint}</Text> : null}
      </View>
    );
  }
  return null;
}

export function Fab(props: { onPress: () => void; label: string; bottom?: number }): React.ReactElement {
  const styles = useStyles();
  const { chromeAnim, tabBarHeight } = useScrollChrome();
  const insets = useSafeAreaInsets();
  const translateY = chromeAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0, Math.max(0, tabBarHeight - insets.bottom)],
  });
  return (
    <rn.Animated.View style={{ position: 'absolute', right: 20, bottom: (props.bottom ?? 20) + tabBarHeight, transform: [{ translateY }] }}>
      <TouchableOpacity
        style={[styles.fab, { position: 'relative', right: 0, bottom: 0 }]}
        onPress={props.onPress}
        accessibilityLabel={props.label}
      >
        <IconPlus size={26} color="#FFFFFF" />
      </TouchableOpacity>
    </rn.Animated.View>
  );
}

export function BottomSheet(props: {
  visible: boolean;
  onClose: () => void;
  title?: string;
  children: React.ReactNode;
}): React.ReactElement {
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={props.visible} transparent animationType="slide" onRequestClose={props.onClose}>
      <View style={styles.backdrop}>
        <TouchableOpacity style={{ flex: 1 }} activeOpacity={1} onPress={props.onClose} accessibilityLabel="Close" />
        <View style={[styles.sheet, { paddingBottom: insets.bottom + 8 }]}>
          <View style={styles.grabber} />
          {props.title ? <Text style={styles.sheetTitle}>{props.title}</Text> : null}
          <ScrollView keyboardShouldPersistTaps="handled">{props.children}</ScrollView>
        </View>
      </View>
    </Modal>
  );
}

export interface SheetOption<T> {
  value: T;
  label: string;
  danger?: boolean;
  icon?: React.ReactNode;
}

export function OptionSheet<T extends string | number | null>(props: {
  visible: boolean;
  title?: string;
  options: SheetOption<T>[];
  selected?: T;
  onSelect: (value: T) => void;
  onClose: () => void;
}): React.ReactElement {
  const styles = useStyles();
  const { colors } = useTheme();
  return (
    <BottomSheet visible={props.visible} onClose={props.onClose} title={props.title}>
      {props.options.map((option) => (
        <TouchableOpacity
          key={String(option.value)}
          style={styles.option}
          onPress={() => {
            props.onSelect(option.value);
            props.onClose();
          }}
          accessibilityLabel={option.label}
        >
          {option.icon ? <View style={{ marginRight: 14 }}>{option.icon}</View> : null}
          <Text style={[styles.optionLabel, option.danger ? styles.optionDanger : null]}>{option.label}</Text>
          {props.selected !== undefined && props.selected === option.value ? (
            <IconCheck size={20} color={colors.accent} />
          ) : null}
        </TouchableOpacity>
      ))}
    </BottomSheet>
  );
}

export function Pressable(props: any): React.ReactElement {
  const P = rn.Pressable;
  return <P {...props} />;
}

export function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string') return error;
  return 'Unexpected network error';
}
