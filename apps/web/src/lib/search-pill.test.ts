import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PILL_CLEARANCE_PX,
  PILL_FAB_PX,
  applyDelayMs,
  createApplyScheduler,
  dropStaleQuery,
  moduleHasFab,
  nextModuleQuery,
  pillLabel,
  pillPlaceholder,
  pillRightInsetPx,
  pillVisible,
  scopedQuery,
  sheetEnterHint,
} from './search-pill';

// The repo checks out CRLF on Windows (core.autocrlf), so compare on LF.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('pill placeholder and label', () => {
  it('follows the mail header title and each other module noun', () => {
    expect(pillPlaceholder('mail', 'Inbox')).toBe('Search inbox');
    expect(pillPlaceholder('mail', 'Unread')).toBe('Search unread');
    expect(pillPlaceholder('mail', 'Project X')).toBe('Search project x');
    expect(pillPlaceholder('mail', '')).toBe('Search mail');
    expect(pillPlaceholder('mail', 'Search results')).toBe('Search mail');
    expect(pillPlaceholder('calendar', 'Inbox')).toBe('Search events');
    expect(pillPlaceholder('people', 'Inbox')).toBe('Search contacts');
    expect(pillPlaceholder('files', 'Inbox')).toBe('Search files');
  });

  it('names the applied query and otherwise repeats the visible text', () => {
    expect(pillLabel('mail', 'Inbox', '')).toBe('Search inbox');
    expect(pillLabel('mail', 'Inbox', '  tax 2026 ')).toBe('Search, current search tax 2026');
    expect(pillLabel('files', 'Inbox', '')).toBe(pillPlaceholder('files', 'Inbox'));
  });
});

