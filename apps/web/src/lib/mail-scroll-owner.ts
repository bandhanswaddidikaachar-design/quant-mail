import {
  createScrollChromeState,
  mailPaneMode,
  resetScrollChromeState,
  stepScrollChrome,
  type ScrollChromeState,
} from './scroll-chrome';

/**
 * Who owns the phone chrome while a mail pane scrolls (Wave 67, coordinator #540/#542).
 *
 * This is the body of MailList's `useMailScrollChrome` effect, moved out of React so node tests can
 * drive it with fake DOM objects. Two ways it used to stay stuck are closed:
 * 1. A lock taken while an overlay was open (Quanty sheet in `.qm-dock`, compose, a menu) was only
 *    released by a mutation of the suite's direct children. Overlays that render deeper in the tree
 *    close without one, so the pane stayed `locked` and never hid the chrome again.
 * 2. A pane attached while it had no height started `inactive` and only class/attribute mutations
 *    re-checked it, not a later layout.
 * Fix: watch the overlay hosts' subtrees, and re-check ownership on scroll whenever the pane is not
 * `active` or `desktop`. The re-check returns early when nothing changed.
 */

export interface OwnerScroller {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  addEventListener(type: 'scroll', listener: () => void): void;
  removeEventListener(type: 'scroll', listener: () => void): void;
}

export interface OwnerShell {
  dataset: { module?: string; readerOpen?: string };
  querySelector(selector: string): unknown;
}

export interface OwnerApp {
  hidden: boolean;
  classList: { contains(token: string): boolean };
}

interface MediaLike {
  matches: boolean;
  addEventListener(type: 'change', listener: () => void): void;
  removeEventListener(type: 'change', listener: () => void): void;
}

interface ObserverLike {
  observe(target: never, options: MutationObserverInit): void;
  disconnect(): void;
}

export interface OwnerEnv {
  matchMedia(query: string): MediaLike;
  createObserver(callback: () => void): ObserverLike;
  doc: {
    hidden: boolean;
    addEventListener(type: 'visibilitychange', listener: () => void): void;
    removeEventListener(type: 'visibilitychange', listener: () => void): void;
  };
}

/** Anything open that holds the phone chrome visible. These may render anywhere in the suite. */
export const CHROME_LOCK_SELECTOR = '[aria-modal="true"], .qc-root, .qm-ctx-menu, .qm-me-menu';

/** Containers whose contents open and close overlays without touching the suite's direct children. */
export const OVERLAY_HOSTS = ['.qm-topbar', '.qm-dock'] as const;

export interface AttachOptions {
  pane: 'list' | 'reader';
  el: OwnerScroller;
  shell: OwnerShell;
  app: OwnerApp;
  locked: boolean;
  state: { current: ScrollChromeState };
  canInteract: { current: boolean };
  report: (hidden: boolean) => void;
  interrupt?: () => void;
  /**
   * False keeps the phone chrome (sticky header, folder chips, tab bar) in place while this pane scrolls:
   * ownership, `canInteract` and lock handling stay the same, but a scroll never reports a hide. The
   * Inbox list passes false. Defaults to true, which is the Wave 67 hide-on-scroll behaviour.
   */
  retractChrome?: boolean;
  env: OwnerEnv;
}

/** Starts watching; returns the cleanup and a function the hook calls when the shell's chrome state
 * changes behind the controller's back (verify-2 #543: MailApp forces chrome shown when a sheet
 * opens or closes, while this controller may still hold `hidden: true`). */
export function attachMailScrollChrome(options: AttachOptions): { cleanup: () => void; shellShown: () => void } {
  const { pane, el, shell, app, locked, state, canInteract, report, interrupt, env } = options;
  const retractChrome = options.retractChrome ?? true;
  const phone = env.matchMedia('(max-width: 767px)');
  let mode: ReturnType<typeof mailPaneMode> | undefined;

  const syncOwner = () => {
    const next = mailPaneMode(pane, {
      module: shell.dataset.module,
      readerOpen: shell.dataset.readerOpen === 'true',
      phone: phone.matches,
      visible: !env.doc.hidden && !app.hidden && el.clientHeight > 0,
      locked: locked || app.classList.contains('nav-drawer-open') || !!shell.querySelector(CHROME_LOCK_SELECTOR),
    });
    if (next === mode) return;
    mode = next;
    canInteract.current = mode === 'active' || mode === 'desktop';
    interrupt?.();
    const offset = Math.min(el.scrollTop, el.scrollHeight - el.clientHeight);
    state.current = resetScrollChromeState(state.current, offset);
    if (mode === 'active' || mode === 'locked') report(false);
  };

  const onScroll = () => {
    // A lock or a zero height can clear without any mutation the observers see. Re-check before
    // trusting a non-active mode; desktop changes only through the media query listener.
    if (mode !== 'active' && mode !== 'desktop') syncOwner();
    if (mode !== 'active' || !el.clientHeight || !retractChrome) return;
    const prev = state.current;
    const next = stepScrollChrome(prev, el.scrollTop, { maxScrollTop: el.scrollHeight - el.clientHeight });
    state.current = next;
    if (next.hidden !== prev.hidden) report(next.hidden);
  };

  syncOwner();
  const observer = env.createObserver(syncOwner);
  observer.observe(shell as never, { childList: true, attributeFilter: ['data-module', 'data-reader-open'] });
  observer.observe(app as never, { attributeFilter: ['class', 'hidden'] });
  for (const selector of OVERLAY_HOSTS) {
    const host = shell.querySelector(selector);
    if (host) observer.observe(host as never, { childList: true, subtree: true });
  }
  env.doc.addEventListener('visibilitychange', syncOwner);
  phone.addEventListener('change', syncOwner);
  el.addEventListener('scroll', onScroll);
  return {
    cleanup: () => {
      observer.disconnect();
      env.doc.removeEventListener('visibilitychange', syncOwner);
      phone.removeEventListener('change', syncOwner);
      el.removeEventListener('scroll', onScroll);
    },
    // The shell showed the chrome on its own. Rebase at the current offset so the next scroll down
    // is measured from here and reports a fresh hide, instead of matching a stale `hidden: true`.
    shellShown: () => {
      if (!state.current.hidden) return;
      const offset = Math.min(el.scrollTop, el.scrollHeight - el.clientHeight);
      state.current = { ...resetScrollChromeState(state.current, offset), lastToggleAt: undefined };
    },
  };
}

/**
 * True when the shell's force-show counter advanced since the last render. The first value (no
 * previous) and an unchanged or missing value never resync, so a plain re-render cannot reset a
 * controller mid-scroll (verify-2 #552).
 */
export function shouldResyncOnEpoch(previous: number | undefined, next: number | undefined): boolean {
  return typeof previous === 'number' && typeof next === 'number' && next !== previous;
}

export { createScrollChromeState };
