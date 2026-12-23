import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MODULE_SEARCH,
  UNIFIED_MAX_QUERY,
  calendarRequestQuery,
  calendarSearchArg,
} from '../apps/mobile/src/lib/unified-search.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const screens = {
  calendar: read('../apps/mobile/src/screens/CalendarScreen.tsx'),
  people: read('../apps/mobile/src/screens/PeopleScreen.tsx'),
  files: read('../apps/mobile/src/screens/FilesScreen.tsx'),
};
const quanty = read('../apps/mobile/src/components/ModuleQuanty.tsx');
const bar = read('../apps/mobile/src/components/ModuleSearchBar.tsx');
const inbox = read('../apps/mobile/src/screens/InboxScreen.tsx');
const unified = read('../apps/mobile/src/components/UnifiedResults.tsx');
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

  it('clears a stale debounced query immediately when the current pill is blank', () => {
    expect(calendarRequestQuery('', 'standup')).toBeUndefined();
    expect(calendarRequestQuery('   \t', 'standup')).toBeUndefined();
    expect(calendarRequestQuery('st', 'standup')).toBe('standup');
    expect(calendarRequestQuery('new', 'standup')).toBe('standup');
    expect(calendarRequestQuery('standup', 'standup')).toBe('standup');
    expect(calendarRequestQuery('  standup ', ' standup ')).toBe('standup');
    expect(calendarRequestQuery('x'.repeat(500), 'x'.repeat(500))).toHaveLength(UNIFIED_MAX_QUERY);
    expect(screens.calendar).toContain('const eventQ = calendarRequestQuery(query, debounced);');
  });

  it('calls listEvents with two arguments when the pill is blank', () => {
    expect(screens.calendar).toContain(
      'eventQ === undefined ? listEvents(startIso, endIso) : listEvents(startIso, endIso, eventQ)',
    );
    // One shared range+query key guards both request outcomes and snapshot checks.
    const rangeKey = "const rangeKey = `${startIso}/${endIso}/${eventQ ?? ''}`;";
    expect(count(screens.calendar, rangeKey)).toBe(1);
    expect(screens.calendar).toContain('const hasSnapshot = loadedRange.current === rangeKey;');
    expect(screens.calendar).toContain('const failureCurrent = error !== null && failedRange.current === rangeKey;');
    expect(screens.calendar).toContain('loadedRange.current = rangeKey;');
    expect(screens.calendar).toContain('failedRange.current = rangeKey;');
    expect(screens.calendar).toContain('[startIso, endIso, eventQ, rangeKey]');
    expect(screens.calendar).not.toContain("startIso + '/' + endIso + '/' + (eventQ ?? '')");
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

describe('unified search host wiring (Wave 68)', () => {
  it('omits mail on Inbox only, using the default own group without a label prop', () => {
    expect(count(inbox, '<UnifiedResults')).toBe(1);
    expect(count(inbox, 'ownGroup=')).toBe(0);
    expect(inbox).not.toContain('resultsTitle=');
    expect(unified).toContain("ownGroup = 'mail'");

    expect(screens.people).toContain('ownGroup="people"');
    expect(screens.files).toContain('ownGroup="files"');
    expect(screens.calendar).toContain('ownGroup="events"');
    for (const source of Object.values(screens)) {
      expect(count(source, '<UnifiedResults')).toBe(1);
      expect(source).not.toContain('resultsTitle=');
      expect(source).toContain('showMailFilters={false}');
    }
    expect(unified).not.toContain('resultsTitle=');
    expect(unified).toContain("key === 'mail'");
  });

  it('narrows ThreadDetail explicitly in Inbox so all four result types route without fallthrough', () => {
    const start = inbox.indexOf('const openUnifiedTarget = (target: UnifiedTarget) => {');
    const end = inbox.indexOf('};', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = inbox.slice(start, end);
    expect(body).toContain("if (target.screen === 'ThreadDetail') navigation.navigate('ThreadDetail', target.params);");
    expect(body.indexOf("target.screen === 'ThreadDetail'")).toBeLessThan(body.indexOf("target.screen === 'EventDetail'"));
    expect(body).toContain("navigation.navigate('EventDetail', target.params)");
    expect(body).toContain("navigation.navigate('ContactDetail', target.params)");
    expect(body).toContain("navigation.navigate('FileViewer', target.params)");
  });
});

describe('Calendar search is hosted in every view and local loading/failure state', () => {
  const searchStart = screens.calendar.indexOf('  if (searchActive) {');
  const searchEnd = screens.calendar.indexOf('  } else if (blocking || failure) {');
  const searchBranch = screens.calendar.slice(searchStart, searchEnd);

  it('renders one unified block inside a single top-level search branch before normal blocks', () => {
    expect(searchStart).toBeGreaterThan(-1);
    expect(searchEnd).toBeGreaterThan(searchStart);
    expect(screens.calendar).toContain('const searchActive = searchFocused || !!query.trim();');
    expect(screens.calendar).toContain('showMailFilters={false}');
    expect(count(screens.calendar, '<UnifiedResults')).toBe(1);
    expect(count(screens.calendar, '{unified}')).toBe(1);
    expect(count(searchBranch, '{unified}')).toBe(1);
    const markers = [
      '  } else if (blocking || failure) {',
      "  } else if (view === 'day' || view === 'threeDay') {",
      "  } else if (view === 'month') {",
      '  } else {',
    ];
    let previous = searchStart;
    for (const marker of markers) {
      const at = screens.calendar.indexOf(marker, previous);
      expect(at).toBeGreaterThanOrEqual(previous);
      previous = at + 1;
    }
    expect(previous).toBeGreaterThan(searchEnd);
    expect(searchBranch).not.toContain('{topPicker}');
    expect(searchBranch).toContain('<ScrollView');
    expect(searchBranch).toContain('refreshControl={refreshControl}');
    expect(searchBranch).toContain('keyboardShouldPersistTaps="handled"');
    expect(searchBranch).toContain('{...scrollHandlers}');
  });

  it('keeps local loader, retryable error and events below the unified block without nesting TimeGrid', () => {
    expect(searchBranch.indexOf('{unified}')).toBeLessThan(searchBranch.indexOf('{localLoading ? <StateView loading /> : null}'));
    expect(searchBranch).toContain("{localFailure ? <StateView error={localFailure} onRetry={() => void load('initial')} /> : null}");
    expect(searchBranch).toContain('<AgendaView events={localEvents} from={selected} days={3} onPress={openEvent} />');
    expect(searchBranch).toContain('<AgendaView events={localEvents} from={selected} days={AGENDA_DAYS} onPress={openEvent} />');
    expect(searchBranch).toContain('<DayList events={localEvents} day={selected} onPress={openEvent} />');
    expect(searchBranch).not.toContain('<TimeGrid');
    expect(searchBranch).not.toContain('<MonthGrid');
    expect(searchBranch).not.toContain('<WeekStrip');
    expect(count(screens.calendar, '<TimeGrid')).toBe(1);
    expect(screens.calendar).toContain('events={visibleEvents}');
    expect(screens.calendar).toContain("days={view === 'day' ? 1 : 3}");
    expect(screens.calendar).toContain('<DayList events={visibleEvents} day={selected} onPress={openEvent} />');
    expect(screens.calendar).toContain('<AgendaView events={visibleEvents} from={selected} days={AGENDA_DAYS} onPress={openEvent} />');
  });

  it('guards the local list, normal view, dots and banner against stale queries and ranges', () => {
    expect(screens.calendar).toContain("const failedRange = useRef('');");
    expect(screens.calendar).toContain("failedRange.current = '';");
    expect(screens.calendar).toContain('const hasSnapshot = loadedRange.current === rangeKey;');
    expect(screens.calendar).toContain('const failureCurrent = error !== null && failedRange.current === rangeKey;');
    expect(screens.calendar).toContain("const querySettled = (calendarSearchArg(query) ?? '') === (eventQ ?? '');");
    expect(screens.calendar).toContain('const blocking = !hasSnapshot && !failureCurrent ? <StateView loading /> : null;');
    expect(screens.calendar).toContain('const failure = error && !hasSnapshot && failureCurrent ? <StateView error={error} onRetry={() => void load(\'initial\')} /> : null;');
    expect(screens.calendar).toContain('if (!hasSnapshot || !querySettled) return result;');
    expect(screens.calendar).toContain('}, [visibleEvents, hasSnapshot, querySettled]);');
    expect(screens.calendar).toContain('{querySettled && failureCurrent && hasSnapshot ? (');
    expect(screens.calendar).toContain('const localFailure = searchActive && querySettled && !hasSnapshot && failureCurrent ? error : null;');
    expect(screens.calendar).toContain('const localLoading = searchActive && !localFailure && (!querySettled || loading || !hasSnapshot);');
    expect(screens.calendar).toContain('const localEvents = searchActive && querySettled && hasSnapshot ? visibleEvents : [];');
    expect(screens.calendar).toContain('() => events.filter((event) => !hiddenCalendars.includes(event.calendarId))');
  });

  it('preserves selected date and view state and restores normal picker/grid views after search exits', () => {
    expect(screens.calendar).toContain('const [selected, setSelected] = useState<Date>');
    expect(screens.calendar).toContain("const [view, setView] = useState<ViewMode>('agenda');");
    expect(searchBranch).not.toContain('setSelected(');
    expect(searchBranch).not.toContain('setView(');
    expect(searchBranch).not.toContain('setExpanded(');
    expect(count(screens.calendar, '{topPicker}')).toBe(4);
    expect(screens.calendar.indexOf('  if (searchActive) {')).toBeLessThan(screens.calendar.indexOf('  } else if (blocking || failure) {'));
  });
});
