import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createScrollChromeState, stepScrollChrome, SCROLL_MIN_OVERFLOW_PX, SCROLL_RECLAIM_PX, type ScrollChromeState } from '@/lib/scroll-chrome';
import { rebaseOnEpoch } from './cal-epoch';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

/** The Calendar's own controller, driven the way CalendarApp does it, with an injectable epoch. */
function makeCalendar(options: { rebase: boolean } = { rebase: true }) {
  let state = createScrollChromeState();
  let seen: number | undefined;
  let clock = 1000;
  const reports: boolean[] = [];
  return {
    get state() {
      return state;
    },
    /** The shell's epoch prop changed. With `rebase: false` the controller ignores it (the old behaviour). */
    epoch(next: number | undefined) {
      if (!options.rebase) return;
      const r = rebaseOnEpoch(state, seen, next);
      state = r.state;
      seen = r.seen;
    },
    /** Same shape as CalendarApp.handleContentScroll. */
    scroll(top: number, max: number) {
      clock += 60;
      const prev = state;
      state = stepScrollChrome(prev, top, { lockedVisible: false, maxScrollTop: max, now: clock });
      if (state.hidden !== prev.hidden) reports.push(state.hidden);
    },
    reports,
  };
}

// 335px of overflow is the audited list; it is above SCROLL_MIN_OVERFLOW_PX plus the reclaim.
const MAX = 335;

function pan(cal: ReturnType<typeof makeCalendar>, from: number, to: number) {
  const step = to > from ? 20 : -20;
  for (let y = from; step > 0 ? y < to : y > to; y += step) cal.scroll(y, MAX);
  cal.scroll(to, MAX);
}

const hiddenAt = (lastY: number): ScrollChromeState => ({ ...createScrollChromeState(lastY), hidden: true, accum: 5, pending: 3, pendingAt: 99 });

describe('rebaseOnEpoch', () => {
  it('replaces the state only when the epoch moves to a different number', () => {
    const hidden = hiddenAt(200);
    const table = [
      [undefined, undefined],
      [undefined, 1],
      [1, undefined],
      [1, 1],
      [1, 2],
      [3, 3],
    ] as const;
    expect(table.map(([seen, current]) => rebaseOnEpoch(hidden, seen, current).state === hidden)).toEqual([true, true, true, true, false, true]);
  });

  it('a rebased state is shown, drops pending movement, and keeps the real scroll position', () => {
    const r = rebaseOnEpoch(hiddenAt(200), 1, 2);
    expect(r.state.hidden).toBe(false);
    expect(r.state.accum).toBe(0);
    expect(r.state.pending).toBeUndefined();
    expect(r.state.pendingAt).toBeUndefined();
    expect(r.state.lastY).toBe(200);
    expect(r.seen).toBe(2);
  });

  it('without a shell (undefined epoch) it never resets', () => {
    const hidden = hiddenAt(0);
    expect(rebaseOnEpoch(hidden, undefined, undefined).state).toBe(hidden);
  });
});

describe('Calendar controller across a shell force-show (coordinator #540, #564)', () => {
  it('the audited overflow is enough to hide at all', () => {
    expect(MAX).toBeGreaterThan(SCROLL_MIN_OVERFLOW_PX);
    expect(MAX).toBeGreaterThan(SCROLL_MIN_OVERFLOW_PX - SCROLL_RECLAIM_PX);
  });

  it('cold load: a 335px list hides on scroll down and shows on scroll up', () => {
    const cal = makeCalendar();
    cal.epoch(0);
    pan(cal, 0, 300);
    expect(cal.state.hidden).toBe(true);
    pan(cal, 300, 200);
    expect(cal.state.hidden).toBe(false);
    expect(cal.reports).toEqual([true, false]);
  });

  it('hide, shell force-show, then scrolling down hides again and scrolling up shows', () => {
    const cal = makeCalendar();
    cal.epoch(0);
    pan(cal, 0, 300);
    expect(cal.state.hidden).toBe(true);
    const before = cal.reports.length;
    // The shell forces the bars back (a sheet closed): epoch 0 -> 1. The Calendar reports nothing.
    cal.epoch(1);
    expect(cal.state.hidden).toBe(false);
    expect(cal.reports.length).toBe(before);
    // The list did not move, so the user is still at 300. Scrolling down hides the bars again...
    pan(cal, 300, 335);
    expect(cal.state.hidden).toBe(true);
    // ...and scrolling up shows them.
    pan(cal, 335, 290);
    expect(cal.state.hidden).toBe(false);
    expect(cal.reports).toEqual([true, true, false]);
  });

  it('after the force-show, an UPWARD scroll from the same spot does not hide the bars', () => {
    const cal = makeCalendar();
    cal.epoch(0);
    pan(cal, 0, 300);
    cal.epoch(1);
    const before = cal.reports.length;
    pan(cal, 300, 260);
    expect(cal.state.hidden).toBe(false);
    expect(cal.reports.length).toBe(before);
  });

  it('negative control: without the rebase, scrolling down after the force-show never hides', () => {
    const cal = makeCalendar({ rebase: false });
    cal.epoch(0);
    pan(cal, 0, 300);
    expect(cal.state.hidden).toBe(true);
    // The shell showed the bars, but this controller was never told (epoch ignored).
    cal.epoch(1);
    const hides = cal.reports.filter((r) => r).length;
    pan(cal, 300, 335);
    expect(cal.state.hidden).toBe(true); // still believes the bars are hidden
    expect(cal.reports.filter((r) => r).length).toBe(hides); // so no new hide is reported
  });

  it('a re-render with the same epoch does not reset a scroll in progress', () => {
    const cal = makeCalendar();
    cal.epoch(2);
    pan(cal, 0, 300);
    expect(cal.state.hidden).toBe(true);
    cal.epoch(2);
    cal.epoch(2);
    expect(cal.state.hidden).toBe(true);
  });
});

describe('wiring (source text)', () => {
  const app = read('./CalendarApp.tsx');
  const thread = read('../ThreadView.tsx');

  it('CalendarApp reads chromeEpoch and rebases in one effect with no report', () => {
    expect(app).toMatch(/refreshToken, phoneLead, searchQuery, chromeEpoch \}: SuiteAppProps/);
    expect(app).toMatch(/rebaseOnEpoch\(scrollChromeRef\.current, seenEpochRef\.current, chromeEpoch\)/);
    const block = /const seenEpochRef[\s\S]*?\}, \[chromeEpoch\]\);/.exec(app)?.[0] ?? '';
    expect(block).not.toBe('');
    expect(block).not.toContain('onChromeHiddenChange');
  });

  it('ThreadView takes chromeEpoch and passes it to the reader pane hook as the 7th argument', () => {
    expect(thread).toMatch(/chromeEpoch\?: number;/);
    // The props destructuring must still end with onAskQuanty and close the parameter list.
    expect(thread).toMatch(/onChromeHiddenChange,\n  chromeEpoch,\n  onAskQuanty,\n\}: ThreadViewProps\) \{/);
    expect(thread).toMatch(
      /useMailScrollChrome\(\s*'reader', readerScrollRef, threadId,\s*loading \|\| !!error \|\| replyFocused \|\| snoozeOpen \|\| moreOpen,\s*onChromeHiddenChange,\s*undefined,\s*chromeEpoch,\s*\)/,
    );
  });
});
