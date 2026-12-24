/**
 * QuantMail Mobile - Calendar tab: Agenda, Day, 3 Day, Week, Work week and Month views.
 * Contract: $TEMP/kilo/qm-engines-contract.md.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshControl, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import {
  EventOccurrence,
  listCalendars,
  listEvents,
  onCalendarChanged,
} from '../lib/api-calendar';
import { Avatar } from '../components/people/Avatar';
import { useTabScrollChrome } from '../lib/scroll-chrome';
import { rn } from '../lib/mail-utils';
import { HeaderBar, HeaderIconButton, OptionSheet, StateView, errorText } from '../components/calendar/common';
import { ModuleSearchBar } from '../components/ModuleSearchBar';
import { useModuleQuanty } from '../components/ModuleQuanty';
import { fetchPrefs, readCachedPrefs, type CalendarPrefs } from '../lib/api-settings';
import {
  CALENDAR_VIEW_OPTIONS,
  DEFAULT_CALENDAR_PREFS,
  calendarWindow,
  normalizeCalendarPrefs,
  shiftDate,
  timedColumns,
  viewFromPref,
  workHoursFor,
  type CalendarViewMode,
} from '../lib/calendar-views';
import { UnifiedResults } from '../components/UnifiedResults';
import { calendarRequestQuery, calendarSearchArg, MODULE_SEARCH, NO_MAIL_FILTERS, type UnifiedTarget } from '../lib/unified-search';
import {
  IconBack,
  IconCalendar,
  IconCalendarDays,
  IconColumns,
  IconDown,
  IconList,
  IconNext,
  IconUp,
} from '../components/calendar/icons';
import { AgendaView, DayList, TimeGrid } from '../components/calendar/EventViews';
import { DotsByDay, MonthGrid, PickerSheet, WeekStrip } from '../components/calendar/MonthViews';
import {
  MONTHS,
  addDays,
  calendarColorHex,
  dateKey,
  eventRange,
  isSameDay,
  parseDateKey,
  startOfDay,
} from '../components/calendar/dates';

type ViewMode = CalendarViewMode;

const AGENDA_DAYS = 30;

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.background },
  titleBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 6, minHeight: 44, paddingVertical: 4 },
  title: { color: c.text, fontSize: 20, fontWeight: '700', flexShrink: 1 },
  handle: {
    alignItems: 'center',
    justifyContent: 'center',
    height: 24,
    borderBottomWidth: 1,
    borderBottomColor: c.borderSubtle,
  },
  body: { flex: 1 },
  todayNum: { position: 'absolute', color: c.text, fontSize: 9, fontWeight: '700', top: 15 },
}));

function parseRouteDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !value) return null;
  const key = parseDateKey(value.slice(0, 10));
  if (key) return key;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : startOfDay(d);
}

/** Next whole hour today, or 9 AM on another day. */
function defaultStart(day: Date): Date {
  const now = new Date();
  if (isSameDay(day, now)) {
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1, 0);
    return next.getDate() === day.getDate() ? next : new Date(day.getFullYear(), day.getMonth(), day.getDate(), 23, 0);
  }
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9, 0);
}

