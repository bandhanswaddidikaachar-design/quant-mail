import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createScrollChromeState, SCROLL_RECLAIM_PX } from './scroll-chrome';
import { attachMailScrollChrome, CHROME_LOCK_SELECTOR, OVERLAY_HOSTS, shouldResyncOnEpoch } from './mail-scroll-owner';

/** Minimal fake DOM: a scroller, a suite shell whose overlays can come and go, and an app root. */
function harness(options: { pane?: 'list' | 'reader'; clientHeight?: number; scrollHeight?: number; overlay?: boolean; phone?: boolean; retractChrome?: boolean } = {}) {
  const listeners: Array<() => void> = [];
  const observed: Array<{ target: unknown; options: MutationObserverInit }> = [];
  let observerCallback: (() => void) | null = null;
  let overlayOpen = options.overlay ?? false;
  const dock = { id: 'dock' };
  const topbar = { id: 'topbar' };
  const el = {
    scrollTop: 0,
    scrollHeight: options.scrollHeight ?? 1000,
    clientHeight: options.clientHeight ?? 665,
    addEventListener: (_type: 'scroll', listener: () => void) => listeners.push(listener),
    removeEventListener: () => undefined,
  };
  const shell = {
    dataset: { module: 'mail', readerOpen: options.pane === 'reader' ? 'true' : undefined } as { module?: string; readerOpen?: string },
    querySelector: (selector: string) => {
      if (selector === CHROME_LOCK_SELECTOR) return overlayOpen ? {} : null;
      if (selector === '.qm-dock') return dock;
      if (selector === '.qm-topbar') return topbar;
      return null;
    },
  };
  const app = { hidden: false, classList: { contains: () => false } };
  const reports: boolean[] = [];
  const state = { current: createScrollChromeState() };
  let clock = 1000;
  const env = {
    matchMedia: () => ({ matches: options.phone ?? true, addEventListener: () => undefined, removeEventListener: () => undefined }),
    createObserver: (callback: () => void) => {
      observerCallback = callback;
      return { observe: (target: never, opts: MutationObserverInit) => observed.push({ target, options: opts }), disconnect: () => undefined };
    },
    doc: { hidden: false, addEventListener: () => undefined, removeEventListener: () => undefined },
  };
  const realNow = Date.now;
  const handle = attachMailScrollChrome({
    pane: options.pane ?? 'list',
    el,
    shell,
    app,
    locked: false,
    state,
    canInteract: { current: true },
    report: (hidden) => reports.push(hidden),
    retractChrome: options.retractChrome,
    env,
  });
  /** Scroll in small steps like a finger pan, advancing a fake clock so cooldowns are honoured. */
  const scrollTo = (target: number) => {
    Date.now = () => clock;
    try {
      const step = target > el.scrollTop ? 20 : -20;
      while (el.scrollTop !== target) {
        el.scrollTop = Math.abs(target - el.scrollTop) < 20 ? target : el.scrollTop + step;
        clock += 16;
        listeners.forEach((listener) => listener());
      }
    } finally {
      Date.now = realNow;
    }
  };
  /** Emit one scroll sample at an exact offset (e.g. a fractional browser scrollTop at the end). */
  const emitAt = (target: number) => {
    Date.now = () => clock;
    try {
      el.scrollTop = target;
      clock += 16;
      listeners.forEach((listener) => listener());
    } finally {
      Date.now = realNow;
    }
  };
  return {
    el,
    reports,
    observed,
    dock,
    topbar,
    scrollTo,
    emitAt,
    setOverlay: (open: boolean) => { overlayOpen = open; },
    mutate: () => observerCallback?.(),
    shellShown: handle.shellShown,
    cleanup: handle.cleanup,
    state,
  };
}

const hides = (reports: boolean[]) => reports.filter((hidden) => hidden).length;

