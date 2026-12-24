/**
 * QuantMail Mobile - New / edit event (modal).
 * Contract: $TEMP/kilo/qm-engines-contract.md.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { UNSTABLE_usePreventRemove } from '@react-navigation/native';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { rn } from '../lib/mail-utils';
import {
  Attendee,
  Calendar,
  EventInput,
  EventScope,
  Recurrence,
  ShowAs,
  TimeSlot,
  createEvent,
  getAvailability,
  getEvent,
  listCalendars,
  updateEvent,
} from '../lib/api-calendar';
import { ContactSuggestion, suggestContacts } from '../lib/api-people';
import { eventDraftSnapshot } from '../lib/event-editor-draft';
import { liveSaveError } from '../lib/editor-save-error';
import { readCachedPrefs } from '../lib/api-settings';
import { Avatar } from '../components/people/Avatar';
import { HeaderBar, HeaderTextButton, OptionSheet, StateView, errorText } from '../components/calendar/common';
import { PickerSheet } from '../components/calendar/MonthViews';
import {
  IconBell,
  IconCalendar,
  IconClock,
  IconLayers,
  IconPin,
  IconRepeat,
  IconText,
  IconUsers,
  IconVideo,
  IconX,
} from '../components/calendar/icons';
import {
  REMINDER_OPTIONS,
  REPEAT_LABELS,
  RepeatKey,
  SHOW_AS_OPTIONS,
  addDays,
  calendarColorHex,
  eventRange,
  formatDateShort,
  formatTime,
  localDayToUtcIso,
  randomMeetingUrl,
  recurrenceFor,
  recurrenceSummary,
  reminderLabel,
  repeatKeyOf,
  showAsLabel,
  startOfDay,
} from '../components/calendar/dates';

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.background },
  scroll: { paddingBottom: 60 },
  titleInput: {
    color: c.text,
    fontSize: 22,
    fontWeight: '600',
    paddingHorizontal: 16,
    paddingVertical: 16,
    borderBottomWidth: 1,
    borderBottomColor: c.borderSubtle,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    minHeight: 52,
    borderBottomWidth: 1,
    borderBottomColor: c.borderSubtle,
  },
  rowIcon: { width: 32 },
  rowLabel: { flex: 1, color: c.text, fontSize: 16 },
  rowValue: { color: c.textSecondary, fontSize: 15, marginLeft: 8 },
  timeRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 8 },
  timeLabel: { width: 52, color: c.textSecondary, fontSize: 14 },
  pill: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: c.surface,
    marginRight: 8,
  },
  pillText: { color: c.text, fontSize: 15 },
  input: { flex: 1, color: c.text, fontSize: 16, paddingVertical: 14 },
  multiline: { flex: 1, color: c.text, fontSize: 16, paddingVertical: 14, minHeight: 100, textAlignVertical: 'top' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 16, paddingTop: 8 },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 4,
    paddingRight: 8,
    paddingVertical: 4,
    borderRadius: 16,
    backgroundColor: c.accentSubtle,
    marginRight: 6,
    marginBottom: 6,
  },
  chipText: { color: c.text, fontSize: 14, marginHorizontal: 6, maxWidth: 200 },
  suggestion: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 48, paddingVertical: 8 },
  suggestionName: { color: c.text, fontSize: 15 },
  suggestionEmail: { color: c.textSecondary, fontSize: 13 },
  slots: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 48, paddingBottom: 10 },
  slot: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: c.accent,
    marginRight: 6,
    marginBottom: 6,
  },
  slotText: { color: c.accent, fontSize: 13, fontWeight: '600' },
  slotHint: { color: c.muted, fontSize: 13, paddingHorizontal: 48, paddingBottom: 10 },
  meetUrl: { color: c.textSecondary, fontSize: 13, paddingHorizontal: 48, paddingBottom: 10 },
  error: { color: c.danger, fontSize: 14, paddingHorizontal: 16, paddingVertical: 10 },
  errorBanner: { backgroundColor: c.dangerSubtle, borderBottomWidth: 1, borderBottomColor: c.danger },
  swatch: { width: 12, height: 12, borderRadius: 6, marginLeft: 8 },
}));

type Picker = { field: 'start' | 'end'; mode: 'date' | 'time' } | null;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function roundToNextHalfHour(date: Date): Date {
  const d = new Date(date);
  d.setSeconds(0, 0);
  const m = d.getMinutes();
  d.setMinutes(m === 0 || m === 30 ? m : m < 30 ? 30 : 60);
  return d;
}

export function EventEditorScreen(props: { navigation?: any; route?: any }): React.ReactElement {
  const styles = useStyles();
  const { colors } = useTheme();
  const navigation = props.navigation;
  const params = props.route?.params ?? {};
  const rawId: string | undefined = params.eventId;
  const scope: EventScope = params.scope === 'this' ? 'this' : 'all';
  // "All events" edits address the series; "This event" edits address the occurrence id.
  const targetId = rawId ? (scope === 'all' ? rawId.split(':')[0]! : rawId) : undefined;
  const isEdit = !!targetId;

  const initialStart = useMemo(() => {
    const parsed = params.start ? new Date(params.start) : null;
    return parsed && !Number.isNaN(parsed.getTime()) ? parsed : roundToNextHalfHour(new Date());
  }, []);
  const initialEnd = useMemo(() => {
    const parsed = params.end ? new Date(params.end) : null;
    return parsed && !Number.isNaN(parsed.getTime()) && parsed > initialStart
      ? parsed
      : new Date(initialStart.getTime() + 60 * 60 * 1000);
  }, []);

  const [loading, setLoading] = useState(isEdit);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveErrorSnapshotRef = useRef<string | null>(null);
  const latestSnapshotRef = useRef('');
  const [baseline, setBaseline] = useState<string | null>(null);
  const [allowLeave, setAllowLeave] = useState(false);
  const savingRef = useRef(false);
  const allowLeaveRef = useRef(false);
  const pendingActionRef = useRef<any>(null);
  const prompting = useRef(false);
  const dirtyRef = useRef(false);

  // Prefill from a detected event in an email (ThreadScreen). Existing events load their own values.
  const initialTitle = !isEdit && typeof params.title === 'string' ? params.title.slice(0, 255) : '';
  const initialAllDay = !isEdit && params.allDay === true;
  const initialDescription =
    !isEdit && typeof params.description === 'string' ? params.description.slice(0, 20000) : '';
  const [title, setTitle] = useState(initialTitle);
  const [allDay, setAllDay] = useState(initialAllDay);
  const [start, setStart] = useState<Date>(initialStart);
  const [end, setEnd] = useState<Date>(initialEnd);
  const [recurrence, setRecurrence] = useState<Recurrence | null>(null);
  const [location, setLocation] = useState('');
  const [attendees, setAttendees] = useState<Attendee[]>([]);
  const [meetingUrl, setMeetingUrl] = useState<string | null>(null);
  const [reminder, setReminder] = useState<number | null>(15);
  const [showAs, setShowAs] = useState<ShowAs>('busy');
  const [calendarId, setCalendarId] = useState<string | undefined>(undefined);
  const [description, setDescription] = useState(initialDescription);
  const [calendars, setCalendars] = useState<Calendar[]>([]);

  const [picker, setPicker] = useState<Picker>(null);
  const [sheet, setSheet] = useState<'repeat' | 'reminder' | 'showAs' | 'calendar' | null>(null);
  const [personQuery, setPersonQuery] = useState('');
  const [suggestions, setSuggestions] = useState<ContactSuggestion[]>([]);
  const [slots, setSlots] = useState<TimeSlot[] | null>(null);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [weekStart, setWeekStart] = useState<number | undefined>(undefined);

  const load = async () => {
    setLoadError(null);
    setBaseline(null);
    allowLeaveRef.current = false;
    setAllowLeave(false);
    const blankCreateBaseline = (nextCalendarId?: string) =>
      eventDraftSnapshot({
        title: initialTitle,
        allDay: initialAllDay,
        start: initialStart,
        end: initialEnd,
        recurrence: null,
        location: '',
        attendees: [],
        meetingUrl: null,
        reminder: 15,
        showAs: 'busy',
        calendarId: nextCalendarId,
        description: initialDescription,
        personQuery: '',
      });
    // Seed the create baseline before awaiting calendars so early non-title edits are guarded.
    if (!targetId) setBaseline(blankCreateBaseline());
    try {
      const cals = await listCalendars().catch(() => [] as Calendar[]);
      setCalendars(cals);
      if (!targetId) {
        const defaultCalendarId = (cals.find((c) => c.isDefault) ?? cals[0])?.id;
        setCalendarId(defaultCalendarId);
        setBaseline(blankCreateBaseline(defaultCalendarId));
        return;
      }
      setLoading(true);
      const event = await getEvent(targetId);
      const range = eventRange(event);
      const nextTitle = event.title ?? '';
      const nextAllDay = range.allDay;
      const nextStart = range.start;
      const nextEnd = range.allDay ? addDays(range.end, -1) : range.end;
      const nextRecurrence = event.recurrence ?? null;
      const nextLocation = event.location ?? '';
      const nextAttendees = event.attendees ?? [];
      const nextMeetingUrl = event.onlineMeetingUrl ?? null;
      const nextReminder = event.reminderMinutes ?? null;
      const nextShowAs = event.showAs ?? 'busy';
      const nextCalendarId = event.calendarId;
      const nextDescription = event.description ?? '';
      setTitle(nextTitle);
      setAllDay(nextAllDay);
      setStart(nextStart);
      setEnd(nextEnd);
      setRecurrence(nextRecurrence);
      setLocation(nextLocation);
      setAttendees(nextAttendees);
      setMeetingUrl(nextMeetingUrl);
      setReminder(nextReminder);
      setShowAs(nextShowAs);
      setCalendarId(nextCalendarId);
      setDescription(nextDescription);
      setBaseline(
        eventDraftSnapshot({
          title: nextTitle,
          allDay: nextAllDay,
          start: nextStart,
          end: nextEnd,
          recurrence: nextRecurrence,
          location: nextLocation,
          attendees: nextAttendees,
          meetingUrl: nextMeetingUrl,
          reminder: nextReminder,
          showAs: nextShowAs,
          calendarId: nextCalendarId,
          description: nextDescription,
          personQuery: '',
        })
      );
    } catch (e) {
      setLoadError(errorText(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let active = true;
    void load();
    void readCachedPrefs().then((prefs) => {
      if (active) setWeekStart(prefs.calendar?.weekStart);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  // Ignore requests that resolve after a selection, a new query or dismissal.
  useEffect(() => {
    const q = personQuery.trim();
    setSuggestions([]);
    if (!q) return;
    let active = true;
    const timer = setTimeout(() => {
      suggestContacts(q, 6)
        .then((list) => {
          if (active) setSuggestions(list.filter((s) => !attendees.some((a) => a.email === s.email)));
        })
        .catch(() => undefined);
    }, 200);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [personQuery, attendees]);

  const addAttendee = (email: string, name?: string) => {
    const address = email.trim().toLowerCase();
    if (!EMAIL_RE.test(address)) {
      if (address) Alert.alert('Check the email address', 'Choose a suggestion or enter a complete address.');
      return;
    }
    if (attendees.some((a) => a.email.toLowerCase() === address)) {
      setPersonQuery('');
      return;
    }
    setAttendees([...attendees, { email: address, name, type: 'required', response: 'none' }]);
    setPersonQuery('');
    setSuggestions([]);
  };

  const setStartKeepingDuration = (next: Date) => {
    const duration = end.getTime() - start.getTime();
    setStart(next);
    setEnd(new Date(next.getTime() + Math.max(duration, allDay ? 0 : 30 * 60 * 1000)));
    setSlots(null);
  };

  const setEndChecked = (next: Date) => {
    if (allDay ? startOfDay(next) < startOfDay(start) : next <= start) {
      setEnd(allDay ? start : new Date(start.getTime() + 30 * 60 * 1000));
    } else {
      setEnd(next);
    }
  };

  const findTimes = async () => {
    setSlotsLoading(true);
    try {
      const dayStart = startOfDay(start);
      const minutes = Math.max(15, Math.round((end.getTime() - start.getTime()) / 60000));
      const { free } = await getAvailability(dayStart.toISOString(), addDays(dayStart, 1).toISOString(), minutes);
      setSlots(free.slice(0, 8));
    } catch {
      setSlots([]);
    } finally {
      setSlotsLoading(false);
    }
  };

  const currentSnapshot = eventDraftSnapshot({
    title,
    allDay,
    start,
    end,
    recurrence,
    location,
    attendees,
    meetingUrl,
    reminder,
    showAs,
    calendarId,
    description,
    personQuery,
  });
  const hasUnsavedChanges = baseline !== null && !loading && !loadError && currentSnapshot !== baseline;
  dirtyRef.current = hasUnsavedChanges;

  // Errors are anchored to the snapshot that produced them: any edit clears them and reverting does not bring them back.
  // Async failures may land after further edits, so anchor to the latest rendered snapshot instead of the closure's.
  latestSnapshotRef.current = currentSnapshot;
  const recordSaveError = (message: string) => {
    saveErrorSnapshotRef.current = latestSnapshotRef.current;
    setSaveError(message);
  };
  const clearSaveError = () => {
    saveErrorSnapshotRef.current = null;
    setSaveError(null);
  };
  const bannerError = liveSaveError({
    error: saveError,
    errorSnapshot: saveErrorSnapshotRef.current,
    currentSnapshot,
    saving,
  });
  useEffect(() => {
    if (saveError && saveErrorSnapshotRef.current !== null && saveErrorSnapshotRef.current !== currentSnapshot) {
      saveErrorSnapshotRef.current = null;
      setSaveError(null);
    }
  }, [saveError, currentSnapshot]);

  const close = () => navigation?.goBack?.();

  const finishLeave = (action?: any) => {
    allowLeaveRef.current = true;
    pendingActionRef.current = action ?? null;
    setAllowLeave(true);
  };

  useEffect(() => {
    if (!allowLeave || saving) return;
    const action = pendingActionRef.current;
    pendingActionRef.current = null;
    if (action && typeof navigation?.dispatch === 'function') navigation.dispatch(action);
    else close();
  }, [allowLeave, saving, navigation]);

  const confirmDiscard = (onDiscard: () => void) => {
    if (prompting.current) return;
    prompting.current = true;
    Alert.alert(
      'Discard changes?',
      'Your changes to this event will be lost.',
      [
        {
          text: 'Discard',
          style: 'destructive',
          onPress: () => {
            prompting.current = false;
            onDiscard();
          },
        },
        {
          text: 'Keep editing',
          style: 'cancel',
          onPress: () => {
            prompting.current = false;
          },
        },
      ],
      {
        cancelable: true,
        onDismiss: () => {
          prompting.current = false;
        },
      }
    );
  };

  const requestClose = () => {
    if (savingRef.current) return;
    close();
  };

  // Guard Back, header X, Android hardware back and iOS modal swipe with the same
  // changed-only prompt; clean forms close immediately without an alert.
  UNSTABLE_usePreventRemove(!allowLeave && (hasUnsavedChanges || saving), ({ data }) => {
    if (allowLeaveRef.current) return;
    if (savingRef.current) return;
    if (!dirtyRef.current) {
      finishLeave(data?.action);
      return;
    }
    confirmDiscard(() => finishLeave(data?.action));
  });

  const save = async () => {
    if (savingRef.current || allowLeaveRef.current) return;
    if (personQuery.trim()) {
      Alert.alert('Unfinished attendee', 'Add the attendee or clear the search field before saving.');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    clearSaveError();
    let timeZone: string | undefined;
    try {
      timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      timeZone = undefined;
    }
    const body: EventInput = {
      title: title.trim() || 'Untitled event',
      isAllDay: allDay,
      start: allDay ? localDayToUtcIso(start) : start.toISOString(),
      end: allDay ? localDayToUtcIso(addDays(startOfDay(end), 1)) : end.toISOString(),
      timeZone,
      location: location.trim() || (isEdit ? null : undefined),
      description: description.trim() || (isEdit ? null : undefined),
      onlineMeetingUrl: meetingUrl ?? (isEdit ? null : undefined),
      attendees: attendees.map((a) => ({ email: a.email, name: a.name, type: a.type, response: a.response })),
      reminderMinutes: reminder,
      showAs,
      calendarId,
    };
    // Occurrence overrides cannot change the series rule.
    if (scope !== 'this') body.recurrence = recurrence ?? (isEdit ? null : undefined);
    try {
      if (targetId) await updateEvent(targetId, body, scope);
      else await createEvent(body);
      finishLeave();
    } catch (e) {
      recordSaveError(errorText(e));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const Switch = rn.Switch;
  const calendar = calendars.find((c) => c.id === calendarId);
  const repeatKey = repeatKeyOf(recurrence);

  const header = (
    <HeaderBar
      onBack={requestClose}
      backIcon={<IconX size={24} color={colors.text} />}
      title={isEdit ? 'Edit event' : 'New event'}
      right={
        saving ? (
          <View style={{ paddingHorizontal: 14 }}>
            <ActivityIndicator color={colors.accent} />
          </View>
        ) : (
          <HeaderTextButton label="Save" onPress={() => void save()} disabled={loading || !!loadError} />
        )
      }
    />
  );

  if (loading || loadError) {
    return (
      <View style={styles.root}>
        {header}
        <StateView loading={loading} error={loadError} onRetry={() => void load()} />
      </View>
    );
  }

  const repeatOptions: { value: RepeatKey; label: string }[] = (
    ['none', 'daily', 'weekdays', 'weekly', 'monthly', 'yearly'] as RepeatKey[]
  ).map((key) => ({ value: key, label: REPEAT_LABELS[key] }));
  if (repeatKey === 'custom') repeatOptions.push({ value: 'custom', label: recurrenceSummary(recurrence) });

  return (
    <View style={styles.root}>
      {header}
      {bannerError ? (
        <View style={styles.errorBanner} accessible accessibilityRole="alert" accessibilityLiveRegion="assertive">
          <Text style={styles.error}>{bannerError}</Text>
        </View>
      ) : null}
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          <TextInput
            style={styles.titleInput}
            value={title}
            onChangeText={setTitle}
            placeholder="Title"
            placeholderTextColor={colors.muted}
            accessibilityLabel="Title"
            autoFocus={!isEdit}
          />

          <View style={styles.row}>
            <View style={styles.rowIcon}>
              <IconClock size={20} color={colors.muted} />
            </View>
            <Text style={styles.rowLabel}>All day</Text>
            <Switch
              value={allDay}
              onValueChange={(v: boolean) => {
                setAllDay(v);
                if (v) setEnd(startOfDay(end) < startOfDay(start) ? start : end);
                else if (end <= start) setEnd(new Date(start.getTime() + 60 * 60 * 1000));
              }}
              trackColor={{ true: colors.accent, false: colors.border }}
              accessibilityLabel="All day"
            />
          </View>

          <View style={[styles.row, { flexDirection: 'column', alignItems: 'stretch', paddingLeft: 48 }]}>
            {(['start', 'end'] as const).map((field) => {
              const value = field === 'start' ? start : end;
              return (
                <View key={field} style={styles.timeRow}>
                  <Text style={styles.timeLabel}>{field === 'start' ? 'Starts' : 'Ends'}</Text>
                  <TouchableOpacity
                    style={styles.pill}
                    onPress={() => setPicker({ field, mode: 'date' })}
                    accessibilityLabel={`${field} date`}
                  >
                    <Text style={styles.pillText}>{formatDateShort(value)}</Text>
                  </TouchableOpacity>
                  {!allDay ? (
                    <TouchableOpacity
                      style={styles.pill}
                      onPress={() => setPicker({ field, mode: 'time' })}
                      accessibilityLabel={`${field} time`}
                    >
                      <Text style={styles.pillText}>{formatTime(value)}</Text>
                    </TouchableOpacity>
                  ) : null}
                </View>
              );
            })}
          </View>

          {scope !== 'this' ? (
            <TouchableOpacity style={styles.row} onPress={() => setSheet('repeat')} accessibilityLabel="Repeat">
              <View style={styles.rowIcon}>
                <IconRepeat size={20} color={colors.muted} />
              </View>
              <Text style={styles.rowLabel}>Repeat</Text>
              <Text style={styles.rowValue}>{recurrence ? recurrenceSummary(recurrence) : 'Never'}</Text>
            </TouchableOpacity>
          ) : null}

          <View style={styles.row}>
            <View style={styles.rowIcon}>
              <IconPin size={20} color={colors.muted} />
            </View>
            <TextInput
              style={styles.input}
              value={location}
              onChangeText={setLocation}
              placeholder="Location"
              placeholderTextColor={colors.muted}
              accessibilityLabel="Location"
            />
          </View>

          <View style={[styles.row, { borderBottomWidth: attendees.length || suggestions.length ? 0 : 1 }]}>
            <View style={styles.rowIcon}>
              <IconUsers size={20} color={colors.muted} />
            </View>
            <TextInput
              style={styles.input}
              value={personQuery}
              onChangeText={setPersonQuery}
              onSubmitEditing={() => addAttendee(personQuery)}
              placeholder="Invite people"
              placeholderTextColor={colors.muted}
              autoCapitalize="none"
              keyboardType="email-address"
              accessibilityLabel="Invite people"
            />
          </View>
          {suggestions.map((s) => (
            <TouchableOpacity
              key={s.email}
              style={styles.suggestion}
              onPress={() => addAttendee(s.email, s.name)}
              accessibilityLabel={`Invite ${s.name || s.email}`}
            >
              <Avatar name={s.name || s.email} seed={s.email} size={28} />
              <View style={{ marginLeft: 10, flex: 1 }}>
                <Text style={styles.suggestionName} numberOfLines={1}>
                  {s.name || s.email}
                </Text>
                {s.name ? (
                  <Text style={styles.suggestionEmail} numberOfLines={1}>
                    {s.email}
                  </Text>
                ) : null}
              </View>
            </TouchableOpacity>
          ))}
          {attendees.length > 0 ? (
            <View style={[styles.chips, { paddingLeft: 48, borderBottomWidth: 1, borderBottomColor: colors.borderSubtle }]}>
              {attendees.map((a) => (
                <View key={a.email} style={styles.chip}>
                  <Avatar name={a.name || a.email} seed={a.email} size={22} />
                  <Text style={styles.chipText} numberOfLines={1}>
                    {a.name || a.email}
                  </Text>
                  <TouchableOpacity
                    onPress={() => setAttendees(attendees.filter((x) => x.email !== a.email))}
                    accessibilityLabel={`Remove ${a.name || a.email}`}
                  >
                    <IconX size={14} color={colors.textSecondary} />
                  </TouchableOpacity>
                </View>
              ))}
            </View>
          ) : null}

          {!allDay ? (
            <>
              <TouchableOpacity style={styles.row} onPress={() => void findTimes()} accessibilityLabel="Find a time">
                <View style={styles.rowIcon}>
                  <IconCalendar size={20} color={colors.muted} />
                </View>
                <Text style={styles.rowLabel}>Find a time</Text>
                {slotsLoading ? <ActivityIndicator color={colors.accent} /> : null}
              </TouchableOpacity>
              {slots ? (
                slots.length === 0 ? (
                  <Text style={[styles.slotHint, { paddingTop: 8 }]}>No free slots during work hours on this day.</Text>
                ) : (
                  <View style={[styles.slots, { paddingTop: 8 }]}>
                    {slots.map((slot) => (
                      <TouchableOpacity
                        key={slot.start}
                        style={styles.slot}
                        onPress={() => {
                          setStart(new Date(slot.start));
                          setEnd(new Date(slot.end));
                          setSlots(null);
                        }}
                        accessibilityLabel={`Use ${formatTime(new Date(slot.start))}`}
                      >
                        <Text style={styles.slotText}>{formatTime(new Date(slot.start))}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                )
              ) : null}
            </>
          ) : null}

          <View style={[styles.row, { borderBottomWidth: meetingUrl ? 0 : 1 }]}>
            <View style={styles.rowIcon}>
              <IconVideo size={20} color={colors.muted} />
            </View>
            <Text style={styles.rowLabel}>QuantMail Meet</Text>
            <Switch
              value={!!meetingUrl}
              onValueChange={(v: boolean) => setMeetingUrl(v ? meetingUrl ?? randomMeetingUrl() : null)}
              trackColor={{ true: colors.accent, false: colors.border }}
              accessibilityLabel="QuantMail Meet"
            />
          </View>
          {meetingUrl ? (
            <Text style={[styles.meetUrl, { borderBottomWidth: 1, borderBottomColor: colors.borderSubtle }]} numberOfLines={1}>
              {meetingUrl}
            </Text>
          ) : null}

          <TouchableOpacity style={styles.row} onPress={() => setSheet('reminder')} accessibilityLabel="Reminder">
            <View style={styles.rowIcon}>
              <IconBell size={20} color={colors.muted} />
            </View>
            <Text style={styles.rowLabel}>Reminder</Text>
            <Text style={styles.rowValue}>{reminderLabel(reminder)}</Text>
          </TouchableOpacity>

          <TouchableOpacity style={styles.row} onPress={() => setSheet('showAs')} accessibilityLabel="Show as">
            <View style={styles.rowIcon}>
              <IconLayers size={20} color={colors.muted} />
            </View>
            <Text style={styles.rowLabel}>Show as</Text>
            <Text style={styles.rowValue}>{showAsLabel(showAs)}</Text>
          </TouchableOpacity>

          {calendars.length > 0 ? (
            <TouchableOpacity style={styles.row} onPress={() => setSheet('calendar')} accessibilityLabel="Calendar">
              <View style={styles.rowIcon}>
                <IconCalendar size={20} color={colors.muted} />
              </View>
              <Text style={styles.rowLabel}>Calendar</Text>
              <Text style={styles.rowValue}>{calendar?.name ?? 'Calendar'}</Text>
              <View style={[styles.swatch, { backgroundColor: calendarColorHex(calendar?.color) }]} />
            </TouchableOpacity>
          ) : null}

          <View style={[styles.row, { alignItems: 'flex-start' }]}>
            <View style={[styles.rowIcon, { paddingTop: 16 }]}>
              <IconText size={20} color={colors.muted} />
            </View>
            <TextInput
              style={styles.multiline}
              value={description}
              onChangeText={setDescription}
              placeholder="Description"
              placeholderTextColor={colors.muted}
              multiline
              accessibilityLabel="Description"
            />
          </View>

        </ScrollView>
      </KeyboardAvoidingView>

      <PickerSheet
        visible={!!picker}
        weekStart={weekStart}
        mode={picker?.mode ?? 'date'}
        title={picker ? `${picker.field === 'start' ? 'Start' : 'End'} ${picker.mode}` : undefined}
        value={picker?.field === 'end' ? end : start}
        onChange={(next) => (picker?.field === 'end' ? setEndChecked(next) : setStartKeepingDuration(next))}
        onClose={() => setPicker(null)}
      />
      <OptionSheet<RepeatKey>
        visible={sheet === 'repeat'}
        title="Repeat"
        selected={repeatKey}
        options={repeatOptions}
        onSelect={(key) => {
          if (key !== 'custom') setRecurrence(recurrenceFor(key, start));
        }}
        onClose={() => setSheet(null)}
      />
      <OptionSheet<number | null>
        visible={sheet === 'reminder'}
        title="Reminder"
        selected={reminder}
        options={REMINDER_OPTIONS}
        onSelect={setReminder}
        onClose={() => setSheet(null)}
      />
      <OptionSheet<string>
        visible={sheet === 'showAs'}
        title="Show as"
        selected={showAs}
        options={SHOW_AS_OPTIONS}
        onSelect={(v) => setShowAs(v as ShowAs)}
        onClose={() => setSheet(null)}
      />
      <OptionSheet<string>
        visible={sheet === 'calendar'}
        title="Calendar"
        selected={calendarId}
        options={calendars.map((c) => ({
          value: c.id,
          label: c.name,
          icon: <View style={[styles.swatch, { marginLeft: 0, backgroundColor: calendarColorHex(c.color) }]} />,
        }))}
        onSelect={setCalendarId}
        onClose={() => setSheet(null)}
      />
    </View>
  );
}

export default EventEditorScreen;
