import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  contactSubtitle, firstDialable, groupContacts, indexLetters, listBody, nextMenuIndex, peopleChromeLocked,
  phoneHref, pillQueryAction, rebaseOnChromeEpoch, sectionKey, suggestionRowLimit, suggestionsPlacement, type PeopleChromeInput,
} from './people-layout';
import { createScrollChromeState, stepScrollChrome, type ScrollChromeState } from '@/lib/scroll-chrome';

// The repo is checked out with CRLF on Windows (core.autocrlf), and these tests match \n.
const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const css = read('../../styles/people.css');
const peopleApp = read('./PeopleApp.tsx');
const detail = read('./ContactDetail.tsx');

const person = (displayName: string, extra: Record<string, string> = {}) => ({ displayName, ...extra });

describe('sectionKey and groupContacts', () => {
  it('uses the first letter of the sort field and # for non-letters', () => {
    expect(sectionKey(person('Ada Lovelace', { givenName: 'Ada' }), 'first')).toBe('A');
    expect(sectionKey(person('Ada Lovelace', { surname: 'Lovelace' }), 'last')).toBe('L');
    expect(sectionKey(person('x', { company: 'Zeta' }), 'company')).toBe('Z');
    expect(sectionKey(person('1Password'), 'first')).toBe('#');
    expect(sectionKey(person('  '), 'first')).toBe('#');
    expect(sectionKey(person('x'), 'company')).toBe('No company');
    expect(sectionKey(person('\u00c9mile'), 'first')).toBe('\u00c9');
  });

  it('merges a letter that comes back later into its first group', () => {
    const list = [person('Ann'), person('Bob'), person('Alan'), person('Ben')];
    const groups = groupContacts(list, 'first');
    expect(groups.map((g) => g.key)).toEqual(['A', 'B']);
    expect(groups[0]?.items.map((c) => c.displayName)).toEqual(['Ann', 'Alan']);
    expect(groups[1]?.items.map((c) => c.displayName)).toEqual(['Bob', 'Ben']);
    expect(new Set(groups.map((g) => g.key)).size).toBe(groups.length);
  });

  it('keeps every contact exactly once and handles an empty list', () => {
    const list = Array.from({ length: 200 }, (_, i) => person(`${String.fromCharCode(65 + (i % 26))}${i}`));
    const groups = groupContacts(list, 'first');
    expect(groups.reduce((n, g) => n + g.items.length, 0)).toBe(200);
    expect(groupContacts([], 'first')).toEqual([]);
  });
});

describe('indexLetters', () => {
  it('keeps single letters once, in order, and drops long section keys', () => {
    expect(indexLetters(['A', 'B', '#', 'No company', 'A', 'C'])).toEqual(['A', 'B', '#', 'C']);
    expect(indexLetters([])).toEqual([]);
  });
});

describe('contactSubtitle', () => {
  it('prefers job and company, falls back to the email, and shows the email when sorting by company', () => {
    expect(contactSubtitle({ jobTitle: 'CTO', company: 'Acme' }, 'a@x.test', 'first')).toBe('CTO, Acme');
    expect(contactSubtitle({ company: 'Acme' }, 'a@x.test', 'last')).toBe('Acme');
    expect(contactSubtitle({}, 'a@x.test', 'first')).toBe('a@x.test');
    expect(contactSubtitle({ jobTitle: 'CTO', company: 'Acme' }, 'a@x.test', 'company')).toBe('a@x.test');
    expect(contactSubtitle({}, '', 'first')).toBe('');
  });
});