describe('pill geometry', () => {
  it('stops short of the floating action button only where one exists', () => {
    expect(moduleHasFab('mail')).toBe(true);
    expect(moduleHasFab('calendar')).toBe(true);
    expect(moduleHasFab('people')).toBe(false);
    expect(moduleHasFab('files')).toBe(false);
    expect(pillRightInsetPx('mail')).toBe(76);
    expect(pillRightInsetPx('calendar')).toBe(76);
    expect(pillRightInsetPx('people')).toBe(16);
    expect(pillRightInsetPx('files')).toBe(16);
  });

  it('steps aside for the full-screen mail reader only', () => {
    expect(pillVisible('mail', true)).toBe(false);
    expect(pillVisible('mail', false)).toBe(true);
    expect(pillVisible('calendar', true)).toBe(true);
  });

  it('matches the stylesheet values', () => {
    const css = read('../styles/search.css');
    expect(css).toContain('--qm-pill-right: 16px;');
    expect(css).toContain(`--qm-pill-right: ${pillRightInsetPx('mail')}px;`);
    expect(css).toMatch(/\.qm-pill\[data-fab='true'\]/);
    expect(css).toContain('height: 52px;');
    expect(css).toContain(`padding-bottom: calc(${PILL_CLEARANCE_PX}px + env(safe-area-inset-bottom, 0px))`);
  });

  it('uses the same size and edge as the shell floating button', () => {
    const shell = read('../styles/shell.css');
    const fab = shell.slice(shell.indexOf('.qm-fab {'));
    expect(fab).toContain('right: 16px;');
    expect(fab).toContain(`width: ${PILL_FAB_PX}px;`);
    expect(fab).toContain(`height: ${PILL_FAB_PX}px;`);
    expect(fab).toContain('bottom: calc(var(--tabbar-h) + 16px + env(safe-area-inset-bottom, 0px));');
    expect(read('../styles/search.css')).toContain('bottom: calc(var(--tabbar-h, 56px) + 16px + env(safe-area-inset-bottom, 0px));');
  });

  it('is a phone control: hidden from 768px and shown only inside the phone block', () => {
    const css = read('../styles/search.css');
    const base = css.slice(css.indexOf('.qm-pill {'));
    expect(base.startsWith('.qm-pill {\n  display: none;')).toBe(true);
    expect(css).toMatch(/@media \(max-width: 767px\) \{\n {2}\.qm-pill \{/);
    expect(css).toMatch(/@media \(min-width: 768px\) \{\n {2}\.qm-pill,/);
  });

  it('hides with the tab bar through data-chrome-hidden and adds no layout height', () => {
    const css = read('../styles/search.css');
    expect(css).toContain(".qm-suite[data-chrome-hidden='true'] .qm-pill");
    const pill = css.slice(css.indexOf('.qm-pill {\n    --qm-pill-right'), css.indexOf('.qm-pill[data-fab'));
    expect(pill).toContain('position: fixed;');
  });

  it('keeps the People and Files list ends clear of the pill', () => {
    const css = read('../styles/search.css');
    expect(css).toContain(".qm-suite[data-module='people'] .qp-scroll");
    expect(css).toContain(".qm-suite[data-module='files'] .qf-list");
    expect(css).toContain(`scroll-padding-bottom: ${PILL_CLEARANCE_PX}px;`);
  });
});

describe('module query', () => {
  it('reads empty for any other module', () => {
    const state = { module: 'people', query: 'sam' } as const;
    expect(scopedQuery(state, 'people')).toBe('sam');
    expect(scopedQuery(state, 'files')).toBe('');
    expect(scopedQuery(state, 'mail')).toBe('');
    expect(scopedQuery(null, 'people')).toBe('');
  });

  it('stores typed text for non-mail modules, clears on blank, and never stores mail text', () => {
    expect(nextModuleQuery('calendar', 'lunch')).toEqual({ module: 'calendar', query: 'lunch' });
    expect(nextModuleQuery('calendar', '')).toBeNull();
    expect(nextModuleQuery('calendar', '   ')).toBeNull();
    expect(nextModuleQuery('mail', 'invoice')).toBeNull();
  });

  it('drops the filter when the module changes and keeps it otherwise', () => {
    const state = { module: 'files', query: 'pdf' } as const;
    expect(dropStaleQuery(state, 'files')).toBe(state);
    expect(dropStaleQuery(state, 'mail')).toBeNull();
    expect(dropStaleQuery(state, 'people')).toBeNull();
    expect(dropStaleQuery(null, 'people')).toBeNull();
  });
});

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const queue = new Map<number, { at: number; fn: () => void }>();
  return {
    timers: {
      set: (fn: () => void, ms: number) => {
        const id = nextId++;
        queue.set(id, { at: now + ms, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clear: (handle: ReturnType<typeof setTimeout>) => {
        queue.delete(handle as unknown as number);
      },
    },
    advance(ms: number) {
      now += ms;
      for (const [id, item] of [...queue]) {
        if (item.at <= now) {
          queue.delete(id);
          item.fn();
        }
      }
    },
    get size() {
      return queue.size;
    },
  };
}

describe('apply scheduler', () => {
  it('waits 250 ms for mail, which has no debounce of its own, and sends only the last value', () => {
    expect(applyDelayMs('mail')).toBe(250);
    const clock = fakeTimers();
    const applied: string[] = [];
    const scheduler = createApplyScheduler(() => applyDelayMs('mail'), (v) => applied.push(v), clock.timers);
    scheduler.schedule('t');
    scheduler.schedule('ta');
    clock.advance(100);
    scheduler.schedule('tax');
    clock.advance(249);
    expect(applied).toEqual([]);
    clock.advance(1);
    expect(applied).toEqual(['tax']);
    expect(scheduler.pending).toBe(false);
    expect(clock.size).toBe(0);
  });

  it('passes text straight through for modules that debounce themselves', () => {
    expect(applyDelayMs('calendar')).toBe(0);
    expect(applyDelayMs('people')).toBe(0);
    expect(applyDelayMs('files')).toBe(0);
    const clock = fakeTimers();
    const applied: string[] = [];
    const scheduler = createApplyScheduler(() => applyDelayMs('files'), (v) => applied.push(v), clock.timers);
    scheduler.schedule('a');
    scheduler.schedule('ab');
    expect(applied).toEqual(['a', 'ab']);
    expect(clock.size).toBe(0);
  });

  it('flush applies the last keystroke when the sheet closes early, and only once', () => {
    const clock = fakeTimers();
    const applied: string[] = [];
    const scheduler = createApplyScheduler(() => 250, (v) => applied.push(v), clock.timers);
    scheduler.schedule('inv');
    scheduler.flush();
    scheduler.flush();
    clock.advance(1000);
    expect(applied).toEqual(['inv']);
    expect(clock.size).toBe(0);
  });

  it('cancel drops what is queued, so nothing runs for the module that was left', () => {
    const clock = fakeTimers();
    const applied: string[] = [];
    const scheduler = createApplyScheduler(() => 250, (v) => applied.push(v), clock.timers);
    scheduler.schedule('old');
    expect(scheduler.pending).toBe(true);
    scheduler.cancel();
    clock.advance(1000);
    scheduler.flush();
    expect(applied).toEqual([]);
    expect(scheduler.pending).toBe(false);
  });

  it('applies an empty string, which is how the sheet clears a filter', () => {
    const clock = fakeTimers();
    const applied: string[] = [];
    const scheduler = createApplyScheduler(() => 250, (v) => applied.push(v), clock.timers);
    scheduler.schedule('');
    scheduler.flush();
    expect(applied).toEqual(['']);
  });

  it('reads the delay when a value is scheduled, so a module switch changes it', () => {
    const clock = fakeTimers();
    const applied: string[] = [];
    let ms = 250;
    const scheduler = createApplyScheduler(() => ms, (v) => applied.push(v), clock.timers);
    scheduler.schedule('a');
    scheduler.flush();
    ms = 0;
    scheduler.schedule('b');
    expect(applied).toEqual(['a', 'b']);
  });
});

describe('sheet hints', () => {
  it('says what Enter does in each module', () => {
    expect(sheetEnterHint('mail', 'tax')).toBe('Press Enter to search all mail for \u201ctax\u201d');
    expect(sheetEnterHint('calendar', 'tax')).toBe('Press Enter to show matching events');
    expect(sheetEnterHint('people', 'tax')).toBe('Press Enter to show matching contacts');
    expect(sheetEnterHint('files', 'tax')).toBe('Press Enter to show matching files');
  });
});

describe('wiring', () => {
  it('MailApp mounts one pill, feeds searchQuery to the modules and resets on a module switch', () => {
    const source = read('../components/MailApp.tsx');
    expect((source.match(/<MobileSearch\b/g) ?? []).length).toBe(1);
    expect(source).toContain('searchQuery: scopedQuery(moduleQuery, view)');
    expect(source).toContain('dropStaleQuery(current, view)');
    expect(source).toContain('onApply={handlePillApply}');
    expect(source).toContain("appliedQuery={view === 'mail' ? query : scopedQuery(moduleQuery, view)}");
  });

  it('the top bar no longer carries a phone search icon or sheet', () => {
    const source = read('../components/shell/TopBar.tsx');
    expect(source).not.toContain('qm-topbar-mobile-search');
    expect(source).not.toContain('qm-mobile-search-overlay');
    expect(source).not.toContain('mobileSearchOpen');
    // The 768px+ top-bar field is unchanged.
    expect(source).toContain('<SuiteSearch');
  });

  it('the sheet opens from the pill, from / and from the shared event, and traps focus', () => {
    const source = read('../components/shell/MobileSearch.tsx');
    expect(source).toContain("'qm:open-mobile-search'");
    expect(source).toContain('useDialogFocus(panelRef, close');
    expect(source).toContain('aria-modal="true"');
    expect(source).toContain('onOpen={openSheet}');
    expect(source).toContain('scheduler.current?.flush()');
    expect(source).toContain('scheduler.current?.cancel()');
  });

  it('the sheet drops out when the window grows past the phone breakpoint', () => {
    expect(read('../components/shell/MobileSearch.tsx')).toContain("matchMedia('(min-width: 768px)')");
  });

  it('SearchPill leaves the right end to its caller and never opens Quanty itself', () => {
    const source = read('../components/shell/SearchPill.tsx');
    expect(source).toContain('{trailing}');
    // Code only: no import of the assistant, no handler for it, and no Quanty prop.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/import[^;]*quanty/i);
    expect(code).not.toMatch(/onOpenQuanty|setQuantyOpen|QuantyMark/);
  });

  it('MailApp passes the Quanty button as the pill trailing slot and the pill never owns it', () => {
    const source = read('../components/MailApp.tsx');
    expect(source).toContain("import QuantyPillButton from './quanty/QuantyPillButton';");
    expect(source).toContain('trailing={<QuantyPillButton onOpen={() => setQuantyOpen(true)} expanded={quantyOpen} />}');
    // The top bar keeps its own Quanty entry at 768px and wider; phones lose the top bar, so the pill is the phone entry.
    expect(read('../components/shell/TopBar.tsx')).toContain('qm-topbar-quanty');
  });

  it('the pill, its clear button and the cancel button are 44px targets or larger', () => {
    const css = read('../styles/search.css');
    expect(css).toMatch(/\.qm-pill-clear \{[^}]*width: 44px;[^}]*height: 44px;/s);
    expect(css).toMatch(/\.qm-msearch-cancel \{[^}]*min-width: 44px;[^}]*min-height: 44px;/s);
    expect(css).toMatch(/\.qm-pill \{[^}]*height: 52px;/s);
  });
});
