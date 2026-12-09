'use client';

import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface DialogEntry {
  token: symbol;
  panelRef: RefObject<HTMLElement | null>;
}

// Tracks stacked active dialogs so nested modals (e.g. ConfirmDialog or RuleDialog inside
// SettingsModal) own Escape and Tab without closing or trapping the parent dialog behind them.
const activeDialogStack: DialogEntry[] = [];

/**
 * Modal focus handling: moves focus into the panel on mount, closes on Escape,
 * keeps Tab inside the panel, and returns focus to the opener on unmount.
 * Pass `active: false` while the panel is rendered but closed (e.g. hidden with CSS)
 * so it neither grabs focus nor listens for keys.
 */
export function useDialogFocus(
  panelRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  initialFocusSelector = 'input, textarea, select',
  active = true,
): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!active) return;
    const token = Symbol();
    activeDialogStack.push({ token, panelRef });
    const previous = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    const candidates = panel ? Array.from(panel.querySelectorAll<HTMLElement>(initialFocusSelector)) : [];
    const first = candidates.find((el) => el.offsetParent !== null);
    (first ?? panel)?.focus();

    function onKey(event: KeyboardEvent) {
      if (activeDialogStack[activeDialogStack.length - 1]?.token !== token) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== 'Tab' || !panel) return;
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null,
      );
      const head = focusable[0];
      const tail = focusable[focusable.length - 1];
      if (!head || !tail) {
        event.preventDefault();
        return;
      }
      const activeEl = document.activeElement;
      if (event.shiftKey && (activeEl === head || activeEl === panel)) {
        event.preventDefault();
        tail.focus();
      } else if (!event.shiftKey && activeEl === tail) {
        event.preventDefault();
        head.focus();
      } else if (activeEl && !panel.contains(activeEl)) {
        event.preventDefault();
        head.focus();
      }
    }

    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      const idx = activeDialogStack.findIndex((entry) => entry.token === token);
      if (idx !== -1) activeDialogStack.splice(idx, 1);
      if (previous?.isConnected) {
        previous.focus();
      } else {
        activeDialogStack[activeDialogStack.length - 1]?.panelRef.current?.focus();
      }
    };
    // Runs once per active lifecycle; onClose and panelRef are read through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
}
