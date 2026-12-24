import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  chromeAttribute,
  createChromeVisibilityState,
  createScrollChromeState,
  forceChromeShown,
  type ChromeVisibilityState,
} from './scroll-chrome';
import { attachMailScrollChrome, shouldResyncOnEpoch } from './mail-scroll-owner';
import {
  holdChromeForKeyboardFocus,
  KEYBOARD_CHROME_FOCUS_SELECTOR,
  keyboardChromeFocusHoldsVisible,
  reportChromeHiddenWithFocus,
} from './chrome-focus';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

/** Element-like focus target whose selector membership and :focus-visible result are explicit. */
function focusTarget(options: { inChromeGroup: boolean; focusVisible: boolean; throws?: boolean }) {
  return {
    matches: (selector: string) => {
      if (options.throws) throw new Error('unsupported selector');
      return selector === ':focus-visible' && options.focusVisible;
    },
    closest: (selector: string) => (options.inChromeGroup && selector.includes('.qm-pill') ? {} : null),
  };
}

describe('keyboardChromeFocusHoldsVisible', () => {
  it('never holds without a focused element or outside the phone chrome groups', () => {
    expect(keyboardChromeFocusHoldsVisible(null)).toBe(false);
    expect(keyboardChromeFocusHoldsVisible(undefined)).toBe(false);
    expect(keyboardChromeFocusHoldsVisible(focusTarget({ inChromeGroup: false, focusVisible: true }))).toBe(false);
  });

  it('holds only for a keyboard-visible (:focus-visible) control inside a chrome group', () => {
    expect(keyboardChromeFocusHoldsVisible(focusTarget({ inChromeGroup: true, focusVisible: true }))).toBe(true);
    // Pointer/touch activation of a pill, FAB or nav tab must still let the chrome retract.
    expect(keyboardChromeFocusHoldsVisible(focusTarget({ inChromeGroup: true, focusVisible: false }))).toBe(false);
  });

  it('covers the FAB, pill, tab bar and sticky list header', () => {
    for (const selector of ['.qm-fab', '.qm-pill', '.qm-tabbar', '.focus-filter-sticky']) {
      expect(KEYBOARD_CHROME_FOCUS_SELECTOR).toContain(selector);
    }
  });

  it('does not enable the guard when :focus-visible cannot be evaluated', () => {
    expect(keyboardChromeFocusHoldsVisible(focusTarget({ inChromeGroup: true, focusVisible: true, throws: true }))).toBe(false);
  });
});

describe('holdChromeForKeyboardFocus', () => {
  it('keeps the shell shown and advances the epoch so the hidden controller rebases', () => {
    const shell: ChromeVisibilityState = createChromeVisibilityState(false);
    const held = holdChromeForKeyboardFocus(shell);
    expect(held).toEqual({ hidden: false, epoch: 1, suppressed: false });
    expect(chromeAttribute(held.hidden, held.suppressed)).toBeUndefined();
  });
});

describe('reportChromeHiddenWithFocus', () => {
  it('takes a precomputed boolean: true holds and bumps epoch; false reports normally with no state flip', () => {
    const shown: ChromeVisibilityState = createChromeVisibilityState(false);
    expect(reportChromeHiddenWithFocus(shown, false, false)).toBe(shown);
    expect(reportChromeHiddenWithFocus(shown, false, true)).toBe(shown);
    expect(reportChromeHiddenWithFocus(shown, true, true)).toEqual({ hidden: false, epoch: 1, suppressed: false });
    expect(reportChromeHiddenWithFocus(shown, true, false)).toEqual({ hidden: true, epoch: 0, suppressed: false });
  });

  it('suppressed hides keep their held-back semantics and do not take the focus hold branch', () => {
    const suppressed: ChromeVisibilityState = createChromeVisibilityState(true);
    const next = reportChromeHiddenWithFocus(suppressed, true, true);
    expect(next).toEqual({ hidden: true, epoch: 0, suppressed: true });
    expect(chromeAttribute(next.hidden, next.suppressed)).toBeUndefined();
  });
});