describe('mail scroll owner: hide on scroll down, reveal on scroll up', () => {
  it('cold load, no overlay ever opened: a 335px-overflow list hides then reveals', () => {
    const h = harness({ scrollHeight: 1000, clientHeight: 665 });
    expect(h.el.scrollHeight - h.el.clientHeight).toBe(335);
    h.scrollTo(300);
    expect(h.reports.at(-1)).toBe(true);
    h.scrollTo(150);
    expect(h.reports.at(-1)).toBe(false);
  });

  it('released lock inside .qm-dock (Quanty sheet closed): hides again without a suite child mutation', () => {
    const h = harness({ overlay: true });
    h.scrollTo(300);
    expect(hides(h.reports)).toBe(0);
    h.setOverlay(false);
    h.scrollTo(40);
    h.scrollTo(300);
    expect(h.reports.at(-1)).toBe(true);
  });

  it('released lock with no mutation reaching any observer at all still recovers on the next scroll', () => {
    const h = harness({ overlay: true });
    h.setOverlay(false);
    h.scrollTo(300);
    expect(h.reports.at(-1)).toBe(true);
  });

  it('observes the overlay hosts (top bar and Quanty dock) so opening an overlay re-checks ownership', () => {
    const h = harness();
    for (const host of [h.topbar, h.dock]) {
      expect(h.observed.some((entry) => entry.target === host && entry.options.subtree && entry.options.childList)).toBe(true);
    }
    expect(OVERLAY_HOSTS).toContain('.qm-dock');
  });

  it('stays visible while an overlay is open, and opening one mid-scroll reveals the chrome', () => {
    const h = harness();
    h.scrollTo(300);
    expect(h.reports.at(-1)).toBe(true);
    h.setOverlay(true);
    h.mutate();
    expect(h.reports.at(-1)).toBe(false);
    h.scrollTo(320);
    expect(h.reports.at(-1)).toBe(false);
  });

  it('a pane attached with no height recovers once it has layout', () => {
    const h = harness({ clientHeight: 0 });
    h.el.clientHeight = 665;
    h.scrollTo(300);
    expect(h.reports.at(-1)).toBe(true);
  });

  it('desktop never hides', () => {
    const h = harness({ phone: false });
    h.scrollTo(300);
    expect(hides(h.reports)).toBe(0);
  });

  it('a short list (overflow under the minimum) never hides', () => {
    const h = harness({ scrollHeight: 665 + 120 });
    h.scrollTo(120);
    expect(hides(h.reports)).toBe(0);
  });

  it('hides from a fractional end-of-list sample (447.33 vs 447) and reveals on reversal', () => {
    // 1047 - 600 = 447 integer-rounded max, as observed in W68 live mobile web.
    const h = harness({ scrollHeight: 1047, clientHeight: 600 });
    h.emitAt(40); // near top: chrome stays shown, anchor moves to 40
    expect(h.state.current.hidden).toBe(false);
    h.emitAt(447.33); // one large sample to the fractional end of the list
    expect(h.state.current).toMatchObject({ hidden: true, lastY: 447 });
    expect(h.reports.at(-1)).toBe(true);
    h.emitAt(400); // upward reversal
    expect(h.state.current.hidden).toBe(false);
    expect(h.reports.at(-1)).toBe(false);
  });

  it('keeps the chrome hidden through a fractional, animated end clamp, then reveals on real reversal', () => {
    const h = harness({ scrollHeight: 969, clientHeight: 522 });
    h.emitAt(447.33);
    expect(h.reports).toEqual([false, true]);
    // The scrollport grows by 56px. A fast start and one-pixel tail must not
    // add up to an apparent upward gesture at the moving bottom edge.
    for (const reclaimed of [18, 32, 39, ...Array.from({ length: 17 }, (_, i) => i + 40)]) {
      h.el.clientHeight = 522 + reclaimed;
      h.emitAt(447.33 - reclaimed);
    }
    expect(h.reports).toEqual([false, true]);
    expect(h.state.current.lastY).toBe(391);
    h.emitAt(370);
    expect(h.reports).toEqual([false, true, false]);
  });

  it('distinguishes a full top-to-bottom fling immediately after reversal from a cooldown wobble', () => {
    const h = harness({ scrollHeight: 969, clientHeight: 522 });
    h.emitAt(100);
    h.emitAt(0);
    h.emitAt(447.33);
    expect(h.reports).toEqual([false, true, false, true]);
    h.emitAt(410);
    h.emitAt(447.33);
    expect(h.reports).toEqual([false, true, false, true, false]);
  });

  it('the reclaim the controller uses is the shell tab-bar value', () => {
    expect(SCROLL_RECLAIM_PX).toBeGreaterThan(0);
  });

  it('shell forces shown while the controller is hidden (verify-2 #543): the next scroll down hides again', () => {
    const h = harness();
    h.scrollTo(300);
    expect(h.reports.at(-1)).toBe(true);
    const before = h.reports.length;
    // MailApp setChromeHidden(false) on a sheet open/close. Mode stays active, no mutation reaches us.
    h.shellShown();
    expect(h.state.current.hidden).toBe(false);
    h.scrollTo(335);
    expect(h.reports.slice(before)).toContain(true);
  });

  it('without the shell sync the same sequence reports nothing (negative control for #543)', () => {
    const h = harness();
    h.scrollTo(300);
    const before = h.reports.length;
    h.scrollTo(335);
    expect(h.reports.slice(before)).toEqual([]);
  });

  it('shellShown is a no-op while the controller is already shown', () => {
    const h = harness();
    const snapshot = { ...h.state.current };
    h.shellShown();
    expect(h.state.current).toEqual(snapshot);
  });
});

