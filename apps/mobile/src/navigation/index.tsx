/**
 * QuantMail Mobile - navigation shell: bottom tabs, modal stack and the route adapters for ../screens.
 */

import React, { useState, useEffect } from 'react';
import { View, ActivityIndicator, Platform } from 'react-native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { BottomTabBar, createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { useNavigation, useRoute } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Mail as MailIcon,
  Search as SearchIcon,
  Settings as SettingsIcon,
  Calendar as CalendarIcon,
  Users as PeopleIcon,
  Paperclip as FilesIcon,
} from 'lucide-react-native';

import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { RootTabParamList, RootStackParamList } from '../types';
import { apiClient } from '../lib/api-client';
import { storage } from '../lib/storage';
import { registerPushNotifications } from '../lib/push';
import { ScrollChromeProvider, useScrollChrome } from '../lib/scroll-chrome';
import { routeBottomInset } from '../lib/keyboard-padding';
import { rn } from '../lib/mail-utils';
import { AddAccountModal } from '../components/settings/AddAccountModal';
import { OnboardingScreen } from '../screens/OnboardingScreen';
import { InboxScreen } from '../screens/InboxScreen';
import { ThreadScreen } from '../screens/ThreadScreen';
import { ComposeScreen as NotionComposeScreen } from '../screens/ComposeScreen';
import { SearchScreen as NotionSearchScreen } from '../screens/SearchScreen';
import { CalendarScreen } from '../screens/CalendarScreen';
import { EventDetailScreen } from '../screens/EventDetailScreen';
import { EventEditorScreen } from '../screens/EventEditorScreen';
import { PeopleScreen } from '../screens/PeopleScreen';
import { ContactDetailScreen } from '../screens/ContactDetailScreen';
import { ContactEditorScreen } from '../screens/ContactEditorScreen';
import { FilesScreen } from '../screens/FilesScreen';
import { FileViewerScreen } from '../screens/FileViewerScreen';
import { SettingsScreen as NotionSettingsScreen } from '../screens/SettingsScreen';
import { AppsSheet } from '../components/AppsSheet';
import { appsTabPress } from '../lib/quant-apps';
import * as LucideIcons from 'lucide-react-native';

// The lucide shim declares a subset only; resolve by name with a safe fallback.
const AppsIcon: any = (LucideIcons as unknown as Record<string, any>).LayoutGrid ?? SettingsIcon;

const Tab = createBottomTabNavigator<RootTabParamList>();
const Stack = createNativeStackNavigator<RootStackParamList>();

// ============================================================================
// Modal Screen: Account Connect
// ============================================================================

export function AccountConnectScreen() {
  const navigation = useNavigation<any>();
  const close = () => navigation.goBack();
  return <AddAccountModal visible onClose={close} onConnected={close} />;
}

// ============================================================================
// Route adapters for the standalone screens in ../screens
// ============================================================================

function InboxRoute() {
  const navigation = useNavigation<any>();
  const route = useRoute<{ params?: RootTabParamList['Mail'] }>();
  return <InboxScreen navigation={navigation} route={route} />;
}

function ThreadRoute() {
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  return <ThreadScreen key={route.params.threadId} navigation={navigation} route={route} />;
}

export type ComposeParams = NonNullable<RootStackParamList['Compose']>;

function ComposeRoute() {
  const navigation = useNavigation<any>();
  const route = useRoute<{ params?: ComposeParams }>();
  const insets = useSafeAreaInsets();
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  useEffect(() => {
    const show = rn.Keyboard.addListener('keyboardDidShow', (event: any) => setKeyboardHeight(event.endCoordinates.height));
    const hide = rn.Keyboard.addListener('keyboardDidHide', () => setKeyboardHeight(0));
    return () => { show.remove(); hide.remove(); };
  }, []);
  // The child owns iOS keyboard avoidance; Android resizes the window. Reserve
  // only the part of the gesture inset not already covered by the keyboard.
  return (
    <View style={{ flex: 1, paddingBottom: routeBottomInset(Platform.OS, insets.bottom, keyboardHeight) }}>
      <NotionComposeScreen navigation={navigation} route={route} />
    </View>
  );
}

