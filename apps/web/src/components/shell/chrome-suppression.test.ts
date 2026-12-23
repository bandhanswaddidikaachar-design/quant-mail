import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  chromeAttribute,
  chromeSuppressed,
  createChromeVisibilityState,
  createScrollChromeState,
  forceChromeShown,
  reportChromeHidden,
  stepScrollChrome,
  syncChromeSuppression,
  type ChromeSuppressors,
} from '../../lib/scroll-chrome';

const none: ChromeSuppressors = {
  navDrawerOpen: false, accountMenuOpen: false, switcherOpen: false, composeOpen: false, settingsOpen: false,
  quantyOverlayOpen: false, appsOpen: false, paletteOpen: false, connectOpen: false, dialogOpen: false,
};
const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('chromeSuppressed', () => {
  it('is false with nothing open', () => {
    expect(chromeSuppressed(none)).toBe(false);
  });

  it.each(Object.keys(none) as Array<keyof ChromeSuppressors>)('is true when only %s is on', (key) => {
    expect(chromeSuppressed({ ...none, [key]: true })).toBe(true);
  });
});

describe('chromeAttribute', () => {
  it('shows the hide only when reported and not suppressed', () => {
    expect(chromeAttribute(true, false)).toBe('true');
    expect(chromeAttribute(true, true)).toBeUndefined();
    expect(chromeAttribute(false, false)).toBeUndefined();
    expect(chromeAttribute(false, true)).toBeUndefined();
  });
});

describe('atomic chrome transitions', () => {
  it('a plain report or force-show while visible is an identity no-op', () => {
    const base = createChromeVisibilityState(false);
    expect(reportChromeHidden(base, false)).toBe(base);
    expect(forceChromeShown(base)).toBe(base);
  });

  it('repeated force-show consumes a hide once and bumps the epoch once', () => {
    let s = reportChromeHidden(createChromeVisibilityState(false), true);
    s = forceChromeShown(s);
    const once = { ...s };
    expect(once).toEqual({ hidden: false, epoch: 1, suppressed: false });
    expect(forceChromeShown(s)).toBe(s);
    expect(syncChromeSuppression(s, false)).toBe(s);
  });

  it('a hide reported while suppressed is held back, then cleared at close with one epoch bump', () => {
    let s = createChromeVisibilityState(false);
    s = syncChromeSuppression(s, true);
    s = reportChromeHidden(s, true);
    // The suite attribute is unset while suppressed, so the user sees nothing change.
    expect(chromeAttribute(s.hidden, s.suppressed)).toBeUndefined();
    s = syncChromeSuppression(s, false);
    expect(s).toEqual({ hidden: false, epoch: 1, suppressed: false });
    expect(chromeAttribute(s.hidden, s.suppressed)).toBeUndefined();
    // Closing again without a new hide does not bump again.
    expect(syncChromeSuppression(s, true).epoch).toBe(1);
  });

  it('opening while already hidden also consumes the hide once', () => {
    let s = forceChromeShown(reportChromeHidden(createChromeVisibilityState(false), true));
    expect(s.epoch).toBe(1);
    // A controller reported hidden again with no suppressor; opening shows it.
    s = reportChromeHidden(s, true);
    s = syncChromeSuppression(s, true);
    expect(s).toEqual({ hidden: false, epoch: 2, suppressed: true });
    expect(syncChromeSuppression(s, false).epoch).toBe(2);
  });

  it('nested suppressors (Quanty then Apps) keep suppression true and do not reset or re-bump', () => {
    let s = createChromeVisibilityState(false);
    s = syncChromeSuppression(s, true); // Quanty opens
    s = reportChromeHidden(s, true); // stale report underneath
    s = syncChromeSuppression(s, true); // Apps opens on top: still suppressed
    expect(s).toEqual({ hidden: true, epoch: 0, suppressed: true });
    expect(chromeAttribute(s.hidden, s.suppressed)).toBeUndefined();
    s = syncChromeSuppression(s, false); // both closed
    expect(s).toEqual({ hidden: false, epoch: 1, suppressed: false });
  });

  it('does not bump the epoch when nothing was hidden, so a plain close never resets a scroll', () => {
    let s = createChromeVisibilityState(false);
    s = syncChromeSuppression(s, true);
    s = syncChromeSuppression(s, false);
    expect(s).toEqual({ hidden: false, epoch: 0, suppressed: false });
  });

  it('after the close transition a 600px scroll down hides again and 200px up shows', () => {
    let vis = createChromeVisibilityState(false);
    vis = syncChromeSuppression(vis, true);
    vis = reportChromeHidden(vis, true);
    vis = syncChromeSuppression(vis, false);
    expect(vis).toEqual({ hidden: false, epoch: 1, suppressed: false });

    let state = createScrollChromeState(900);
    state = stepScrollChrome(state, 1500, { maxScrollTop: 3000, now: 1000 });
    expect(state.hidden).toBe(true);
    state = stepScrollChrome(state, 1300, { maxScrollTop: 3000, now: 1300 });
    expect(state.hidden).toBe(false);
  });

  it('negative control: without the sync transition a held-back hide applies with no gesture', () => {
    let hidden = true;
    let suppressed = true;
    const attributeBefore = chromeAttribute(hidden, suppressed);
    suppressed = false; // old behaviour: nothing clears the reported hide for this edge
    expect(attributeBefore).toBeUndefined();
    expect(chromeAttribute(hidden, suppressed)).toBe('true');
    hidden = false;
  });
});

describe('MailApp wiring', () => {
  const app = read('../MailApp.tsx');

  it('builds one suppression flag from every suppressor, including the Apps sheet', () => {
    expect(app).toContain('const suppressed = chromeSuppressed({');
    expect(app).toContain('    appsOpen,\n');
    expect(app).toContain('quantyOverlayOpen: quantyOpen && !docked,');
  });

  it('uses the shared attribute instead of a hand-written chain', () => {
    expect(app).toContain('const chromeAttr = chromeAttribute(chrome.hidden, suppressed);');
    expect(app).toContain('data-chrome-hidden={chromeAttr}');
    expect(app).not.toContain('!navDrawerOpen &&\n        !accountMenuOpen &&');
  });

  it('syncs suppression during render without effects or refs', () => {
    expect(app).toContain('if (chrome.suppressed !== suppressed) {');
    expect(app).toContain('setChrome(syncChromeSuppression(chrome, suppressed));');
    expect(app).not.toContain('suppressionCleared');
    expect(app).not.toContain('suppressedRef');
  });

  it('keeps the forced-reveal effect tied only to navigation changes and appsOpen in both keyboard gates', () => {
    expect(app).toContain('  }, [view, folderKey, readerOpen, selectedId, forceShowChrome]);');
    expect(app).not.toContain('settingsOpen, quantyOpen, appsOpen, paletteOpen, connectOpen, dialog, forceShowChrome');
    expect(app).toContain('!settingsOpen &&\n              !appsOpen &&');
    expect(app).toContain('if (settingsOpen || appsOpen) return;');
  });
});
