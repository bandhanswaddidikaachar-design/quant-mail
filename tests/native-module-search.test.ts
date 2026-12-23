import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MODULE_SEARCH, UNIFIED_MAX_QUERY, calendarSearchArg } from '../apps/mobile/src/lib/unified-search.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const screens = {
  calendar: read('../apps/mobile/src/screens/CalendarScreen.tsx'),
  people: read('../apps/mobile/src/screens/PeopleScreen.tsx'),
  files: read('../apps/mobile/src/screens/FilesScreen.tsx'),
};
const quanty = read('../apps/mobile/src/components/ModuleQuanty.tsx');
const bar = read('../apps/mobile/src/components/ModuleSearchBar.tsx');
const count = (text: string, needle: string | RegExp) =>
  typeof needle === 'string' ? text.split(needle).length - 1 : (text.match(needle) ?? []).length;

describe('module search config', () => {
  it('gives each screen a placeholder and keeps the old FAB labels', () => {
    expect(MODULE_SEARCH.calendar).toEqual({ placeholder: 'Search events', action: { label: 'New event' } });
    expect(MODULE_SEARCH.people).toEqual({ placeholder: 'Search people', action: { label: 'New contact' } });
    expect(MODULE_SEARCH.files).toEqual({ placeholder: 'Search files', action: null });
  });
});

describe('calendar search argument (verify-4 #522 point 2)', () => {
  it('sends no q for a blank pill, so the request is exactly the pre-search one', () => {
    for (const blank of ['', ' ', '\t\n']) expect(calendarSearchArg(blank)).toBeUndefined();
  });

  it('sends the trimmed text, capped at the route limit', () => {
    expect(calendarSearchArg('  standup ')).toBe('standup');
    expect(calendarSearchArg('x'.repeat(500))).toHaveLength(UNIFIED_MAX_QUERY);
  });

  it('calls listEvents with two arguments when the pill is blank', () => {
    expect(screens.calendar).toContain(
      'eventQ === undefined ? listEvents(startIso, endIso) : listEvents(startIso, endIso, eventQ)',
    );
    // The loaded-range key includes the query, so a cleared search is never mistaken for the searched snapshot.
    expect(count(screens.calendar, '`${startIso}/${endIso}/${eventQ ?? \'\'}`')).toBe(2);
  });
});

describe('one search entry and at most one FAB per screen (verify-4 #522 point 3)', () => {
  for (const [name, source] of Object.entries(screens)) {
    it(`${name}: exactly one search field, the bottom pill`, () => {
      expect(count(source, '<ModuleSearchBar')).toBe(1);
      expect(count(source, '<TextInput')).toBe(0);
      expect(source).not.toContain('styles.searchBox}');
    });

    it(`${name}: no separate floating button`, () => {
      expect(count(source, '<Fab ')).toBe(0);
      expect(source).not.toMatch(/import \{[^}]*\bFab\b/);
    });

    it(`${name}: Quanty is hosted on the screen and never switches tabs`, () => {
      expect(source).toContain('const quanty = useModuleQuanty(navigation);');
      expect(source).toContain('trailing={quanty.button}');
      expect(count(source, '{quanty.sheet}')).toBe(1);
      expect(source).not.toContain('openQuanty');
    });

    it(`${name}: cross-app groups skip the mail-only filters`, () => {
      expect(source).toContain('showMailFilters={false}');
    });
  }

  it('keeps New event and New contact with their exact actions', () => {
    expect(screens.calendar).toContain(
      "action={{ label: 'New event', onPress: () => newEvent(defaultStart(selected)) }}",
    );
    expect(screens.people).toContain(
      "action={{ label: 'New contact', onPress: () => navigation?.navigate('ContactEditor') }}",
    );
    // People's header icon for New contact is gone, so the action exists once.
    expect(count(screens.people, "label=\"New contact\"")).toBe(0);
    expect(count(screens.people, "navigate('ContactEditor')")).toBe(1);
    expect(screens.files).not.toContain('action={{');
  });
});

describe('ModuleSearchBar and ModuleQuanty', () => {
  it('uses 44pt-or-larger targets and the same pill as Inbox', () => {
    expect(bar).toContain("import { SearchPill } from './SearchPill';");
    expect(bar).toMatch(/action: \{\s*width: 56,\s*height: 56,/);
    expect(bar).toContain('accessibilityLabel={action.label}');
  });

  it('opens Quanty in place, and Settings and Search through MainTabs like quanty-navigation', () => {
    expect(quanty).toContain("onOpenSettings={() => go('MainTabs', { screen: 'Settings' })}");
    expect(quanty).toContain("onOpenSearch={(query) => go('MainTabs', { screen: 'Search', params: { query } })}");
    expect(quanty).not.toContain("navigate('Mail'");
  });
});
