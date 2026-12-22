/**
 * QuantMail Mobile App Entry Point
 * Mounts the ThemeProvider and derives the NavigationContainer theme and status bar from it.
 */

import React, { useEffect, useMemo } from 'react';
import { AppState, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { NavigationContainer, DarkTheme, DefaultTheme } from '@react-navigation/native';
import { StatusBar } from 'expo-status-bar';

import { RootNavigator } from './src/navigation';
import { ThemeProvider, useTheme } from './src/theme/ThemeProvider';
import { configurePushNotifications } from './src/lib/push';
import { flushOutbox } from './src/lib/offline-cache';
import { sendMail } from './src/lib/api-compose';
import { UndoSendHost } from './src/components/UndoSendHost';

function ThemedApp() {
  const { colors, scheme } = useTheme();

  const navigationTheme = useMemo(() => {
    const base = scheme === 'dark' ? DarkTheme : DefaultTheme;
    return {
      ...base,
      dark: scheme === 'dark',
      colors: {
        ...base.colors,
        primary: colors.accent,
        background: colors.background,
        card: colors.surface,
        text: colors.text,
        border: colors.border,
        notification: colors.secondaryAccent,
      },
    };
  }, [colors, scheme]);

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} backgroundColor={colors.background} />
      <NavigationContainer theme={navigationTheme}>
        <RootNavigator />
        <UndoSendHost />
      </NavigationContainer>
    </View>
  );
}

export default function App() {
  useEffect(() => {
    configurePushNotifications();
    // Retry queued sends whenever the app comes back to the foreground.
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void flushOutbox(async (item) => {
          await sendMail(item.payload);
        }).catch(() => undefined);
      }
    });
    return () => subscription.remove();
  }, []);

  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <ThemedApp />
      </ThemeProvider>
    </SafeAreaProvider>
  );
}