// ============================================================================
// Main Tab Navigator
// ============================================================================

function AnimatedTabBar(props: any) {
  const { chromeAnim, chromeHidden, setChromeHidden, tabBarHeight, setTabBarHeight } = useScrollChrome();
  const { colors } = useTheme();
  const translateY = chromeAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0, tabBarHeight],
  });
  return (
    <rn.Animated.View
      pointerEvents={chromeHidden ? 'none' : 'auto'}
      onLayout={({ nativeEvent }: any) => {
        const height = Math.ceil(nativeEvent.layout.height);
        if (height > 0) setTabBarHeight(height);
      }}
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        transform: [{ translateY }],
        backgroundColor: colors.tabBarBackground,
        borderTopColor: colors.border,
        borderTopWidth: 0.5,
      }}
      onTouchStart={() => setChromeHidden(false)}
    >
      <BottomTabBar {...props} />
    </rn.Animated.View>
  );
}

/** Never shown: the Apps tab press opens AppsSheet instead of navigating here. */
function AppsTabPlaceholder() {
  return null;
}

function MainTabNavigatorInner() {
  const { colors } = useTheme();
  const { setChromeHidden } = useScrollChrome();
  const [appsOpen, setAppsOpen] = useState(false);
  const tabNavigation = React.useRef<any>(null);
  // Apps opens over the current tab; history Back from Settings returns to that tab.
  return (
    <>
    <Tab.Navigator
      backBehavior="history"
      tabBar={(props: any) => <AnimatedTabBar {...props} />}
      screenListeners={{
        focus: () => setChromeHidden(false),
        tabPress: () => setChromeHidden(false),
      }}
      screenOptions={{
        headerShown: false,
        tabBarStyle: {
          backgroundColor: 'transparent',
          borderTopWidth: 0,
          elevation: 0,
        },
        tabBarActiveTintColor: colors.tabBarActive,
        tabBarInactiveTintColor: colors.tabBarInactive,
        tabBarLabelStyle: {
          fontSize: 10,
          fontWeight: '600',
        },
      }}
    >
      <Tab.Screen
        name="Mail"
        component={InboxRoute}
        options={{
          tabBarLabel: 'Mail',
          tabBarIcon: ({ color, size }: { color: string; size: number }) => (
            <MailIcon size={size} color={color} />
          ),
        }}
      />
      <Tab.Screen
        name="Calendar"
        component={CalendarScreen}
        options={{
          tabBarLabel: 'Calendar',
          tabBarIcon: ({ color, size }: { color: string; size: number }) => (
            <CalendarIcon size={size} color={color} />
          ),
        }}
      />
      <Tab.Screen
        name="People"
        component={PeopleScreen}
        options={{
          tabBarLabel: 'People',
          tabBarIcon: ({ color, size }: { color: string; size: number }) => (
            <PeopleIcon size={size} color={color} />
          ),
        }}
      />
      <Tab.Screen
        name="Files"
        component={FilesScreen}
        options={{
          tabBarLabel: 'Files',
          tabBarIcon: ({ color, size }: { color: string; size: number }) => (
            <FilesIcon size={size} color={color} />
          ),
        }}
      />
      <Tab.Screen
        name="Search"
        component={NotionSearchScreen}
        options={{
          // Hidden from the tab bar (Wave 66): the Inbox search pill is the one search entry.
          // The route stays so Quanty's "search for" action (quanty-navigation.ts) still lands here.
          tabBarLabel: 'Search',
          tabBarButton: () => null,
          tabBarItemStyle: { display: 'none' },
          tabBarIcon: ({ color, size }: { color: string; size: number }) => (
            <SearchIcon size={size} color={color} />
          ),
        }}
      />
      <Tab.Screen
        name="Apps"
        component={AppsTabPlaceholder}
        listeners={({ navigation }: { navigation: any }) => ({
          tabPress: (event: { preventDefault: () => void }) => {
            tabNavigation.current = navigation;
            const next = appsTabPress(appsOpen);
            if (next.preventDefault) event.preventDefault();
            setAppsOpen(next.open);
          },
        })}
        options={{
          tabBarLabel: 'Apps',
          tabBarAccessibilityLabel: 'Apps, open the Quant apps list',
          tabBarIcon: ({ color, size }: { color: string; size: number }) => (
            <AppsIcon size={size} color={color} />
          ),
        }}
      />
      <Tab.Screen
        name="Settings"
        component={NotionSettingsScreen}
        options={{
          // Hidden from the tab bar (Outlook-style); reached from the folder drawer gear/avatar.
          tabBarLabel: 'Settings',
          tabBarButton: () => null,
          tabBarItemStyle: { display: 'none' },
          tabBarIcon: ({ color, size }: { color: string; size: number }) => (
            <SettingsIcon size={size} color={color} />
          ),
        }}
      />
    </Tab.Navigator>
    <AppsSheet
      visible={appsOpen}
      onClose={() => setAppsOpen(false)}
      // Same real entry Settings uses (SettingsScreen.tsx "Quanty" row): Mail opens QuantyChatModal.
      onOpenQuanty={() => tabNavigation.current?.navigate('Mail', { openQuanty: true })}
      // Opens the existing hidden Settings tab over the current tab; history Back returns to it.
      onOpenSettings={() => tabNavigation.current?.navigate('Settings')}
    />
    </>
  );
}

