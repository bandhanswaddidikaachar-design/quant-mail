/**
 * QuantMail Mobile - Theme runtime.
 * Light, dark and high-contrast palettes with the same keys as theme/colors.ts.
 * Preference source of truth: GET/PUT /v1/prefs { theme, highContrast }, mirrored locally.
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, StyleSheet, useColorScheme } from 'react-native';
import { colors as darkBase } from './colors';
import {
  fetchPrefs,
  readCachedThemePrefs,
  savePrefs,
  ThemePref,
  ThemePrefs,
  writeCachedThemePrefs,
} from '../lib/api-settings';
import { storage } from '../lib/storage';

type Widen<T> = { [K in keyof T]: T[K] extends string ? string : Widen<T[K]> };

/** Palette shape shared by every scheme. Same keys as `colors`, string-typed values. */
export type ThemeColors = Widen<typeof darkBase>;
export type ColorScheme = 'light' | 'dark';
export type { ThemePref, ThemePrefs };

export const darkColors: ThemeColors = darkBase;

export const lightColors: ThemeColors = {
  background: '#FFFFFF',
  surface: '#F5F5F5',
  surfaceElevated: '#FFFFFF',
  surfaceHover: '#F0F0F0',
  surfaceActive: '#E6E6E6',

  border: '#E0E0E0',
  borderSubtle: '#EDEDED',
  borderFocus: '#0F6CBD',

  text: '#242424',
  textSecondary: '#424242',
  muted: '#707070',
  textDisabled: '#BDBDBD',
  textInverse: '#FFFFFF',

  accent: '#0F6CBD',
  accentHover: '#115EA3',
  accentSubtle: 'rgba(15, 108, 189, 0.10)',

  secondaryAccent: '#E66E00',
  secondaryAccentHover: '#CC6200',
  secondaryAccentSubtle: 'rgba(230, 110, 0, 0.12)',

  brand: '#0F6CBD',
  brandHover: '#115EA3',
  brandPressed: '#0C3B5E',
  brandSubtle: 'rgba(15, 108, 189, 0.10)',
  onBrand: '#FFFFFF',
  headerBackground: '#0F6CBD',
  headerText: '#FFFFFF',
  headerTextSecondary: 'rgba(255, 255, 255, 0.85)',
  headerChip: 'rgba(255, 255, 255, 0.18)',
  tabBarBackground: '#FAFAFA',
  tabBarActive: '#0F6CBD',
  tabBarInactive: '#616161',
  selected: 'rgba(15, 108, 189, 0.10)',
  unread: '#0F6CBD',
  flag: '#C4314B',
  pin: '#0F6CBD',

  success: '#107C10',
  successSubtle: 'rgba(16, 124, 16, 0.10)',
  warning: '#BC4B09',
  warningSubtle: 'rgba(188, 75, 9, 0.10)',
  danger: '#C4314B',
  dangerSubtle: 'rgba(196, 49, 75, 0.10)',
  info: '#0F6CBD',

  swipeArchive: '#107C10',
  swipeDelete: '#C4314B',
  swipeFlag: '#C0821E',
  swipeRead: '#0F6CBD',
  swipeSnooze: '#5B5FC7',
  swipeMove: '#616161',

  categories: {
    PRIMARY: '#0F6CBD',
    UPDATES: '#5C2E91',
    SOCIAL: '#C239B3',
    PROMOTIONS: '#107C10',
    FORUMS: '#CA5010',
  },

  security: {
    legitimate: '#107C10',
    suspicious: '#BC4B09',
    phishing: '#C4314B',
    moxVerified: '#E66E00',
    dkimValid: '#107C10',
    neutral: '#707070',
  },

  overlay: 'rgba(0, 0, 0, 0.40)',
  modalBackground: '#FFFFFF',
};

export const darkHighContrastColors: ThemeColors = {
  ...darkColors,
  surface: '#0A0A0A',
  border: '#8F8F8F',
  borderSubtle: '#666666',
  borderFocus: '#7AB8FF',
  text: '#FFFFFF',
  textSecondary: '#E6E6E6',
  muted: '#C7C7C7',
  textDisabled: '#8F8F8F',
  accent: '#7AB8FF',
  accentHover: '#9ECBFF',
  brand: '#7AB8FF',
  brandHover: '#9ECBFF',
  headerBackground: '#000000',
  headerTextSecondary: '#E6E6E6',
  tabBarBackground: '#000000',
  tabBarActive: '#7AB8FF',
  tabBarInactive: '#C7C7C7',
  unread: '#7AB8FF',
  pin: '#7AB8FF',
  success: '#6CCB5F',
  warning: '#FFE14D',
  danger: '#FF7A85',
  info: '#7AB8FF',
};

export const lightHighContrastColors: ThemeColors = {
  ...lightColors,
  surface: '#EFEFEF',
  border: '#5C5C5C',
  borderSubtle: '#8F8F8F',
  borderFocus: '#003966',
  text: '#000000',
  textSecondary: '#1F1F1F',
  muted: '#3D3D3D',
  textDisabled: '#6E6E6E',
  accent: '#0A4F8C',
  accentHover: '#003966',
  brand: '#0A4F8C',
  brandHover: '#003966',
  headerBackground: '#0A4F8C',
  headerTextSecondary: '#FFFFFF',
  tabBarActive: '#0A4F8C',
  tabBarInactive: '#1F1F1F',
  unread: '#0A4F8C',
  pin: '#0A4F8C',
  success: '#0B5A0B',
  warning: '#8A3707',
  danger: '#A4262C',
  info: '#0A4F8C',
};

