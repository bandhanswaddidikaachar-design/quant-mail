import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chromeAttribute,
  createChromeVisibilityState,
  createScrollChromeState,
  forceChromeShown,
  reportChromeHidden,
  syncChromeSuppression,
  type ChromeVisibilityState,
} from './scroll-chrome';
import { attachMailScrollChrome, CHROME_LOCK_SELECTOR, shouldResyncOnEpoch } from './mail-scroll-owner';

/**
 * Wave 68 P0 (coordinator #578/#580): a hide the list reported while the shell was suppressing the
 * chrome (a sheet still open or closing) must not apply later as a stale hide. These tests drive the
 * real scroll controller and the real atomic shell transitions (`reportChromeHidden`,
 * `syncChromeSuppression`, `forceChromeShown`, `chromeAttribute` from scroll-chrome.ts): the suite
 * attribute and the clear edge come from those production helpers, not a test-local copy.
 */
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

function rig(options: { forceShowOnClear: boolean }) {
  const listeners: Array<() => void> = [];
  let observer: (() => void) | null = null;
  let modalInDom = false;
  const el = {
    scrollTop: 0,
    scrollHeight: 665 + 3000,
    clientHeight: 665,
    addEventListener: (_type: 'scroll', listener: () => void) => listeners.push(listener),
    removeEventListener: () => undefined,
  };
  const shell = {
    dataset: { module: 'mail' } as { module?: string; readerOpen?: string },
    querySelector: (selector: string) =>
      selector === CHROME_LOCK_SELECTOR ? (modalInDom ? {} : null) : selector === '.qm-dock' || selector === '.qm-topbar' ? {} : null,
  };
  const state = { current: createScrollChromeState() };
  let shellState: ChromeVisibilityState = createChromeVisibilityState(false);
  let seenEpoch: number | undefined = shellState.epoch;
  const handle = attachMailScrollChrome({
    pane: 'list',
    el,
    shell,
    app: { hidden: false, classList: { contains: () => false } },
    locked: false,
    state,
    canInteract: { current: true },
    report: (hidden) => {
      shellState = reportChromeHidden(shellState, hidden);
    },
    env: {
      matchMedia: () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }),
      createObserver: (callback) => {
        observer = callback;
        return { observe: () => undefined, disconnect: () => undefined };
      },
      doc: { hidden: false, addEventListener: () => undefined, removeEventListener: () => undefined },
    },
  });
  /** MailList's layout epoch effect: rebase only when the shell's epoch changed. */
  const renderList = () => {
    if (shouldResyncOnEpoch(seenEpoch, shellState.epoch)) handle.shellShown();
    seenEpoch = shellState.epoch;
  };
  const syncSuppressed = (now: boolean) => {
    if (!options.forceShowOnClear) {
      // Old behaviour: suppression clears but nothing consumes a held-back hide.
      shellState = { ...shellState, suppressed: now };
      return;
    }
    shellState = syncChromeSuppression(shellState, now);
    renderList();
  };
  const scroll = (delta: number) => {
    const target = Math.max(0, el.scrollTop + delta);
    const step = delta > 0 ? 20 : -20;
    while (el.scrollTop !== target) {
      el.scrollTop = Math.abs(target - el.scrollTop) < 20 ? target : el.scrollTop + step;
      vi.advanceTimersByTime(16);
      listeners.forEach((listener) => listener());
    }
  };
  return {
    el,
    state,
    scroll,
    /** What the user actually sees: the suite attribute from the shell's own rule. */
    suiteHidden: () => chromeAttribute(shellState.hidden, shellState.suppressed) === 'true',
    get epoch() { return shellState.epoch; },
    openSheet: () => {
      syncSuppressed(true);
      modalInDom = true;
      observer?.();
    },
    /** The sheet's dialog leaves the DOM (close animation done) but the shell flag is still true. */
    sheetDomGone: () => {
      modalInDom = false;
    },
    /** The shell flag clears late (the race in #578). */
    clearSuppression: () => {
      syncSuppressed(false);
    },
    /** A stale force-show while a sheet is open, as repeated renders used to do. */
    forceShow: () => {
      shellState = forceChromeShown(shellState);
      renderList();
    },
  };
}