export function MainTabNavigator() {
  return (
    <ScrollChromeProvider>
      <MainTabNavigatorInner />
    </ScrollChromeProvider>
  );
}

// ============================================================================
// Root Stack Navigator
// ============================================================================

export function RootNavigator() {
  const { colors } = useTheme();
  const styles = useStyles();
  const [isAuthenticated, setIsAuthenticated] = useState<boolean | null>(null);

  useEffect(() => {
    let isMounted = true;
    // Trust a stored token only after the server confirms it. A rejected token is
    // cleared by restoreSession; a network failure keeps the cached session (offline).
    apiClient
      .restoreSession()
      .then((user) => {
        if (isMounted) {
          setIsAuthenticated(!!user);
          if (user) void registerPushNotifications();
        }
      })
      .catch(async () => {
        const token = await storage.getAuthToken();
        if (isMounted) {
          setIsAuthenticated(!!token);
          if (token) void registerPushNotifications();
        }
      });

    const unsubscribe = storage.onAuthChange((token) => {
      if (isMounted) {
        setIsAuthenticated(!!token);
        if (token) void registerPushNotifications();
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, []);

  if (isAuthenticated === null) {
    return (
      <View style={[styles.screenContainer, styles.loadingCenter]}>
        <ActivityIndicator size="large" color={colors.accent} />
      </View>
    );
  }

  if (!isAuthenticated) {
    // Storing a session token notifies onAuthChange above, which switches to the app.
    return <OnboardingScreen />;
  }

  return (
    <Stack.Navigator
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: colors.background },
      }}
    >
      <Stack.Screen name="MainTabs" component={MainTabNavigator} />
      <Stack.Screen name="ThreadDetail" component={ThreadRoute} />
      <Stack.Screen name="EventDetail" component={EventDetailScreen} />
      <Stack.Screen name="EventEditor" component={EventEditorScreen} options={{ presentation: 'modal' }} />
      <Stack.Screen name="ContactDetail" component={ContactDetailScreen} />
      <Stack.Screen name="ContactEditor" component={ContactEditorScreen} options={{ presentation: 'modal' }} />
      <Stack.Screen name="FileViewer" component={FileViewerScreen} />
      <Stack.Screen
        name="Compose"
        component={ComposeRoute}
        options={{ presentation: 'modal' }}
      />
      <Stack.Screen
        name="AccountConnect"
        component={AccountConnectScreen}
        options={{ presentation: 'modal' }}
      />
    </Stack.Navigator>
  );
}

// ============================================================================
// Stylesheet
// ============================================================================

const useStyles = makeStyles((colors) => ({
  screenContainer: {
    flex: 1,
    backgroundColor: colors.background,
  },
  loadingCenter: {
    justifyContent: 'center',
    alignItems: 'center',
  },
}));
