/**
 * Pure rules for the phone search pill: the one search entry on every phone screen.
 * The pill is fixed at the bottom, on the same row as the module's floating action button, and opens a
 * sheet whose results are grouped over Mail, Events, People and Files. Typing also filters the module's
 * own list, so there is no second search field on the screen.
 */
import type { SuiteModule } from './app-shell';
import { shortQuery } from './search-entry';

/** Geometry shared with the floating action buttons (shell.css .qm-fab, calendar.css .qm-cal-fab). */
export const PILL_EDGE_PX = 16;
export const PILL_HEIGHT_PX = 52;
export const PILL_FAB_PX = 52;
export const PILL_GAP_PX = 8;
/** Room a scroller needs at its end so its last row clears the pill: edge + pill + a 12px gap. */
export const PILL_CLEARANCE_PX = PILL_EDGE_PX + PILL_HEIGHT_PX + 12;

/** What each module filters, for the placeholder: "Search events". */
export const MODULE_SEARCH_NOUN: Record<SuiteModule, string> = {
  mail: 'mail',
  calendar: 'events',
  people: 'contacts',
  files: 'files',
};

/** Modules that draw a round action button at the bottom right on phones. */
export function moduleHasFab(module: SuiteModule): boolean {
  return module === 'mail' || module === 'calendar';
}

/** Distance from the right edge: the pill stops short of the action button, and gets the whole row without one. */
export function pillRightInsetPx(module: SuiteModule): number {
  return PILL_EDGE_PX + (moduleHasFab(module) ? PILL_FAB_PX + PILL_GAP_PX : 0);
}

/** Mail's placeholder follows the header title ("Inbox", "Unread", a label name); other modules use their noun. */
export function pillPlaceholder(module: SuiteModule, mailTitle: string): string {
  if (module !== 'mail') return `Search ${MODULE_SEARCH_NOUN[module]}`;
  const title = mailTitle.trim();
  if (!title || /^search/i.test(title)) return 'Search mail';
  return `Search ${title.toLowerCase()}`;
}

/** Accessible name. It always contains the visible text, so voice control can say what it sees. */
export function pillLabel(module: SuiteModule, mailTitle: string, query: string): string {
  const q = shortQuery(query);
  return q ? `Search, current search ${q}` : pillPlaceholder(module, mailTitle);
}

/** The pill steps aside for the full-screen mail reader, like the Compose button. */
export function pillVisible(module: SuiteModule, mailReaderOpen: boolean): boolean {
  return !(module === 'mail' && mailReaderOpen);
}

/* ------------------------------------------------------------------ */
/* Module query: one {module, query} pair held by the suite shell      */
/* ------------------------------------------------------------------ */

export interface ModuleQuery {
  module: SuiteModule;
  query: string;
}

/** The text a module should filter by. Anything typed for another module reads as empty. */
export function scopedQuery(state: ModuleQuery | null, module: SuiteModule): string {
  return state && state.module === module ? state.query : '';
}

/** New state after typing in the sheet. Mail keeps its own applied query, so it never stores one here. */
export function nextModuleQuery(module: SuiteModule, query: string): ModuleQuery | null {
  if (module === 'mail') return null;
  return query.trim() === '' ? null : { module, query };
}

/** Switching modules clears the filter, so each module starts unfiltered. */
export function dropStaleQuery(state: ModuleQuery | null, module: SuiteModule): ModuleQuery | null {
  return state && state.module !== module ? null : state;
}

/* ------------------------------------------------------------------ */
/* Applying typed text to the list                                     */
/* ------------------------------------------------------------------ */

/**
 * Mail runs a server search on every change of its query and has no debounce of its own, so the sheet
 * waits briefly. Calendar, People and Files already debounce their filter by 250 ms, so they get the text at once.
 */
export function applyDelayMs(module: SuiteModule): number {
  return module === 'mail' ? 250 : 0;
}

export interface ApplyScheduler {
  /** Queue a value; a newer value replaces an older one that has not run yet. */
  schedule(value: string): void;
  /** Run the queued value now. Called when the sheet closes, so closing early never drops the last keystroke. */
  flush(): void;
  /** Drop the queued value, for example when the module changes. */
  cancel(): void;
  readonly pending: boolean;
}

type TimerHandle = ReturnType<typeof setTimeout>;

export function createApplyScheduler(
  delayMs: () => number,
  apply: (value: string) => void,
  timers: { set: (fn: () => void, ms: number) => TimerHandle; clear: (handle: TimerHandle) => void } = {
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (handle) => clearTimeout(handle),
  },
): ApplyScheduler {
  let handle: TimerHandle | null = null;
  let queued: string | null = null;
  const run = () => {
    if (handle !== null) timers.clear(handle);
    handle = null;
    const value = queued;
    queued = null;
    if (value !== null) apply(value);
  };
  return {
    schedule(value) {
      queued = value;
      if (handle !== null) timers.clear(handle);
      const ms = delayMs();
      if (ms <= 0) {
        handle = null;
        run();
        return;
      }
      handle = timers.set(run, ms);
    },
    flush: run,
    cancel() {
      if (handle !== null) timers.clear(handle);
      handle = null;
      queued = null;
    },
    get pending() {
      return queued !== null;
    },
  };
}

/** Footer line of the results list. It says what Enter does in this module. */
export function sheetEnterHint(module: SuiteModule, query: string): string {
  const q = shortQuery(query);
  return module === 'mail'
    ? `Press Enter to search all mail for \u201c${q}\u201d`
    : `Press Enter to show matching ${MODULE_SEARCH_NOUN[module]}`;
}