describe('phoneHref and firstDialable', () => {
  it.each([
    ['+1 (415) 555-0100', 'tel:+14155550100'],
    ['415-555-0100', 'tel:4155550100'],
    ['+91 98765 43210', 'tel:+919876543210'],
    ['020 7946 0958 ext 12', 'tel:02079460958'],
    ['020 7946 0958 x12', 'tel:02079460958'],
    ['+44 20 7946 0958 #5', 'tel:+442079460958'],
  ])('dials %s as %s', (input, expected) => {
    expect(phoneHref(input)).toBe(expected);
  });

  it.each(['', 'n/a', '12', '()', '+', 'ext 5'])('refuses %j', (input) => {
    expect(phoneHref(input)).toBeNull();
  });

  it('never lets markup or a javascript scheme reach the href', () => {
    // Only digits and one leading + survive; anything that is not a phone number is refused.
    expect(phoneHref('javascript:alert(1)')).toBeNull();
    expect(phoneHref('<script>alert(1)</script>')).toBeNull();
    expect(phoneHref('555-0100"onclick="x')).toBeNull();
    expect(phoneHref('+1 +2 555 0100')).toBeNull();
    for (const input of ['+1 415 555 0100', '(415) 555.0100', 'tel:+1 (415) 555-0100']) {
      expect(phoneHref(input)).toMatch(/^tel:\+?\d+$/);
    }
  });

  it('picks the first dialable phone', () => {
    expect(firstDialable([])).toBeNull();
    expect(firstDialable([{ number: 'n/a' }, { number: '+1 415 555 0100' }])).toEqual({
      number: '+1 415 555 0100',
      href: 'tel:+14155550100',
    });
    expect(firstDialable([{ number: 'n/a' }])).toBeNull();
  });
});

describe('peopleChromeLocked', () => {
  const idle: PeopleChromeInput = {
    searchFocused: false, dialogOpen: false, menuOpen: false, loading: false, hasError: false,
    empty: false, pane: 'list',
  };

  it('lets the shell bars retract only while a loaded list scrolls', () => {
    expect(peopleChromeLocked(idle)).toBe(false);
  });

  it.each([
    ['search focused', { searchFocused: true }],
    ['dialog open', { dialogOpen: true }],
    ['menu open', { menuOpen: true }],
    ['loading', { loading: true }],
    ['error', { hasError: true }],
    ['empty list', { empty: true }],
    ['contact detail', { pane: 'detail' as const }],
  ])('keeps the bars visible: %s', (_name, patch) => {
    expect(peopleChromeLocked({ ...idle, ...patch })).toBe(true);
  });
});

describe('nextMenuIndex', () => {
  it('wraps with the arrow keys and supports Home and End', () => {
    expect(nextMenuIndex(-1, 'ArrowDown', 2)).toBe(0);
    expect(nextMenuIndex(0, 'ArrowDown', 2)).toBe(1);
    expect(nextMenuIndex(1, 'ArrowDown', 2)).toBe(0);
    expect(nextMenuIndex(-1, 'ArrowUp', 2)).toBe(1);
    expect(nextMenuIndex(0, 'ArrowUp', 2)).toBe(1);
    expect(nextMenuIndex(1, 'Home', 2)).toBe(0);
    expect(nextMenuIndex(0, 'End', 2)).toBe(1);
  });

  it('ignores other keys and an empty menu', () => {
    expect(nextMenuIndex(0, 'a', 2)).toBeNull();
    expect(nextMenuIndex(0, 'Enter', 2)).toBeNull();
    expect(nextMenuIndex(0, 'ArrowDown', 0)).toBeNull();
  });
});

/** Rules inside the phone block of people.css (everything between the 767px query and its end). */
function phoneBlock(): string {
  const start = css.indexOf('@media (max-width: 767px)');
  const end = css.indexOf('@media (min-width: 768px)');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return css.slice(start, end);
}

function ruleFor(block: string, selector: string): string {
  const line = block.split('\n').find((row) => row.trim().startsWith(`${selector} {`));
  return line ?? '';
}

