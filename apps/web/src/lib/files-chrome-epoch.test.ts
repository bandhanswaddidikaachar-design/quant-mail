import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  SCROLL_TOGGLE_COOLDOWN_MS,
  createScrollChromeState,
  stepScrollChrome,
  type ScrollChromeState,
} from './scroll-chrome';
import { filesChromeOnEpoch } from './files-view';

/**
 * Drives the same controller FilesApp uses (handleFilesScroll -> stepScrollChrome) and records what it
 * would report to the shell. `shown` mirrors the shell's data-chrome-hidden.
 */
function harness(maxScrollTop: number) {
  let state: ScrollChromeState = createScrollChromeState();
  let seen: number | undefined = 0;
  let clock = 1000;
  let shellHidden = false;
  const reports: boolean[] = [];
  const scrollTo = (y: number) => {
    // Small 20px steps at 16ms, like a real pan, so hysteresis and noise rules apply as in the app.
    const from = state.lastY;
    const dir = y >= from ? 1 : -1;
    for (let at = from + dir * 20; dir > 0 ? at <= y : at >= y; at += dir * 20) {
      clock += 16;
      const prev = state;
      state = stepScrollChrome(prev, at, { maxScrollTop, now: clock });
      if (state.hidden !== prev.hidden) {
        reports.push(state.hidden);
        shellHidden = state.hidden;
      }
    }
  };
  /** The shell forces shown (a sheet closed) and bumps the epoch, as MailApp does via nextChromeEpoch. */
  const forceShow = (epoch: number) => {
    shellHidden = false;
    clock += SCROLL_TOGGLE_COOLDOWN_MS + 50;
    const next = filesChromeOnEpoch(seen, epoch, state, state.lastY, clock);
    seen = next.seen;
    state = next.state;
  };
  const wait = (ms: number) => {
    clock += ms;
  };
  return { scrollTo, forceShow, wait, reports, get shellHidden() { return shellHidden; }, get state() { return state; } };
}

describe('filesChromeOnEpoch', () => {
  const hidden: ScrollChromeState = { hidden: true, lastY: 400, accum: 0, lastToggleAt: 10 };

  it('rebases only when a known epoch changes', () => {
    expect(filesChromeOnEpoch(0, 0, hidden, 400).state).toBe(hidden);
    expect(filesChromeOnEpoch(undefined, 3, hidden, 400)).toEqual({ seen: 3, state: hidden });
    expect(filesChromeOnEpoch(2, undefined, hidden, 400)).toEqual({ seen: 2, state: hidden });
    const moved = filesChromeOnEpoch(1, 2, hidden, 400, 5000);
    expect(moved.seen).toBe(2);
    expect(moved.state).toEqual({ hidden: false, lastY: 400, accum: 0, lastToggleAt: 5000 });
  });

  it('rebases at the real scroll position and survives a bad offset', () => {
    expect(filesChromeOnEpoch(1, 2, hidden, 975, 1).state.lastY).toBe(975);
    expect(filesChromeOnEpoch(1, 2, hidden, Number.NaN, 1).state.lastY).toBe(0);
  });
});

describe('Files phone chrome: hide, force-show, hide again (coordinator #564)', () => {
  it('a 335px-overflow list hides on scroll down and shows on scroll up', () => {
    const h = harness(335);
    h.scrollTo(300);
    expect(h.shellHidden).toBe(true);
    h.wait(SCROLL_TOGGLE_COOLDOWN_MS + 50);
    h.scrollTo(120);
    expect(h.shellHidden).toBe(false);
  });

  it('after the shell force-shows, the next 335px scroll down hides again, and up shows', () => {
    const h = harness(335);
    h.scrollTo(300);
    expect(h.shellHidden).toBe(true);
    h.forceShow(1);
    expect(h.shellHidden).toBe(false);
    expect(h.state.hidden).toBe(false);
    // Scroll back to the top and down the whole list again.
    h.scrollTo(40);
    h.scrollTo(335);
    expect(h.shellHidden).toBe(true);
    h.wait(SCROLL_TOGGLE_COOLDOWN_MS + 50);
    h.scrollTo(150);
    expect(h.shellHidden).toBe(false);
    expect(h.reports).toEqual([true, true, false]);
  });

  it('negative control: without the epoch rebase the stale controller reports nothing', () => {
    let state: ScrollChromeState = createScrollChromeState();
    let clock = 1000;
    const reports: boolean[] = [];
    const step = (y: number) => {
      clock += 16;
      const prev = state;
      state = stepScrollChrome(prev, y, { maxScrollTop: 335, now: clock });
      if (state.hidden !== prev.hidden) reports.push(state.hidden);
    };
    for (let y = 20; y <= 300; y += 20) step(y);
    expect(reports).toEqual([true]);
    // Shell force-shows, but the controller is not told. Scrolling further down changes nothing.
    for (let y = 300; y <= 335; y += 5) step(y);
    expect(state.hidden).toBe(true);
    expect(reports).toEqual([true]);
  });
});

describe('FilesApp wiring', () => {
  const source = readFileSync(new URL('../components/files/FilesApp.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

  it('reads chromeEpoch from the shell and resets the same ref the scroll handler steps', () => {
    expect(source).toContain('refreshToken, phoneLead, searchQuery, chromeEpoch } = props;');
    expect(source).toMatch(
      /filesChromeOnEpoch\(chromeEpochSeen\.current, chromeEpoch, scrollChromeRef\.current,[\s\S]*?\);\s*chromeEpochSeen\.current = next\.seen;\s*scrollChromeRef\.current = next\.state;\s*\}, \[chromeEpoch\]\);/,
    );
  });

  it('never reports from the epoch effect, because the shell is already shown', () => {
    const effect = source.slice(source.indexOf('const chromeEpochSeen = useRef(chromeEpoch);'));
    const body = effect.slice(0, effect.indexOf('}, [chromeEpoch]);'));
    expect(body).not.toContain('onChromeHiddenChange');
  });

  it('rebases at the visible scroller, list or preview', () => {
    expect(source).toContain('<aside className="qf-preview" aria-label="File preview" ref={previewRef} onScroll={handleFilesScroll}>');
    expect(source).toContain('const scroller = [previewRef.current, listRef.current].find((el) => el !== null && el.clientHeight > 0);');
  });
});
