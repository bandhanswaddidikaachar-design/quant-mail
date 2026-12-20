import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { rn } from './mail-utils';

export const MOBILE_SCROLL_HIDE_TOP_PX = 48;
export const MOBILE_SCROLL_DELTA_HIDE_PX = 18;
export const MOBILE_SCROLL_DELTA_SHOW_PX = 12;

export interface MobileScrollChromeState {
  hidden: boolean;
  lastY: number;
  accum: number;
}

export function createMobileScrollChromeState(): MobileScrollChromeState {
  return { hidden: false, lastY: 0, accum: 0 };
}

export function stepMobileScrollChrome(
  state: MobileScrollChromeState,
  rawOffsetY: number,
  lockedVisible: boolean,
): MobileScrollChromeState {
  const offsetY = Number.isFinite(rawOffsetY) ? Math.max(0, rawOffsetY) : 0;
  if (lockedVisible || offsetY <= MOBILE_SCROLL_HIDE_TOP_PX) {
    return { hidden: false, lastY: offsetY, accum: 0 };
  }
  const delta = offsetY - state.lastY;
  if (Math.abs(delta) < 2) return state;

  if (delta > 0) {
    const accum = state.accum > 0 ? state.accum + delta : delta;
    if (!state.hidden && accum >= MOBILE_SCROLL_DELTA_HIDE_PX) {
      return { hidden: true, lastY: offsetY, accum: 0 };
    }
    return { hidden: state.hidden, lastY: offsetY, accum };
  }
  const accum = state.accum < 0 ? state.accum + delta : delta;
  if (state.hidden && -accum >= MOBILE_SCROLL_DELTA_SHOW_PX) {
    return { hidden: false, lastY: offsetY, accum: 0 };
  }
  return { hidden: state.hidden, lastY: offsetY, accum };
}

interface ScrollChromeContextValue {
  chromeHidden: boolean;
  chromeAnim: any;
  setChromeHidden: (hidden: boolean) => void;
}

const fallbackAnim = new rn.Animated.Value(0);
const ScrollChromeContext = createContext<ScrollChromeContextValue>({
  chromeHidden: false,
  chromeAnim: fallbackAnim,
  setChromeHidden: () => {},
});

export function ScrollChromeProvider({ children }: { children: React.ReactNode }): React.ReactNode {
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
    () => ({ chromeHidden, chromeAnim, setChromeHidden }),
    [chromeAnim, chromeHidden, setChromeHidden],
  );

  return <ScrollChromeContext.Provider value={value}>{children}</ScrollChromeContext.Provider>;
}

export function useScrollChrome(): ScrollChromeContextValue {
  return useContext(ScrollChromeContext);
}