describe('keyboard hold wiring in MailApp', () => {
  const app = read('../components/MailApp.tsx');
  const codeWithoutComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

  it('checks keyboard-visible chrome focus when a hide is reported, not on every scroll', () => {
    const imports = [...app.matchAll(/import\s*\{([\s\S]*?)\}\s*from\s*'@\/lib\/chrome-focus';/g)].map((match) => match[1] ?? '');
    expect(imports).toHaveLength(1);
    expect(imports[0]).toContain('reportChromeHiddenWithFocus');
    expect(imports[0]).toContain('keyboardChromeFocusHoldsVisible');
    expect(imports[0]).toContain('KEYBOARD_CHROME_FOCUS_SELECTOR');
    const report = /const reportChrome = useCallback\(\(hidden: boolean\) => \{([\s\S]*?)\n  \}, \[\]\);/.exec(app)?.[1] ?? '';
    const reportCode = codeWithoutComments(report);
    // Event-time DOM read happens once before setChrome; React's replayable updater takes a boolean only.
    expect(reportCode).toContain('const holdFocus = hidden && keyboardChromeFocusHoldsVisible(document.activeElement);');
    expect(reportCode).toMatch(/setChrome\(\(current\) => reportChromeHiddenWithFocus\(current, hidden, holdFocus\)\);/);
    expect(reportCode.indexOf('const holdFocus')).toBeLessThan(reportCode.indexOf('setChrome('));
    // The replayable updater receives only booleans; no live DOM read inside setChrome.
    const updater = reportCode.slice(reportCode.indexOf('setChrome('));
    expect(updater).not.toContain('document.activeElement');
    expect(updater).toContain('reportChromeHiddenWithFocus(current, hidden, holdFocus)');
    const handler = /onFocusCapture=\{\(event\) => \{([\s\S]*?)\n      \}\}/.exec(app)?.[1] ?? '';
    expect(codeWithoutComments(handler)).toContain('event.target.closest(KEYBOARD_CHROME_FOCUS_SELECTOR)');
    expect(app).toContain('const handleListChromeHidden = useCallback(');
    expect(app).not.toContain('keyboardChromeFocusHoldsVisible(el.scrollTop');
  });
});

