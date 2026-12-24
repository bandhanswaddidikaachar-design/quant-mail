/**
 * QuantMail Mobile - Event detail: time, location, join link, attendees, RSVP, edit and delete.
 * Contract: $TEMP/kilo/qm-engines-contract.md.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Alert, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { openExternalUrl } from '../lib/mail-utils';
import {
  Attendee,
  Calendar,
  CalendarEvent,
  EventOccurrence,
  EventScope,
  deleteEvent,
  getEvent,
  listCalendars,
  onCalendarChanged,
  respondToEvent,
} from '../lib/api-calendar';
import { Avatar } from '../components/people/Avatar';
import { HeaderBar, HeaderIconButton, StateView, errorText } from '../components/calendar/common';
import {
  IconAlert,
  IconBell,
  IconCalendar,
  IconCircleCheck,
  IconCircleX,
  IconClock,
  IconEdit,
  IconHelp,
  IconPin,
  IconRepeat,
  IconText,
  IconTrash,
  IconUsers,
  IconVideo,
} from '../components/calendar/icons';
import {
  calendarColorHex,
  eventRange,
  formatDayFull,
  formatTime,
  isSameDay,
  recurrenceSummary,
  reminderLabel,
  showAsLabel,
} from '../components/calendar/dates';

type Loaded = CalendarEvent & Partial<EventOccurrence>;

const RESPONSE_LABEL: Record<string, string> = {
  accepted: 'Accepted',
  tentative: 'Tentative',
  declined: 'Declined',
  none: 'No response',
};

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.background },
  scroll: { paddingBottom: 40 },
  titleRow: { flexDirection: 'row', paddingHorizontal: 16, paddingTop: 16, paddingBottom: 8 },
  swatch: { width: 6, borderRadius: 3, marginRight: 12 },
  title: { flex: 1, color: c.text, fontSize: 22, fontWeight: '700' },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  rowIcon: { width: 32, paddingTop: 2 },
  rowBody: { flex: 1 },
  primary: { color: c.text, fontSize: 16 },
  secondary: { color: c.textSecondary, fontSize: 14, marginTop: 2 },
  join: {
    marginTop: 8,
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: c.accent,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 8,
  },
  joinText: { color: '#FFFFFF', fontSize: 15, fontWeight: '600', marginLeft: 6 },
  divider: { height: 1, backgroundColor: c.borderSubtle, marginLeft: 48 },
  attendee: { flexDirection: 'row', alignItems: 'center', paddingVertical: 6 },
  attendeeBody: { flex: 1, marginLeft: 12 },
  attendeeName: { color: c.text, fontSize: 15 },
  attendeeMeta: { color: c.textSecondary, fontSize: 12, marginTop: 1 },
  rsvpRow: { flexDirection: 'row', paddingHorizontal: 16, paddingVertical: 8 },
  rsvpBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    marginHorizontal: 4,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surface,
  },
  rsvpBtnActive: { borderColor: c.accent, backgroundColor: c.accentSubtle },
  rsvpText: { color: c.text, fontSize: 14, fontWeight: '600', marginLeft: 6 },
  rsvpLabel: { color: c.muted, fontSize: 12, paddingHorizontal: 20, paddingTop: 8 },
  description: { color: c.text, fontSize: 15, lineHeight: 22 },
  actionError: { color: c.danger, fontSize: 13, paddingHorizontal: 16, paddingTop: 8 },
  titleCancelled: { textDecorationLine: 'line-through', color: c.textSecondary },
  cancelledBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 16,
    marginBottom: 4,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: c.danger,
  },
  cancelledText: { flex: 1, color: c.danger, fontSize: 14, fontWeight: '600', marginLeft: 8 },
}));

export function EventDetailScreen(props: { navigation?: any; route?: any }): React.ReactElement {
  const styles = useStyles();
  const { colors } = useTheme();
  const navigation = props.navigation;
  const eventId: string | undefined = props.route?.params?.eventId;

  const [event, setEvent] = useState<Loaded | null>(null);
  const [calendar, setCalendar] = useState<Calendar | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (initial: boolean) => {
      if (!eventId) {
        setError('This event could not be found.');
        setLoading(false);
        return;
      }
      if (initial) setLoading(true);
      try {
        const [loaded, calendars] = await Promise.all([getEvent(eventId), listCalendars().catch(() => [] as Calendar[])]);
        setEvent(loaded);
        setCalendar(calendars.find((cal) => cal.id === loaded.calendarId) ?? null);
        setError(null);
      } catch (e) {
        setError(errorText(e));
      } finally {
        setLoading(false);
      }
    },
    [eventId]
  );

  useEffect(() => {
    void load(true);
  }, [load]);

  useEffect(() => onCalendarChanged(() => void load(false)), [load]);

  const goBack = () => navigation?.goBack?.();
  // getEvent returns cancelled events unfiltered (only listEvents drops them), so an event opened by
  // id (search, thread link) can be cancelled. It stays viewable and deletable but not editable or answerable.
  const isCancelled = event?.status === 'cancelled';
  const isSeries = !!event && (!!event.recurrence || (eventId ?? '').includes(':'));

  const edit = (scope: EventScope) => {
    navigation?.navigate('EventEditor', {
      eventId,
      scope,
      occurrenceStart: props.route?.params?.occurrenceStart ?? event?.occurrenceStart,
    });
  };

  const onEdit = () => {
    if (!isSeries) {
      edit('all');
      return;
    }
    Alert.alert('Edit recurring event', 'Which events do you want to edit?', [
      { text: 'This event', onPress: () => edit('this') },
      { text: 'All events', onPress: () => edit('all') },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  const runDelete = async (scope: EventScope) => {
    if (!eventId) return;
    setBusy(true);
    setActionError(null);
    try {
      // "All events" must address the series, not a single occurrence id.
      const target = scope === 'all' ? eventId.split(':')[0]! : eventId;
      await deleteEvent(target, scope);
      goBack();
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const onDelete = () => {
    if (isSeries) {
      Alert.alert('Delete recurring event', 'Which events do you want to delete?', [
        { text: 'This event', style: 'destructive', onPress: () => void runDelete('this') },
        { text: 'All events', style: 'destructive', onPress: () => void runDelete('all') },
        { text: 'Cancel', style: 'cancel' },
      ]);
      return;
    }
    Alert.alert('Delete event', 'This event will be removed from your calendar.', [
      { text: 'Delete', style: 'destructive', onPress: () => void runDelete('all') },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  const onRespond = async (response: 'accepted' | 'tentative' | 'declined') => {
    if (!eventId || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await respondToEvent(eventId, response);
      await load(false);
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const onJoin = async () => {
    if (!event?.onlineMeetingUrl) return;
    const ok = await openExternalUrl(event.onlineMeetingUrl);
    if (!ok) setActionError('Could not open the meeting link.');
  };

  const header = (
    <HeaderBar
      onBack={goBack}
      right={
        event ? (
          <>
            {isCancelled ? null : (
              <HeaderIconButton label="Edit event" onPress={onEdit}>
                <IconEdit size={20} color={colors.text} />
              </HeaderIconButton>
            )}
            <HeaderIconButton label="Delete event" onPress={onDelete}>
              <IconTrash size={20} color={colors.danger} />
            </HeaderIconButton>
          </>
        ) : undefined
      }
    >
      <View style={{ flex: 1 }} />
    </HeaderBar>
  );

  if (loading || error || !event) {
    return (
      <View style={styles.root}>
        {header}
        <StateView loading={loading} error={error} onRetry={() => void load(true)} />
      </View>
    );
  }

  const range = eventRange(event);
  const lastDay = range.allDay ? new Date(range.end.getTime() - 24 * 60 * 60 * 1000) : range.end;
  const sameDay = isSameDay(range.start, lastDay);
  const when = range.allDay
    ? sameDay
      ? `${formatDayFull(range.start)}`
      : `${formatDayFull(range.start)} - ${formatDayFull(lastDay)}`
    : sameDay
      ? formatDayFull(range.start)
      : `${formatDayFull(range.start)}, ${formatTime(range.start)}`;
  const whenSub = range.allDay
    ? 'All day'
    : sameDay
      ? `${formatTime(range.start)} - ${formatTime(range.end)}`
      : `to ${formatDayFull(range.end)}, ${formatTime(range.end)}`;

  const attendees: Attendee[] = event.attendees ?? [];
  const hex = calendarColorHex(calendar?.color ?? event.color);
  const my = event.myResponse ?? 'none';
  const rsvpOptions: { key: 'accepted' | 'tentative' | 'declined'; label: string; icon: React.ReactNode }[] = [
    { key: 'accepted', label: 'Accept', icon: <IconCircleCheck size={18} color={colors.success} /> },
    { key: 'tentative', label: 'Maybe', icon: <IconHelp size={18} color={colors.warning} /> },
    { key: 'declined', label: 'Decline', icon: <IconCircleX size={18} color={colors.danger} /> },
  ];

  return (
    <View style={styles.root}>
      {header}
      <ScrollView contentContainerStyle={styles.scroll}>
        <View style={styles.titleRow}>
          <View style={[styles.swatch, { backgroundColor: hex }]} />
          <Text style={[styles.title, isCancelled ? styles.titleCancelled : null]}>{event.title || '(No title)'}</Text>
        </View>

        {isCancelled ? (
          <View style={styles.cancelledBanner} accessible accessibilityRole="alert" accessibilityLabel="This event was cancelled.">
            <IconAlert size={18} color={colors.danger} />
            <Text style={styles.cancelledText}>This event was cancelled.</Text>
          </View>
        ) : null}

        <View style={styles.row}>
          <View style={styles.rowIcon}>
            <IconClock size={20} color={colors.muted} />
          </View>
          <View style={styles.rowBody}>
            <Text style={styles.primary}>{when}</Text>
            <Text style={styles.secondary}>{whenSub}</Text>
            {event.recurrence ? (
              <Text style={styles.secondary}>{recurrenceSummary(event.recurrence)}</Text>
            ) : null}
          </View>
        </View>

        {event.recurrence ? (
          <View style={styles.row}>
            <View style={styles.rowIcon}>
              <IconRepeat size={20} color={colors.muted} />
            </View>
            <View style={styles.rowBody}>
              <Text style={styles.primary}>{recurrenceSummary(event.recurrence)}</Text>
            </View>
          </View>
        ) : null}

        {event.onlineMeetingUrl && !isCancelled ? (
          <View style={styles.row}>
            <View style={styles.rowIcon}>
              <IconVideo size={20} color={colors.muted} />
            </View>
            <View style={styles.rowBody}>
              <Text style={styles.primary}>QuantMail Meet</Text>
              <TouchableOpacity style={styles.join} onPress={() => void onJoin()} accessibilityLabel="Join meeting">
                <IconVideo size={16} color="#FFFFFF" />
                <Text style={styles.joinText}>Join</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : null}

        {event.location ? (
          <View style={styles.row}>
            <View style={styles.rowIcon}>
              <IconPin size={20} color={colors.muted} />
            </View>
            <View style={styles.rowBody}>
              <Text style={styles.primary}>{event.location}</Text>
            </View>
          </View>
        ) : null}

        {attendees.length > 0 ? (
          <>
            <View style={styles.divider} />
            <View style={styles.row}>
              <View style={styles.rowIcon}>
                <IconUsers size={20} color={colors.muted} />
              </View>
              <View style={styles.rowBody}>
                <Text style={styles.primary}>
                  {attendees.length} {attendees.length === 1 ? 'attendee' : 'attendees'}
                </Text>
                {attendees.map((a) => (
                  <View key={a.email} style={styles.attendee}>
                    <Avatar name={a.name || a.email} seed={a.email} size={32} />
                    <View style={styles.attendeeBody}>
                      <Text style={styles.attendeeName} numberOfLines={1}>
                        {a.name || a.email}
                      </Text>
                      <Text style={styles.attendeeMeta} numberOfLines={1}>
                        {RESPONSE_LABEL[a.response] ?? 'No response'}
                        {a.type === 'optional' ? ' - Optional' : ''}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>
            </View>
            <Text style={styles.rsvpLabel}>Your response: {RESPONSE_LABEL[my] ?? 'No response'}</Text>
            {isCancelled ? null : (
              <View style={styles.rsvpRow}>
                {rsvpOptions.map((option) => (
                  <TouchableOpacity
                    key={option.key}
                    style={[styles.rsvpBtn, my === option.key ? styles.rsvpBtnActive : null]}
                    onPress={() => void onRespond(option.key)}
                    disabled={busy}
                    accessibilityLabel={option.label}
                  >
                    {option.icon}
                    <Text style={styles.rsvpText}>{option.label}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            )}
          </>
        ) : null}

        <View style={styles.divider} />

        {event.reminderMinutes !== null && event.reminderMinutes !== undefined ? (
          <View style={styles.row}>
            <View style={styles.rowIcon}>
              <IconBell size={20} color={colors.muted} />
            </View>
            <View style={styles.rowBody}>
              <Text style={styles.primary}>{reminderLabel(event.reminderMinutes)}</Text>
            </View>
          </View>
        ) : null}

        <View style={styles.row}>
          <View style={styles.rowIcon}>
            <IconCalendar size={20} color={colors.muted} />
          </View>
          <View style={styles.rowBody}>
            <Text style={styles.primary}>{calendar?.name ?? 'Calendar'}</Text>
            <Text style={styles.secondary}>Shown as {showAsLabel(event.showAs)}</Text>
            {event.organizer?.email ? (
              <Text style={styles.secondary}>Organizer: {event.organizer.name || event.organizer.email}</Text>
            ) : null}
          </View>
        </View>

        {event.description ? (
          <View style={styles.row}>
            <View style={styles.rowIcon}>
              <IconText size={20} color={colors.muted} />
            </View>
            <View style={styles.rowBody}>
              <Text style={styles.description}>{event.description}</Text>
            </View>
          </View>
        ) : null}

        {actionError ? (
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <Text style={styles.actionError}>{actionError}</Text>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

export default EventDetailScreen;
