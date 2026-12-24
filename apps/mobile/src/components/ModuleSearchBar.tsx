/**
 * QuantMail Mobile - the bottom search row for Calendar, People and Files (Wave 66 phase 2).
 * Same SearchPill as Inbox, with the screen's primary action (New event, New contact) on the right
 * instead of a separate floating button, so each screen has exactly one search entry and one FAB.
 * The row hides and returns with the tab bar (scroll chrome) and rides above the iOS keyboard.
 */
import React, { useCallback, useRef } from 'react';
import { Platform, TouchableOpacity, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii, spacing } from '../theme/spacing';
import { rn } from '../lib/mail-utils';
import { useScrollChrome } from '../lib/scroll-chrome';
import { IconPlus } from './calendar/icons';
import { SearchPill } from './SearchPill';

export interface ModuleSearchAction {
  label: string;
  onPress: () => void;
}

export interface ModuleSearchBarProps {
  value: string;
  onChangeText: (value: string) => void;
  placeholder: string;
  onFocusChange?: (focused: boolean) => void;
  onSubmit?: () => void;
  /** Right end of the pill (Quanty). */
  trailing?: React.ReactNode;
  /** The screen's primary action; rendered as the round + button at the right of the row. */
  action?: ModuleSearchAction;
  /** While true (search focused, sheet open), the row stays visible even if the tab bar retracts. */
  locked?: boolean;
}

export function ModuleSearchBar({
  value,
  onChangeText,
  placeholder,
  onFocusChange,
  onSubmit,
  trailing,
  action,
  locked = false,
}: ModuleSearchBarProps): React.ReactNode {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { chromeAnim, chromeHidden, tabBarHeight } = useScrollChrome();
  const lift = useRef(new rn.Animated.Value(0)).current;

  // Ride above the iOS keyboard the same way the Inbox pill does (Android resizes the window instead).
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== 'ios') return undefined;
      const show = rn.Keyboard.addListener('keyboardWillChangeFrame', (event: any) => {
        const frame = event.endCoordinates;
        const screen = rn.Dimensions.get('screen');
        const height = Math.min(frame.height, Math.max(0, screen.height - frame.screenY));
        rn.Animated.timing(lift, {
          toValue: -Math.max(0, height - tabBarHeight),
          duration: event?.duration ?? 250,
          useNativeDriver: true,
        }).start();
      });
      const hide = rn.Keyboard.addListener('keyboardWillHide', (event: any) => {
        rn.Animated.timing(lift, { toValue: 0, duration: event?.duration ?? 250, useNativeDriver: true }).start();
      });
      return () => {
        show.remove();
        hide.remove();
        lift.setValue(0);
      };
    }, [lift, tabBarHeight]),
  );

  // Hidden chrome slides the row down with the tab bar; a locked row stays put.
  const drop = chromeAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0, locked ? 0 : tabBarHeight + 80 + insets.bottom],
  });

  return (
    <rn.Animated.View
      pointerEvents={chromeHidden && !locked ? 'none' : 'box-none'}
      style={[
        styles.row,
        {
          left: Math.max(spacing.md, insets.left),
          right: Math.max(spacing.md, insets.right),
          bottom: tabBarHeight + spacing.md,
          transform: [{ translateY: lift }, { translateY: drop }],
        },
      ]}
    >
      <View style={styles.pill}>
        <SearchPill
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          onFocusChange={onFocusChange}
          onSubmit={onSubmit}
          trailing={trailing}
        />
      </View>
      {action ? (
        <TouchableOpacity
          style={styles.action}
          activeOpacity={0.85}
          onPress={action.onPress}
          accessibilityRole="button"
          accessibilityLabel={action.label}
        >
          <IconPlus size={24} color={colors.onBrand} />
        </TouchableOpacity>
      ) : null}
    </rn.Animated.View>
  );
}

const useStyles = makeStyles((colors) => ({
  row: {
    position: 'absolute',
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    zIndex: 10,
  },
  pill: {
    flex: 1,
    minWidth: 0,
  },
  action: {
    width: 56,
    height: 56,
    flexShrink: 0,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.brand,
    borderWidth: 1,
    borderColor: colors.brand,
    shadowColor: '#000000',
    shadowOpacity: 0.3,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 8,
  },
}));
