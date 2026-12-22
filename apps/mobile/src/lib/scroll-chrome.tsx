import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { rn } from './mail-utils';
import { createMobileScrollChromeState, stepMobileScrollChrome } from './scroll-chrome-core';
export * from './scroll-chrome-core';

export interface ChromeScrollHandlers {
  onScroll: (event: any) => void;
  onScrollBeginDrag: (event: any) => void;
  onLayout: (event: any) => void;
  onContentSizeChange: (width: number, height: number) => void;
  scrollEventThrottle: number;
}

/** Inactive tabs can still emit scroll events, especially during momentum and layout changes. */
export function useTabScrollChrome(locked: boolean, scope: string): ChromeScrollHandlers {
  const { setChromeHidden } = useScrollChrome();
  const state = useRef(createMobileScrollChromeState());
  const active = useRef(false);
  const keyboard = useRef(false);
  const userScrolled = useRef(false);
  const measured = useRef({ contentHeight: 0, layoutHeight: 0 });

  useFocusEffect(useCallback(() => {
    active.current = true;
    const reset = () => {
      if (!active.current) return;
      userScrolled.current = false;
      state.current = stepMobileScrollChrome(state.current, state.current.lastY, true);
      setChromeHidden(false);
    };
    keyboard.current = !!rn.Keyboard.isVisible?.();
    reset();
    const show = rn.Keyboard.addListener('keyboardDidShow', () => { keyboard.current = true; reset(); });
    const hide = rn.Keyboard.addListener('keyboardDidHide', () => { keyboard.current = false; reset(); });
    return () => {
      active.current = false;
      show.remove();
      hide.remove();
    };
  }, [locked, scope, setChromeHidden]));

  const step = useCallback((offset: number) => {
    if (!active.current) return;
    const next = stepMobileScrollChrome(state.current, offset, {
      lockedVisible: locked || keyboard.current || !userScrolled.current,
      ...measured.current,
    });
    if (state.current.hidden !== next.hidden) setChromeHidden(next.hidden);
    state.current = next;
  }, [locked, setChromeHidden]);

  // Some Android scroll events omit contentSize. Also reveal when a list
  // becomes short without an intervening scroll event (filter, delete, resize).
  const onLayout = useCallback(({ nativeEvent }: any) => {
    measured.current.layoutHeight = nativeEvent.layout.height;
    step(state.current.lastY);
  }, [step]);
  const onContentSizeChange = useCallback((_width: number, height: number) => {
    measured.current.contentHeight = height;
    step(state.current.lastY);
  }, [step]);
  const onScroll = useCallback(({ nativeEvent }: any) => {
    if (!active.current) return;
    const sizes = measured.current;
    sizes.contentHeight = nativeEvent.contentSize?.height ?? sizes.contentHeight;
    sizes.layoutHeight = nativeEvent.layoutMeasurement?.height ?? sizes.layoutHeight;
    step(nativeEvent.contentOffset.y);
  }, [step]);
  const onScrollBeginDrag = useCallback((event: any) => {
    if (!active.current) return;
    // Ignore programmatic initial positioning (notably TimeGrid's scroll to 7am).
    if (!userScrolled.current) onScroll(event);
    userScrolled.current = true;
  }, [onScroll]);
  return { onScroll, onScrollBeginDrag, onLayout, onContentSizeChange, scrollEventThrottle: 16 };
}

interface ScrollChromeContextValue {
  tabBarHeight: number;
  setTabBarHeight: (height: number) => void;
  chromeHidden: boolean;
  chromeAnim: any;
  setChromeHidden: (hidden: boolean) => void;
}

const fallbackAnim = new rn.Animated.Value(0);
const ScrollChromeContext = createContext<ScrollChromeContextValue>({
  tabBarHeight: 0,
  setTabBarHeight: () => {},
  chromeHidden: false,
  chromeAnim: fallbackAnim,
  setChromeHidden: () => {},
});

export function ScrollChromeProvider({ children }: { children: React.ReactNode }): React.ReactNode {
  const insets = useSafeAreaInsets();
  const [tabBarHeight, setTabBarHeight] = useState(49 + insets.bottom);
  const [chromeHidden, setChromeHiddenState] = useState(false);
  const chromeAnim = useRef(new rn.Animated.Value(0)).current;
  const hiddenRef = useRef(false);

  const setChromeHidden = useCallback(
    (next: boolean) => {
      if (hiddenRef.current === next) return;
      hiddenRef.current = next;
      setChromeHiddenState(next);
      rn.Animated.timing(chromeAnim, {
        toValue: next ? 1 : 0,
        duration: 210,
        useNativeDriver: true,
      }).start();
    },
    [chromeAnim],
  );

  const value = useMemo(
    () => ({ chromeHidden, chromeAnim, setChromeHidden, tabBarHeight, setTabBarHeight }),
    [chromeAnim, chromeHidden, setChromeHidden, tabBarHeight],
  );

  return <ScrollChromeContext.Provider value={value}>{children}</ScrollChromeContext.Provider>;
}

export function useScrollChrome(): ScrollChromeContextValue {
  return useContext(ScrollChromeContext);
}