describe('focus release after a held hide', () => {
  /** Drive the real owner controller, the real shell transitions and the real epoch resync. */
  function rig() {
    const listeners: Array<() => void> = [];
    const el = {
      scrollTop: 0,
      scrollHeight: 665 + 600,
      clientHeight: 665,
      addEventListener: (_type: 'scroll', listener: () => void) => listeners.push(listener),
      removeEventListener: () => undefined,
    };
    const shell = {
      dataset: { module: 'mail' } as { module?: string; readerOpen?: string },
      querySelector: () => null,
    };
    const state = { current: createScrollChromeState() };
    let shellState: ChromeVisibilityState = createChromeVisibilityState(false);
    let seenEpoch: number | undefined = shellState.epoch;
    let focus: ReturnType<typeof focusTarget> | null = null;
    /** MailList's layout effect: rebase only when the shell epoch really changed. */
    const renderList = () => {
      if (shouldResyncOnEpoch(seenEpoch, shellState.epoch)) handle.shellShown();
      seenEpoch = shellState.epoch;
    };
    /** MailApp's onFocusCapture: focus entering a hidden chrome group forces it shown. */
    const enterChromeFocus = () => {
      focus = focusTarget({ inChromeGroup: true, focusVisible: true });
      if (chromeAttribute(shellState.hidden, shellState.suppressed)) {
        shellState = forceChromeShown(shellState);
        renderList();
      }
    };
    const handle = attachMailScrollChrome({
      pane: 'list',
      el,
      shell,
      app: { hidden: false, classList: { contains: () => false } },
      locked: false,
      state,
      canInteract: { current: true },
      report: (hidden) => {
        // The app computes the focus boolean at event time, before React's state updater runs.
        const holdFocus = hidden && keyboardChromeFocusHoldsVisible(focus);
        shellState = reportChromeHiddenWithFocus(shellState, hidden, holdFocus);
        // React commits the shell state and MailList's layout effect rebases the controller.
        renderList();
      },
      env: {
        matchMedia: () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }),
        createObserver: () => ({ observe: () => undefined, disconnect: () => undefined }),
        doc: { hidden: false, addEventListener: () => undefined, removeEventListener: () => undefined },
      },
    });
    const wheel = (delta: number) => {
      const target = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, el.scrollTop + delta));
      const step = delta > 0 ? 20 : -20;
      while (el.scrollTop !== target) {
        el.scrollTop = Math.abs(target - el.scrollTop) < 20 ? target : el.scrollTop + step;
        listeners.forEach((listener) => listener());
      }
    };
    /** A single scroll sample (e.g. a fast wheel/trackpad tick over the pill). */
    const wheelOverPill = (delta: number) => {
      el.scrollTop = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, el.scrollTop + delta));
      listeners.forEach((listener) => listener());
    };
    return {
      get focus() { return focus; },
      setFocus: (next: typeof focus) => { focus = next; },
      enterChromeFocus,
      wheel,
      wheelOverPill,
      suiteHidden: () => chromeAttribute(shellState.hidden, shellState.suppressed) === 'true',
      get epoch() { return shellState.epoch; },
      state,
    };
  }

  it('wheel +100 with keyboard focus on the pill keeps the pill visible; blur then wheel hides it again', () => {
    const r = rig();
    r.wheelOverPill(300);
    expect(r.state.current.hidden).toBe(true);
    expect(r.suiteHidden()).toBe(true);

    // Tab enters the hidden pill: focus capture forces it shown and the epoch rebases the controller.
    const afterEntry = r.epoch;
    r.enterChromeFocus();
    expect(r.suiteHidden()).toBe(false);
    expect(r.epoch).toBe(afterEntry + 1);
    expect(r.state.current.hidden).toBe(false);

    // New wheel down while :focus-visible is on the pill: the hide is held and the controller rebases.
    r.wheelOverPill(100);
    expect(r.suiteHidden()).toBe(false);
    expect(r.state.current.hidden).toBe(false);
    expect(r.epoch).toBe(afterEntry + 2);

    // Focus leaves (pointer click on a row or blur): the next downward wheel hides normally.
    r.setFocus(focusTarget({ inChromeGroup: false, focusVisible: true }));
    r.wheel(100);
    expect(r.suiteHidden()).toBe(true);
    expect(r.state.current.hidden).toBe(true);
  });

  it('pointer/touch focus on the pill does not hold the chrome', () => {
    const r = rig();
    r.setFocus(focusTarget({ inChromeGroup: true, focusVisible: false }));
    r.wheel(300);
    expect(r.state.current.hidden).toBe(true);
    expect(r.suiteHidden()).toBe(true);
  });

  it('focus on a thread row never holds the chrome', () => {
    const r = rig();
    r.setFocus(focusTarget({ inChromeGroup: false, focusVisible: true }));
    r.wheel(300);
    expect(r.state.current.hidden).toBe(true);
    expect(r.suiteHidden()).toBe(true);
  });

  it('focus entering while already shown followed by a held hide leaves the next scroll after blur able to hide', () => {
    const r = rig();
    r.enterChromeFocus(); // no hide yet: focus entry is a no-op
    expect(r.epoch).toBe(0);
    r.wheelOverPill(300); // held with focus still on the pill
    expect(r.suiteHidden()).toBe(false);
    expect(r.state.current.hidden).toBe(false);
    expect(r.epoch).toBe(1);
    r.setFocus(null);
    r.wheel(100);
    expect(r.suiteHidden()).toBe(true);
  });
});