describe('Inbox list keeps its phone chrome while it scrolls (Wave 70)', () => {
  it('never reports a hide on a long list when retractChrome is false, and keeps the pane interactive', () => {
    const h = harness({ scrollHeight: 2000, clientHeight: 665, retractChrome: false });
    h.scrollTo(900);
    h.scrollTo(300);
    h.scrollTo(1335);
    expect(hides(h.reports)).toBe(0);
    expect(h.reports.every((hidden) => hidden === false)).toBe(true);
    // The pane still owns the phone chrome: gestures stay enabled and the lock logic is unchanged.
    expect(h.state.current.hidden).toBe(false);
  });

  it('the same scroll does hide the chrome when retractChrome is left at its default (reader keeps this)', () => {
    const h = harness({ scrollHeight: 2000, clientHeight: 665 });
    h.scrollTo(900);
    expect(h.reports.at(-1)).toBe(true);
  });

  it('still reveals through the lock path: an open overlay reports shown even without retracting', () => {
    const h = harness({ retractChrome: false, overlay: true });
    expect(h.reports.at(-1)).toBe(false);
    h.scrollTo(300);
    expect(hides(h.reports)).toBe(0);
  });

  it('only the Inbox list opts out; the reader pane still retracts', () => {
    const list = readFileSync(new URL('../components/MailList.tsx', import.meta.url), 'utf8');
    expect(list).toContain("retractChrome: pane === 'reader',");
    const owner = readFileSync(new URL('./mail-scroll-owner.ts', import.meta.url), 'utf8');
    expect(owner).toContain('const retractChrome = options.retractChrome ?? true;');
    expect(owner).toContain("if (mode !== 'active' || !el.clientHeight || !retractChrome) return;");
  });
});

describe('MailList wires the shared owner', () => {
  const list = readFileSync(new URL('../components/MailList.tsx', import.meta.url), 'utf8');

  it('the hook delegates to attachMailScrollChrome with the real DOM', () => {
    expect(list).toContain("import { attachMailScrollChrome, shouldResyncOnEpoch } from '@/lib/mail-scroll-owner';");
    expect(list).toMatch(/attachMailScrollChrome\(\{/);
    expect(list.includes("shell.querySelector('[aria-modal=\"true\"], .qc-root, .qm-ctx-menu, .qm-me-menu')")).toBe(false);
  });

  it('resyncs the controller when the shell epoch advances (one mechanism, coordinator #555)', () => {
    expect(list).toMatch(/if \(shouldResyncOnEpoch\(lastEpoch\.current, chromeEpoch\)\) shellShownRef\.current\?\.\(\);/);
    expect(list).toMatch(/useMailScrollChrome\(\s*'list', listScrollRef, scrollScope, chromeLocked, onChromeHiddenChange, cancelGesture, chromeEpoch,?\s*\)/);
    expect(list.includes('shellHidden')).toBe(false);
  });
});

describe('shouldResyncOnEpoch', () => {
  it.each<[number | undefined, number | undefined, boolean]>([
    [undefined, 0, false],
    [undefined, undefined, false],
    [0, 0, false],
    [3, 3, false],
    [0, 1, true],
    [4, 5, true],
    [2, undefined, false],
  ])('%s -> %s resyncs: %s', (previous, next, expected) => {
    expect(shouldResyncOnEpoch(previous, next)).toBe(expected);
  });
});