describe('stale hide reported while the shell suppressed the chrome (#578, #580)', () => {
  it('the list reports hide while suppressed; on clear the shell forces show once, then down hides and up shows', () => {
    const r = rig({ forceShowOnClear: true });
    r.openSheet();
    expect(r.state.current.hidden).toBe(false);
    r.openSheet(); // repeated open while suppressed is an identity transition
    expect(r.epoch).toBe(0);
    r.sheetDomGone();
    // The user scrolls while the shell flag is still true: the list hides, the suite does not.
    r.scroll(600);
    expect(r.state.current.hidden).toBe(true);
    expect(r.suiteHidden()).toBe(false);
    // Suppression clears: one forced show, one epoch bump, controller rebased. Nothing stale appears.
    r.clearSuppression();
    expect(r.epoch).toBe(1);
    expect(r.suiteHidden()).toBe(false);
    expect(r.state.current.hidden).toBe(false);
    r.scroll(-200);
    expect(r.suiteHidden()).toBe(false);
    r.scroll(600);
    expect(r.suiteHidden()).toBe(true);
    r.scroll(-200);
    expect(r.suiteHidden()).toBe(false);
  });

  it('negative control: clearing without the sync transition applies the stale hide with no gesture; up reveals it', () => {
    const r = rig({ forceShowOnClear: false });
    r.openSheet();
    r.sheetDomGone();
    r.scroll(600);
    r.clearSuppression();
    // The stale hide appears with no gesture: the #578 symptom.
    expect(r.suiteHidden()).toBe(true);
    r.scroll(-200);
    expect(r.suiteHidden()).toBe(false);
  });

  it('a forced show while visible at a nonzero offset does not bump or reset a scroll in progress', () => {
    const r = rig({ forceShowOnClear: true });
    r.scroll(40); // shown, within the top threshold, genuinely nonzero
    const before = { ...r.state.current };
    expect(r.state.current.hidden).toBe(false);
    expect(r.state.current.lastY).toBe(40);
    r.openSheet();
    r.sheetDomGone();
    r.clearSuppression();
    expect(r.epoch).toBe(0);
    expect(r.state.current).toMatchObject({ hidden: false, lastY: before.lastY, accum: before.accum });
    r.scroll(600);
    expect(r.suiteHidden()).toBe(true);
  });

  it('after an upward reveal at a nonzero offset, closing a sheet leaves the first down scroll free to hide', () => {
    const r = rig({ forceShowOnClear: true });
    r.scroll(600);
    expect(r.suiteHidden()).toBe(true);
    r.scroll(-200); // shown at offset 400
    expect(r.suiteHidden()).toBe(false);
    const shownY = r.state.current.lastY;
    r.openSheet();
    r.sheetDomGone();
    r.clearSuppression();
    expect(r.epoch).toBe(0);
    expect(r.state.current.lastY).toBe(shownY);
    r.scroll(100);
    expect(r.state.current.hidden).toBe(true);
    expect(r.suiteHidden()).toBe(true);
    r.scroll(-100);
    expect(r.suiteHidden()).toBe(false);
  });

  it('opening a sheet while hidden consumes the hide once (even through repeated forceShow) and the next down hides again', () => {
    const r = rig({ forceShowOnClear: true });
    r.scroll(600);
    expect(r.suiteHidden()).toBe(true);
    r.openSheet();
    expect(r.epoch).toBe(1);
    expect(r.suiteHidden()).toBe(false);
    expect(r.state.current.hidden).toBe(false);
    r.forceShow();
    r.forceShow();
    expect(r.epoch).toBe(1);
    r.sheetDomGone();
    r.clearSuppression();
    expect(r.epoch).toBe(1);
    r.scroll(100);
    expect(r.suiteHidden()).toBe(true);
    r.scroll(-100);
    expect(r.suiteHidden()).toBe(false);
  });
});

describe('shell rules the test relies on (production helpers)', () => {
  it('holds a reported hide back while suppressed and shows it only when not suppressed', () => {
    expect(chromeAttribute(true, true)).toBeUndefined();
    expect(chromeAttribute(true, false)).toBe('true');
    expect(chromeAttribute(false, false)).toBeUndefined();
  });

  it('treats suppression changes as idempotent atomic transitions', () => {
    const base = createChromeVisibilityState(false);
    expect(syncChromeSuppression(base, false)).toBe(base);
    const open = syncChromeSuppression(base, true);
    expect(open).toEqual({ hidden: false, epoch: 0, suppressed: true });
    expect(syncChromeSuppression(open, true)).toBe(open);
    expect(syncChromeSuppression(open, false)).toEqual({ hidden: false, epoch: 0, suppressed: false });
  });
});