export function paletteFor(scheme: ColorScheme, highContrast: boolean): ThemeColors {
  if (scheme === 'light') return highContrast ? lightHighContrastColors : lightColors;
  return highContrast ? darkHighContrastColors : darkColors;
}

export interface ThemeContextValue {
  colors: ThemeColors;
  scheme: ColorScheme;
  prefs: ThemePrefs;
  setTheme: (theme: ThemePref) => Promise<void>;
  setHighContrast: (enabled: boolean) => Promise<void>;
}

const DEFAULT_PREFS: ThemePrefs = { theme: 'system', highContrast: false };

const ThemeContext = createContext<ThemeContextValue>({
  colors: darkColors,
  scheme: 'dark',
  prefs: DEFAULT_PREFS,
  setTheme: async () => undefined,
  setHighContrast: async () => undefined,
});

export function ThemeProvider({ children }: { children: React.ReactNode }): React.ReactNode {
  const systemScheme = useColorScheme();
  const [prefs, setPrefs] = useState<ThemePrefs>(DEFAULT_PREFS);
  const prefsRef = useRef<ThemePrefs>(prefs);
  prefsRef.current = prefs;
  const [systemHighContrast, setSystemHighContrast] = useState(false);
  const explicitHighContrast = useRef(false);

  const applyRemote = useCallback(async () => {
    try {
      // Signed out: /v1/prefs would only 401. onAuthChange re-runs this after sign-in.
      if (!(await storage.getAuthToken())) return;
      const remote = await fetchPrefs();
      const next: ThemePrefs = {
        theme: isThemePref(remote.theme) ? remote.theme : 'system',
        highContrast: typeof remote.highContrast === 'boolean' ? remote.highContrast : false,
      };
      explicitHighContrast.current = typeof remote.highContrast === 'boolean';
      setPrefs(next);
      await writeCachedThemePrefs(next);
    } catch {
      // Offline or signed out: keep the locally cached preference.
    }
  }, []);

  useEffect(() => {
    let alive = true;
    readCachedThemePrefs().then((cached) => {
      if (alive && cached) {
        // Only an explicit "on" is known from the cache; "off" may just be the default.
        explicitHighContrast.current = cached.highContrast;
        prefsRef.current = cached;
        setPrefs(cached);
      }
    });
    applyRemote();
    const check = AccessibilityInfo.isHighTextContrastEnabled;
    if (check) {
      check()
        .then((on) => alive && setSystemHighContrast(!!on))
        .catch(() => undefined);
    }
    const unsubscribe = storage.onAuthChange((token) => {
      if (token) applyRemote();
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [applyRemote]);

  // Writes to PUT /v1/prefs first, then mirrors the accepted value locally. A failed save
  // rolls back the optimistic state/cache and rejects so the caller can show an error
  // instead of leaving a local choice that looks synced.
  const persist = useCallback(async (patch: Partial<ThemePrefs>) => {
    const previous = prefsRef.current;
    const merged: ThemePrefs = { ...previous, ...patch };
    prefsRef.current = merged;
    setPrefs(merged);
    try {
      await savePrefs(patch);
    } catch (err) {
      prefsRef.current = previous;
      setPrefs(previous);
      try {
        await writeCachedThemePrefs(previous);
      } catch {
        // Best-effort cache restore; the in-memory rollback above already happened.
      }
      throw err;
    }
    try {
      await writeCachedThemePrefs(merged);
    } catch {
      // The server accepted the change; the cache is only a local mirror.
    }
  }, []);

  const setTheme = useCallback((theme: ThemePref) => persist({ theme }), [persist]);
  const setHighContrast = useCallback(
    (enabled: boolean) => {
      const previousExplicit = explicitHighContrast.current;
      explicitHighContrast.current = true;
      return persist({ highContrast: enabled }).catch((err) => {
        explicitHighContrast.current = previousExplicit;
        throw err;
      });
    },
    [persist]
  );

  const scheme: ColorScheme =
    prefs.theme === 'system' ? (systemScheme === 'light' ? 'light' : 'dark') : prefs.theme;
  const highContrast = explicitHighContrast.current ? prefs.highContrast : prefs.highContrast || systemHighContrast;

  const value = useMemo<ThemeContextValue>(
    () => ({ colors: paletteFor(scheme, highContrast), scheme, prefs, setTheme, setHighContrast }),
    [scheme, highContrast, prefs, setTheme, setHighContrast]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}

/**
 * Builds a themed style hook:
 *   const useStyles = makeStyles((c, scheme) => ({ root: { backgroundColor: c.background } }));
 *   const styles = useStyles();
 */
export function makeStyles<T extends Record<string, any>>(
  factory: (c: ThemeColors, scheme: ColorScheme) => T
): () => T {
  return function useThemedStyles(): T {
    const { colors, scheme } = useTheme();
    return useMemo(() => StyleSheet.create(factory(colors, scheme)), [colors, scheme]);
  };
}

function isThemePref(value: unknown): value is ThemePref {
  return value === 'system' || value === 'light' || value === 'dark';
}