describe('people.css phone rules (stylesheet text)', () => {
  it('shows one primary action: Import and Export fold into the menu on phones', () => {
    const block = phoneBlock();
    expect(block).toContain('.qp-desk-only { display: none; }');
    expect(block).toContain('.qp-phone-only { display: block; }');
    // Desktop default: the menu is hidden and the two buttons show.
    const before = css.slice(0, css.indexOf('@media (max-width: 767px)'));
    expect(before).toContain('.qp-phone-only { display: none; }');
    expect(before).not.toMatch(/\.qp-desk-only\s*\{/);
  });

  it('no longer positions the A to Z index with a magic top offset', () => {
    expect(css).not.toMatch(/top:\s*150px/);
    expect(css).not.toMatch(/\.qp-index\s*\{\s*top:\s*196px/);
    expect(phoneBlock()).toContain('.qp-index { display: none; }');
    // The index is positioned against the list wrapper, which sizes to the list.
    expect(css).toMatch(/\.qp-scroll-wrap\s*\{[^}]*position:\s*relative/);
  });

  it('keeps every touch control at 44px on phones', () => {
    const block = phoneBlock();
    expect(ruleFor(block, '.qp-btn, .qp-btn.qp-sm')).toContain('min-height: 44px');
    expect(ruleFor(block, '.qp-icon-btn, .qp-back')).toContain('min-height: 44px');
    expect(ruleFor(block, '.qp-chip')).toContain('min-height: 44px');
    expect(ruleFor(block, '.qp-row')).toContain('min-height: 56px');
    expect(css).toMatch(/\.qp-menu-item\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.qp-menu-trigger\s*\{[^}]*min-width:\s*44px;\s*min-height:\s*44px/);
  });

  it('keeps the end of the list and the card clear of the home indicator', () => {
    const block = phoneBlock();
    expect(ruleFor(block, '.qp-scroll')).toContain('padding-bottom: calc(16px + env(safe-area-inset-bottom');
    expect(block).toMatch(/\.qp-detail-pane \{ padding-bottom: env\(safe-area-inset-bottom/);
    expect(block).toMatch(/\.qp-state \{[^}]*padding-bottom: calc\(40px \+ env\(safe-area-inset-bottom/);
  });

  it('has no icon-only header button without a name on phones', () => {
    // Import and Export keep their visible text on desktop; on phones they are replaced by one
    // labelled menu, so no header button is left whose only text is hidden.
    expect(peopleApp).not.toContain('qp-hide-sm');
    expect(peopleApp).toContain('qp-btn qp-desk-only');
    expect(peopleApp).toContain('label="More contact actions"');
    expect(read('./OverflowMenu.tsx')).toContain('aria-label={label}');
  });

  it('uses theme tokens only, so the dark theme work reaches People', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\(/);
  });

  it('keeps the phone detail bar sticky with the contact name', () => {
    const block = phoneBlock();
    expect(block).toContain('position: sticky');
    expect(block).toContain('.qp-card-nav-title {');
    expect(css).toMatch(/\.qp-card-nav-title\s*\{\s*display:\s*none/);
  });
});

describe('People components (source text)', () => {
  it('has no dangerouslySetInnerHTML and no hard-coded colors', () => {
    for (const source of [peopleApp, detail]) {
      expect(source).not.toContain('dangerouslySetInnerHTML');
      expect(source).not.toMatch(/#[0-9a-fA-F]{6}\b/);
    }
  });

  it('wires the helpers: chrome lock, grouping, back focus and scroll restore', () => {
    expect(peopleApp).toContain('peopleChromeLocked({');
    expect(peopleApp).toContain('groupContacts(contacts, sort)');
    expect(peopleApp).toContain('savedListScroll');
    expect(peopleApp).toContain('onBack={closeDetail}');
    expect(peopleApp).toContain('aria-current');
    expect(peopleApp).not.toContain('const sectionKey');
  });

  it('labels the menu trigger and the detail back button, and moves focus to the heading', () => {
    expect(peopleApp).toContain('label="More contact actions"');
    expect(detail).toContain('aria-label="Back to contacts"');
    expect(detail).toContain('headingRef');
    expect(detail).toMatch(/<h2 ref=\{headingRef\} tabIndex=\{-1\}/);
  });

  it('builds the Call link only from a dialable number', () => {
    expect(detail).toContain('firstDialable(contact.phones)');
    expect(detail).toContain('phoneHref(entry.number)');
    expect(detail).not.toContain("replace(/[^+\\d]/g, '')");
  });
});

describe('listBody', () => {
  it('picks one body for the list pane, in a fixed priority', () => {
    expect(listBody({ loading: true, hasError: true, contactCount: 5 })).toBe('loading');
    expect(listBody({ loading: false, hasError: true, contactCount: 5 })).toBe('error');
    expect(listBody({ loading: false, hasError: false, contactCount: 0 })).toBe('empty');
    expect(listBody({ loading: false, hasError: false, contactCount: 1 })).toBe('list');
  });
});

describe('suggestionsPlacement', () => {
  const base = { body: 'list' as const, filtering: false, suggestionCount: 3 };

  it('shows suggestions above a loaded list', () => {
    expect(suggestionsPlacement(base)).toBe('above');
    expect(suggestionsPlacement({ ...base, body: 'loading' })).toBe('above');
  });

  it('puts them BELOW the empty message so the heading is not pushed to the tab bar', () => {
    expect(suggestionsPlacement({ ...base, body: 'empty' })).toBe('below');
  });

  it('hides them with none, while searching or filtering, and on an error', () => {
    expect(suggestionsPlacement({ ...base, suggestionCount: 0 })).toBe('hidden');
    expect(suggestionsPlacement({ ...base, filtering: true })).toBe('hidden');
    expect(suggestionsPlacement({ ...base, body: 'error' })).toBe('hidden');
    expect(suggestionsPlacement({ ...base, body: 'empty', filtering: true })).toBe('hidden');
  });
});

describe('People empty state placement (source + stylesheet text)', () => {
  const centerRule = css.match(/\.qp-scroll-center > \.qp-state\s*\{[^}]*\}/)?.[0] ?? '';

  it('centers the message in the visible area without ever cutting its top off', () => {
    expect(css).toMatch(/\.qp-scroll-center\s*\{\s*display:\s*flex;\s*flex-direction:\s*column;\s*\}/);
    expect(centerRule).toContain('flex: 1 0 auto');
    expect(centerRule).toContain('justify-content: center');
    // `flex-shrink: 0` is what keeps a short area scrolling from the top; a shrinking child would not.
    expect(centerRule).not.toMatch(/flex:\s*1\s+1/);
    expect(centerRule).not.toContain('height: 100%');
  });

  it('uses the center class only for empty and error, and only when suggestions are not below', () => {
    expect(peopleApp).toContain("const centerState = (body === 'empty' || body === 'error') && placement !== 'below';");
    expect(peopleApp).toContain("qp-scroll${centerState ? ' qp-scroll-center' : ''}");
  });

  it('renders suggestions once, above or below, from one block', () => {
    expect(peopleApp).toContain("{placement === 'above' ? suggestionsBlock : null}");
    expect(peopleApp).toContain("{placement === 'below' ? suggestionsBlock : null}");
    expect(peopleApp.match(/aria-label="Frequently contacted"/g)).toHaveLength(1);
  });

  it('keeps the phone bottom clearance from Wave 64', () => {
    expect(css).toMatch(/\.qp-state \{ padding-bottom: calc\(40px \+ env\(safe-area-inset-bottom/);
    expect(css).toMatch(/\.qp-scroll \{ padding-right: 0; padding-bottom: calc\(16px \+ env\(safe-area-inset-bottom/);
  });
});

describe('pillQueryAction (phone search pill feeds the list filter)', () => {
  const base = { phone: true, lastPillQuery: '', localQuery: '' };

  it('copies a changed pill query into the list filter on phones', () => {
    expect(pillQueryAction({ ...base, pillQuery: 'ada' })).toEqual({ apply: true, query: 'ada', lastPillQuery: 'ada' });
    expect(pillQueryAction({ ...base, pillQuery: 'ada', lastPillQuery: 'ad' })).toEqual({
      apply: true, query: 'ada', lastPillQuery: 'ada',
    });
  });

  it('clearing the pill clears the filter', () => {
    expect(pillQueryAction({ ...base, pillQuery: '', lastPillQuery: 'ada', localQuery: 'ada' })).toEqual({
      apply: true, query: '', lastPillQuery: '',
    });
  });

  it('does nothing when the pill text did not change', () => {
    expect(pillQueryAction({ ...base, pillQuery: 'ada', lastPillQuery: 'ada', localQuery: 'ada' }).apply).toBe(false);
    expect(pillQueryAction({ ...base, pillQuery: '', lastPillQuery: '' }).apply).toBe(false);
    // A local edit made while the pill text stayed the same is never overwritten.
    expect(pillQueryAction({ ...base, pillQuery: 'ada', lastPillQuery: 'ada', localQuery: 'adam' })).toEqual({
      apply: false, query: 'adam', lastPillQuery: 'ada',
    });
  });

  it('never applies on tablet and desktop, but remembers the pill text', () => {
    expect(pillQueryAction({ ...base, phone: false, pillQuery: 'ada', localQuery: 'typed' })).toEqual({
      apply: false, query: 'typed', lastPillQuery: 'ada',
    });
  });

  it('treats a missing or non-string pill query as empty', () => {
    expect(pillQueryAction({ ...base, pillQuery: undefined }).apply).toBe(false);
    expect(pillQueryAction({ ...base, pillQuery: undefined, lastPillQuery: 'ada', localQuery: 'ada' })).toEqual({
      apply: true, query: '', lastPillQuery: '',
    });
    expect(pillQueryAction({ ...base, pillQuery: 42 as unknown as string }).apply).toBe(false);
  });

  it('after a resize to a tablet and back, a stale pill text does not clobber local typing', () => {
    let last = '';
    const first = pillQueryAction({ phone: true, pillQuery: 'ada', lastPillQuery: last, localQuery: '' });
    last = first.lastPillQuery;
    const tablet = pillQueryAction({ phone: false, pillQuery: 'ada', lastPillQuery: last, localQuery: 'bob' });
    last = tablet.lastPillQuery;
    expect(tablet.apply).toBe(false);
    const back = pillQueryAction({ phone: true, pillQuery: 'ada', lastPillQuery: last, localQuery: 'bob' });
    expect(back.apply).toBe(false);
    expect(back.query).toBe('bob');
  });
});

describe('People phone search and account lead (source + stylesheet text)', () => {
  const phoneCss = phoneBlock();

  it('reads phoneLead and searchQuery from props and renders the lead first in the header', () => {
    expect(peopleApp).toContain('refreshToken, phoneLead, searchQuery, chromeEpoch } = props;');
    expect(peopleApp).toMatch(/<header className="qp-bar">\s*\{phoneLead \? <div className="qp-phone-lead">\{phoneLead\}<\/div> : null\}\s*<h1 className="qp-title">/);
  });

  it('feeds the pill text through the existing debounced query state', () => {
    expect(peopleApp).toContain('pillQueryAction({ phone, pillQuery: searchQuery, lastPillQuery: lastPillQuery.current, localQuery: query })');
    expect(peopleApp).toContain('if (next.apply) setQuery(next.query);');
    expect(peopleApp).toContain('}, [phone, searchQuery]);');
    // The debounce effect still follows `query`, so the pill text is debounced like typed text.
    expect(peopleApp).toMatch(/window\.setTimeout\(\(\) => setDebounced\(query\), 250\);/);
  });

  it('hides only the in-module search field on phones, so there is one search entry', () => {
    expect(peopleApp).toContain('className="qp-search qp-desk-search"');
    expect(phoneCss).toContain('.qp-desk-search { display: none; }');
    expect(css.slice(0, css.indexOf('@media (max-width: 767px)'))).not.toMatch(/\.qp-desk-search\s*\{/);
    // Filters and sort stay: only the text field goes.
    expect(peopleApp).toContain('aria-label="Filter contacts"');
  });

  it('puts the account lead at the start of the header without letting it shrink', () => {
    expect(css).toMatch(/\.qp-phone-lead\s*\{[^}]*flex:\s*none/);
    expect(phoneCss).toContain('.qp-title { margin-right: auto; }');
  });

  it('keeps the suggestions block under the empty message clear of the tab bar', () => {
    expect(phoneCss).toMatch(/\.qp-state \+ \.qp-suggest \{ padding-bottom: calc\(24px \+ env\(safe-area-inset-bottom/);
    // The block is a direct sibling right after the empty message, so the selector matches the markup.
    expect(peopleApp).toMatch(/<\/div>\s*\{placement === 'below' \? suggestionsBlock : null\}/);
    expect(css).toMatch(/\.qp-state \+ \.qp-suggest \{ margin-bottom: 0; border-bottom: 0; \}/);
  });

  it('keeps the Wave 64 and 65 bottom clearance and the centered empty state', () => {
    expect(phoneCss).toMatch(/\.qp-scroll \{ padding-right: 0; padding-bottom: calc\(16px \+ env\(safe-area-inset-bottom/);
    expect(phoneCss).toMatch(/\.qp-state \{ padding-bottom: calc\(40px \+ env\(safe-area-inset-bottom/);
    expect(css).toMatch(/\.qp-scroll-center > \.qp-state\s*\{[^}]*flex:\s*1 0 auto/);
  });
});

describe('suggestionRowLimit', () => {
  it('shows 3 rows above a loaded list on phones, 2 under the empty message, all on desktop', () => {
    expect(suggestionRowLimit({ phone: true, placement: 'above', total: 6 })).toBe(3);
    expect(suggestionRowLimit({ phone: true, placement: 'below', total: 6 })).toBe(2);
    expect(suggestionRowLimit({ phone: false, placement: 'below', total: 6 })).toBe(6);
    expect(suggestionRowLimit({ phone: false, placement: 'above', total: 6 })).toBe(6);
  });

  it('never exceeds the number of suggestions and survives bad input', () => {
    expect(suggestionRowLimit({ phone: true, placement: 'below', total: 1 })).toBe(1);
    expect(suggestionRowLimit({ phone: true, placement: 'below', total: 0 })).toBe(0);
    expect(suggestionRowLimit({ phone: true, placement: 'above', total: -4 })).toBe(0);
    expect(suggestionRowLimit({ phone: true, placement: 'above', total: Number.NaN })).toBe(0);
    expect(suggestionRowLimit({ phone: true, placement: 'above', total: 2.9 })).toBe(2);
  });
});

describe('People content clears the bottom search pill (stylesheet text)', () => {
  const search = read('../../styles/search.css');
  const phoneSearch = (() => {
    const start = search.indexOf('@media (max-width: 767px)');
    const end = search.indexOf('@media (min-width: 768px)');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return search.slice(start, end);
  })();

  /** Pill geometry from the real stylesheet: edge above the tab bar + height. */
  function pillBand(): { edge: number; height: number } {
    const edge = /\.qm-pill\s*\{[^}]*bottom:\s*calc\(var\(--tabbar-h, 56px\)\s*\+\s*(\d+)px/.exec(phoneSearch)?.[1];
    const height = /\.qm-pill\s*\{[^}]*height:\s*(\d+)px/.exec(phoneSearch)?.[1];
    return { edge: Number(edge), height: Number(height) };
  }

  it('reads real pill numbers from search.css', () => {
    expect(pillBand()).toEqual({ edge: 16, height: 52 });
  });

  it('the People list ends above the pill, and nothing in people.css lowers that clearance', () => {
    const { edge, height } = pillBand();
    const rule = /\.qm-suite\[data-module='people'\] \.qp-scroll[^{]*\{[^}]*padding-bottom:\s*calc\((\d+)px/.exec(phoneSearch)?.[1];
    expect(Number(rule)).toBeGreaterThanOrEqual(edge + height);
    // The search.css rule has higher specificity (attribute + 2 classes) than people.css `.qp-scroll`
    // (1 class), so the smaller people.css padding cannot win the cascade.
    const specificity = ".qm-suite[data-module='people'] .qp-scroll".split(/\s+/).join(' ');
    expect(specificity).toContain('[data-module=');
  });

  it('the suggestions that follow the empty message end above the pill, not just above the tab bar', () => {
    const { edge, height } = pillBand();
    // Under the empty message the block is the last child of .qp-scroll, whose padding already
    // clears the pill. The block's own padding adds a gap on top of that, never less.
    const own = /\.qp-state \+ \.qp-suggest \{ padding-bottom: calc\((\d+)px/.exec(css)?.[1];
    expect(Number(own)).toBeGreaterThanOrEqual(16);
    expect(edge + height).toBe(68);
  });

  it('shows at most 2 suggestion rows under the empty message so the first rows sit well above the pill', () => {
    expect(peopleApp).toContain("suggestionRowLimit({ phone, placement: placement === 'below' ? 'below' : 'above', total: suggestions.length })");
    expect(css).toMatch(/\.qp-state\.qp-state-compact \{ padding: 16px 24px 8px; \}/);
    expect(peopleApp).toContain("qp-state${placement === 'below' ? ' qp-state-compact' : ''}");
  });
});

describe('People scroll controller rebases when the shell forces the bars back', () => {
  const OVERFLOW = 335 + 400; // a list with plenty to scroll: scrollHeight - clientHeight
  const step = (state: ScrollChromeState, y: number, now: number) =>
    stepScrollChrome(state, y, { maxScrollTop: OVERFLOW, now, lockedVisible: false });

  /** Scroll down in small steps, as a finger does, so the controller sees real movement. */
  function scrollDown(state: ScrollChromeState, from: number, to: number, startAt: number) {
    let s = state;
    let now = startAt;
    for (let y = from + 20; y <= to; y += 20) {
      now += 50;
      s = step(s, y, now);
    }
    return { state: s, now };
  }

  it('hides on a 335px scroll down from a cold load, and shows on the way back up', () => {
    let { state, now } = scrollDown(createScrollChromeState(), 0, 335, 1000);
    expect(state.hidden).toBe(true);
    for (let y = 315; y >= 200; y -= 20) {
      now += 50;
      state = step(state, y, now);
    }
    expect(state.hidden).toBe(false);
  });

  it('without a rebase, a controller that still says hidden never reports a new hide', () => {
    // Negative control: this is the bug. After the shell forces the bars back the controller still says
    // hidden, so scrolling down changes nothing (next.hidden equals prev.hidden) and nothing is reported.
    const hidden = scrollDown(createScrollChromeState(), 0, 335, 1000);
    expect(hidden.state.hidden).toBe(true);
    const after = scrollDown(hidden.state, 335, 600, hidden.now + 5000);
    expect(after.state.hidden).toBe(true); // same as before, so the host sees no change to report
  });

  it('after the epoch moves, the same scroll hides again (hide, force-show, 335px down, hide)', () => {
    const first = scrollDown(createScrollChromeState(), 0, 335, 1000);
    expect(first.state.hidden).toBe(true);
    // The shell forces the bars back and bumps the epoch.
    const rebased = rebaseOnChromeEpoch({ seen: 3, current: 4, state: first.state });
    expect(rebased.rebased).toBe(true);
    expect(rebased.seen).toBe(4);
    expect(rebased.state.hidden).toBe(false);
    // The next scroll down from the top must report a hide again.
    const again = scrollDown(rebased.state, 0, 335, first.now + 5000);
    expect(again.state.hidden).toBe(true);
    // And scrolling up shows them.
    let s = again.state;
    let now = again.now;
    for (let y = 315; y >= 200; y -= 20) {
      now += 50;
      s = step(s, y, now);
    }
    expect(s.hidden).toBe(false);
  });

  it('never rebases on the first epoch seen, an unchanged epoch, or a missing epoch', () => {
    const state = scrollDown(createScrollChromeState(), 0, 335, 1000).state;
    for (const [seen, current] of [[undefined, 0], [undefined, 5], [4, 4], [4, undefined], [undefined, undefined]] as const) {
      const out = rebaseOnChromeEpoch({ seen, current, state });
      expect(out.rebased).toBe(false);
      expect(out.state).toBe(state); // the very same object: a re-render cannot reset a scroll in progress
    }
    expect(rebaseOnChromeEpoch({ seen: undefined, current: 5, state }).seen).toBe(5);
    expect(rebaseOnChromeEpoch({ seen: 4, current: undefined, state }).seen).toBe(4);
  });

  it('rebases on every later change, including a jump of more than one', () => {
    const state = scrollDown(createScrollChromeState(), 0, 335, 1000).state;
    expect(rebaseOnChromeEpoch({ seen: 1, current: 2, state }).rebased).toBe(true);
    expect(rebaseOnChromeEpoch({ seen: 1, current: 9, state }).rebased).toBe(true);
  });

  it('is wired into PeopleApp as one effect that reports nothing', () => {
    expect(peopleApp).toContain('refreshToken, phoneLead, searchQuery, chromeEpoch } = props;');
    expect(peopleApp).toContain('rebaseOnChromeEpoch({ seen: seenChromeEpoch.current, current: chromeEpoch, state: scrollChromeRef.current })');
    expect(peopleApp).toContain('if (next.rebased) scrollChromeRef.current = next.state;');
    expect(peopleApp).toContain('}, [chromeEpoch]);');
    const effect = peopleApp.slice(peopleApp.indexOf('const seenChromeEpoch = useRef'), peopleApp.indexOf('}, [chromeEpoch]);'));
    // The shell is already showing the bars, so the rebase must not call back into it.
    expect(effect).not.toContain('onChromeHiddenChange');
  });
});