export function CalendarScreen(props: { navigation?: any; route?: any }): React.ReactElement {
  const styles = useStyles();
  const { colors } = useTheme();
  const narrow = rn.Dimensions.get('window').width < 360;
  const navigation = props.navigation;

  const [selected, setSelected] = useState<Date>(() => parseRouteDate(props.route?.params?.date) ?? startOfDay(new Date()));
  const [view, setView] = useState<ViewMode>('agenda');
  const [calPrefs, setCalPrefs] = useState<CalendarPrefs>(() => ({ ...DEFAULT_CALENDAR_PREFS }));
  const appliedDefaultView = useRef<CalendarPrefs['defaultView'] | null>(null);
  const viewPicked = useRef(false);
  const applyCalendarPrefs = useCallback((raw?: Partial<CalendarPrefs> | null) => {
    const next = normalizeCalendarPrefs(raw);
    setCalPrefs(next);
    // Take the saved default view when it changes (at focus), but never overwrite a view the user chose.
    if (appliedDefaultView.current !== next.defaultView) {
      appliedDefaultView.current = next.defaultView;
      if (!viewPicked.current) setView(viewFromPref(next.defaultView));
    }
  }, []);
  const [expanded, setExpanded] = useState(false);
  const [events, setEvents] = useState<EventOccurrence[]>([]);
  const [hiddenCalendars, setHiddenCalendars] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showPicker, setShowPicker] = useState(false);
  const [showViews, setShowViews] = useState(false);
  const requestId = useRef(0);
  const inFlight = useRef(false);
  const loadedRange = useRef('');
  const failedRange = useRef('');
  // Event search from the bottom pill. A blank pill leaves `q` undefined, so the request is unchanged.
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [searchCommit, setSearchCommit] = useState(0);
  const quanty = useModuleQuanty(navigation);
  const scrollHandlers = useTabScrollChrome(
    showPicker || showViews || searchFocused || !!query || quanty.open,
    `${view}:${dateKey(selected)}:${expanded}`,
  );
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), 250);
    return () => clearTimeout(t);
  }, [query]);
  const eventQ = calendarRequestQuery(query, debounced);
  const openUnified = (target: UnifiedTarget) => {
    setSearchCommit((n) => n + 1);
    navigation?.navigate(target.screen, target.params);
  };

  const routeDate = props.route?.params?.date;
  useEffect(() => {
    const parsed = parseRouteDate(routeDate);
    if (parsed) setSelected(parsed);
  }, [routeDate]);

  useFocusEffect(
    useCallback(() => {
      let alive = true;
      viewPicked.current = false;
      void (async () => {
        try {
          const cached = await readCachedPrefs();
          if (alive) applyCalendarPrefs(cached.calendar);
        } catch {
          // Cached prefs are best-effort; remote prefs below still apply.
        }
        try {
          const remote = await fetchPrefs();
          if (alive) applyCalendarPrefs(remote.calendar);
        } catch {
          // Offline: keep the cached calendar prefs.
        }
      })();
      return () => {
        alive = false;
      };
    }, [applyCalendarPrefs])
  );

  const timedColumnsForView = timedColumns(view, selected, calPrefs);
  const calendarRange = calendarWindow(selected, calPrefs, AGENDA_DAYS);
  const windowStart = calendarRange.start;
  const windowEnd = calendarRange.end;
  const startIso = windowStart.toISOString();
  const endIso = windowEnd.toISOString();
  const rangeKey = `${startIso}/${endIso}/${eventQ ?? ''}`;
  const hasSnapshot = loadedRange.current === rangeKey;
  const failureCurrent = error !== null && failedRange.current === rangeKey;
  const querySettled = (calendarSearchArg(query) ?? '') === (eventQ ?? '');

  const load = useCallback(
    async (mode: 'initial' | 'refresh' | 'silent') => {
      if (mode === 'refresh') {
        setRefreshing(true);
        if (inFlight.current) return;
      }
      inFlight.current = true;
      const id = (requestId.current += 1);
      if (mode === 'initial') {
        setLoading(true);
        setError(null);
        failedRange.current = '';
      }
      try {
        const [list, calendars] = await Promise.all([
          eventQ === undefined ? listEvents(startIso, endIso) : listEvents(startIso, endIso, eventQ),
          listCalendars().catch(() => []),
        ]);
        if (id !== requestId.current) return;
        setHiddenCalendars(calendars.filter((cal) => cal.visible === false).map((cal) => cal.id));
        loadedRange.current = rangeKey;
        failedRange.current = '';
        setEvents(list);
        setError(null);
      } catch (e) {
        if (id !== requestId.current) return;
        failedRange.current = rangeKey;
        setError(errorText(e));
      } finally {
        if (id === requestId.current) {
          inFlight.current = false;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [startIso, endIso, eventQ, rangeKey]
  );

  useEffect(() => {
    void load('initial');
  }, [load]);

  useEffect(() => onCalendarChanged(() => void load('silent')), [load]);

  const visibleEvents = useMemo(
    () => events.filter((event) => !hiddenCalendars.includes(event.calendarId)),
    [events, hiddenCalendars]
  );

  const dots = useMemo<DotsByDay>(() => {
    const result: DotsByDay = {};
    if (!hasSnapshot || !querySettled) return result;
    for (const event of visibleEvents) {
      const range = eventRange(event);
      const color = calendarColorHex(event.color);
      let day = startOfDay(range.start);
      let guard = 0;
      while (day.getTime() < range.end.getTime() && guard < 60) {
        const key = dateKey(day);
        const list = (result[key] ??= []);
        if (!list.includes(color)) list.push(color);
        day = addDays(day, 1);
        guard += 1;
      }
    }
    return result;
  }, [visibleEvents, hasSnapshot, querySettled]);

  const openEvent = useCallback(
    (event: EventOccurrence) => {
      // The occurrence id (`${seriesId}:${originalStart}`) addresses a single instance of a series.
      navigation?.navigate('EventDetail', {
        eventId: event.occurrenceId || event.id,
        occurrenceStart: event.occurrenceStart,
      });
    },
    [navigation]
  );

  const newEvent = useCallback(
    (start: Date) => {
      const end = new Date(start.getTime() + 60 * 60 * 1000);
      navigation?.navigate('EventEditor', { start: start.toISOString(), end: end.toISOString() });
    },
    [navigation]
  );

  const step = (direction: 1 | -1) => {
    setSelected((prev) => shiftDate(view, prev, direction));
  };

  const today = new Date();
  const title = `${MONTHS[selected.getMonth()]}${selected.getFullYear() === today.getFullYear() ? '' : ` ${selected.getFullYear()}`}`;
  const showMonthGrid = view === 'month' || expanded;

  const refreshControl = (
    <RefreshControl refreshing={refreshing} onRefresh={() => void load('refresh')} tintColor={colors.accent} />
  );

  const topPicker = (
    <View>
      {showMonthGrid ? (
        <MonthGrid month={selected} selected={selected} dots={dots} weekStart={calPrefs.weekStart} onSelect={setSelected} />
      ) : (
        <WeekStrip selected={selected} dots={dots} weekStart={calPrefs.weekStart} onSelect={setSelected} />
      )}
      {view !== 'month' ? (
        <TouchableOpacity
          style={styles.handle}
          onPress={() => setExpanded(!expanded)}
          accessibilityRole="button"
          accessibilityLabel={expanded ? 'Collapse month' : 'Expand month'}
          hitSlop={{ top: 10, bottom: 10, left: 40, right: 40 }}
        >
          {expanded ? <IconUp size={18} color={colors.muted} /> : <IconDown size={18} color={colors.muted} />}
        </TouchableOpacity>
      ) : null}
    </View>
  );

  const workHours = workHoursFor(calPrefs);
  const timedBody = (
    <View style={styles.body}>
      {topPicker}
      <TimeGrid
        key={`${view}-${dateKey(selected)}`}
        events={visibleEvents}
        start={selected}
        days={view === 'day' ? 1 : 3}
        dayDates={timedColumnsForView}
        workDays={calPrefs.workDays}
        workHours={workHours}
        onSelectDay={(day) => {
          const next = startOfDay(day);
          setSelected(next);
          if (view !== 'day') {
            viewPicked.current = true;
            setView('day');
          }
        }}
        selectedDay={selected}
        onPressEvent={openEvent}
        onPressSlot={newEvent}
        refreshControl={refreshControl}
        scrollHandlers={scrollHandlers}
      />
    </View>
  );

  const unified = (
    <UnifiedResults
      query={query}
      focused={searchFocused}
      filters={NO_MAIL_FILTERS}
      onToggleFilter={() => undefined}
      onPickRecent={setQuery}
      onOpen={openUnified}
      commitToken={searchCommit}
      showMailFilters={false}
      ownGroup="events"
    />
  );

  const blocking = !hasSnapshot && !failureCurrent ? <StateView loading /> : null;
  const failure = error && !hasSnapshot && failureCurrent ? <StateView error={error} onRetry={() => void load('initial')} /> : null;

  const searchActive = searchFocused || !!query.trim();
  const localFailure = searchActive && querySettled && !hasSnapshot && failureCurrent ? error : null;
  const localLoading = searchActive && !localFailure && (!querySettled || loading || !hasSnapshot);
  const localEvents = searchActive && querySettled && hasSnapshot ? visibleEvents : [];

  let content: React.ReactElement;
  if (searchActive) {
    content = (
      <ScrollView
        style={styles.body}
        refreshControl={refreshControl}
        keyboardShouldPersistTaps="handled"
        {...scrollHandlers}
      >
        {unified}
        {localLoading ? <StateView loading /> : null}
        {localFailure ? <StateView error={localFailure} onRetry={() => void load('initial')} /> : null}
        {!localLoading && !localFailure && querySettled && hasSnapshot
          ? view === 'threeDay'
            ? <AgendaView events={localEvents} from={selected} days={3} onPress={openEvent} />
            : view === 'agenda'
              ? <AgendaView events={localEvents} from={selected} days={AGENDA_DAYS} onPress={openEvent} />
              : <DayList events={localEvents} day={selected} onPress={openEvent} />
          : null}
        <View style={{ height: 96 }} />
      </ScrollView>
    );
  } else if (blocking || failure) {
    content = (
      <View style={styles.body}>
        {topPicker}
        {blocking ?? failure}
      </View>
    );
  } else if (view === 'day' || view === 'threeDay') {
    content = timedBody;
  } else if (view === 'week' || view === 'workweek') {
    content = timedBody;
  } else if (view === 'month') {
    content = (
      <ScrollView style={styles.body} refreshControl={refreshControl} keyboardShouldPersistTaps="handled" {...scrollHandlers}>
        {topPicker}
        <DayList events={visibleEvents} day={selected} onPress={openEvent} />
        <View style={{ height: 96 }} />
      </ScrollView>
    );
  } else {
    content = (
      <View style={styles.body}>
        {topPicker}
        <ScrollView style={styles.body} refreshControl={refreshControl} keyboardShouldPersistTaps="handled" {...scrollHandlers}>
          <AgendaView events={visibleEvents} from={selected} days={AGENDA_DAYS} onPress={openEvent} />
          <View style={{ height: 96 }} />
        </ScrollView>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <HeaderBar left={narrow ? undefined : <Avatar name="Me" seed="me" size={32} />}>
        <TouchableOpacity
          style={styles.titleBtn}
          onPress={() => setShowPicker(true)}
          accessibilityRole="button"
          accessibilityLabel={`${title}, choose date`}
        >
          <Text
            style={[styles.title, { fontSize: narrow ? 17 : 20 }]}
            numberOfLines={2}
            maxFontSizeMultiplier={1.3}
          >
            {title}
          </Text>
          <View style={{ marginLeft: 4 }}>
            <IconDown size={18} color={colors.muted} />
          </View>
        </TouchableOpacity>
        <HeaderIconButton label="Previous" onPress={() => step(-1)}>
          <IconBack size={22} color={colors.text} />
        </HeaderIconButton>
        <HeaderIconButton label="Next" onPress={() => step(1)}>
          <IconNext size={22} color={colors.text} />
        </HeaderIconButton>
        <HeaderIconButton label="Today" onPress={() => setSelected(startOfDay(new Date()))}>
          <IconCalendar size={22} color={colors.text} />
          <Text style={styles.todayNum}>{today.getDate()}</Text>
        </HeaderIconButton>
        <HeaderIconButton label="Change view" onPress={() => setShowViews(true)}>
          {view === 'month' ? (
            <IconCalendarDays size={22} color={colors.text} />
          ) : view === 'agenda' ? (
            <IconList size={22} color={colors.text} />
          ) : (
            <IconColumns size={22} color={colors.text} />
          )}
        </HeaderIconButton>
      </HeaderBar>

      {querySettled && failureCurrent && hasSnapshot ? (
        <TouchableOpacity onPress={() => void load('refresh')} accessibilityRole="button">
          <Text style={{ padding: 12, color: colors.danger }}>Calendar could not refresh. Tap to retry.</Text>
        </TouchableOpacity>
      ) : null}
      {content}

      <ModuleSearchBar
        value={query}
        onChangeText={setQuery}
        placeholder={MODULE_SEARCH.calendar.placeholder}
        onFocusChange={setSearchFocused}
        onSubmit={() => setSearchCommit((n) => n + 1)}
        trailing={quanty.button}
        action={{ label: 'New event', onPress: () => newEvent(defaultStart(selected)) }}
        locked={searchFocused || !!query}
      />

      <PickerSheet
        visible={showPicker}
        mode="date"
        title="Go to date"
        value={selected}
        weekStart={calPrefs.weekStart}
        onChange={(next) => setSelected(startOfDay(next))}
        onClose={() => setShowPicker(false)}
      />
      <OptionSheet<ViewMode>
        visible={showViews}
        title="View"
        selected={view}
        options={CALENDAR_VIEW_OPTIONS.map((option) => ({
          value: option.value,
          label: option.label,
          icon: option.value === 'agenda'
            ? <IconList size={20} color={colors.text} />
            : option.value === 'month'
              ? <IconCalendarDays size={20} color={colors.text} />
              : option.value === 'day'
                ? <IconCalendar size={20} color={colors.text} />
                : <IconColumns size={20} color={colors.text} />,
        }))}
        onSelect={(next) => {
          viewPicked.current = true;
          setView(next);
        }}
        onClose={() => setShowViews(false)}
      />
      {quanty.sheet}
    </View>
  );
}

export default CalendarScreen;
