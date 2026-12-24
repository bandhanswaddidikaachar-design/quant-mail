/**
 * Agenda list and Day / 3-Day time grid for the Calendar tab.
 */

import React, { useEffect, useRef, useState } from 'react';
import { ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { makeStyles, useTheme } from '../../theme/ThemeProvider';
import type { EventOccurrence } from '../../lib/api-calendar';
import { IconPin, IconRepeat, IconVideo } from './icons';
import {
  WEEKDAYS,
  addDays,
  calendarColorHex,
  eventRange,
  eventTimeLabel,
  formatAgendaDay,
  formatHourLabel,
  isSameDay,
  layoutDay,
  occurrencesOnDay,
  startOfDay,
  tint,
  workDayBand,
} from './dates';

export const HOUR_HEIGHT = 56;
const GUTTER = 52;

const useStyles = makeStyles((c) => ({
  dayHeader: {
    color: c.textSecondary,
    fontSize: 13,
    fontWeight: '600',
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 6,
    backgroundColor: c.surface,
  },
  dayHeaderToday: { color: c.accent },
  row: {
    flexDirection: 'row',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: c.borderSubtle,
  },
  rowTimes: { width: 76 },
  rowTime: { color: c.text, fontSize: 13, fontWeight: '500' },
  rowDuration: { color: c.muted, fontSize: 12, marginTop: 2 },
  bar: { width: 4, borderRadius: 2, marginRight: 12 },
  rowBody: { flex: 1 },
  rowTitle: { color: c.text, fontSize: 16, fontWeight: '500' },
  rowMeta: { flexDirection: 'row', alignItems: 'center', marginTop: 3 },
  rowMetaText: { color: c.textSecondary, fontSize: 13, marginLeft: 4, flexShrink: 1 },
  empty: { color: c.muted, fontSize: 14, paddingHorizontal: 16, paddingVertical: 18 },
  gridHeader: { flexDirection: 'row', paddingLeft: GUTTER, borderBottomWidth: 1, borderBottomColor: c.borderSubtle },
  gridHeadCell: { flex: 1, alignItems: 'center', paddingVertical: 6 },
  gridHeadBtn: { flex: 1, minHeight: 44, alignItems: 'center', paddingVertical: 6 },
  gridHeadDow: { color: c.muted, fontSize: 12 },
  gridHeadNum: { color: c.text, fontSize: 18, fontWeight: '600' },
  gridHeadNumToday: { color: c.accent },
  gridHeadSelected: { textDecorationLine: 'underline', color: c.accent },
  workBand: { position: 'absolute', left: 0, right: 0, backgroundColor: c.surface, opacity: 0.7 },
  allDayRow: { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: c.borderSubtle, paddingVertical: 4 },
  allDayLabel: { width: GUTTER, color: c.muted, fontSize: 11, textAlign: 'right', paddingRight: 6, paddingTop: 4 },
  allDayCell: { flex: 1, paddingHorizontal: 1 },
  allDayChip: { borderRadius: 4, paddingHorizontal: 6, paddingVertical: 3, marginBottom: 2, borderLeftWidth: 3 },
  allDayChipText: { fontSize: 12, fontWeight: '600' },
  gridBody: { flexDirection: 'row' },
  gutter: { width: GUTTER },
  hourLabel: { color: c.muted, fontSize: 11, textAlign: 'right', paddingRight: 6, position: 'absolute', left: 0, width: GUTTER },
  dayCol: { flex: 1, borderLeftWidth: 1, borderLeftColor: c.borderSubtle },
  hourCell: { borderTopWidth: 1, borderTopColor: c.borderSubtle },
  block: { position: 'absolute', borderRadius: 4, borderLeftWidth: 3, paddingHorizontal: 4, paddingVertical: 2, overflow: 'hidden' },
  blockTitle: { fontSize: 12, fontWeight: '600' },
  blockTime: { fontSize: 11, marginTop: 1 },
  nowLine: { position: 'absolute', left: 0, right: 0, height: 2, backgroundColor: c.danger },
  nowDot: { position: 'absolute', left: -4, top: -3, width: 8, height: 8, borderRadius: 4, backgroundColor: c.danger },
}));

function durationMinutes(event: EventOccurrence): number {
  const range = eventRange(event);
  return Math.round((range.end.getTime() - range.start.getTime()) / 60000);
}

export function EventRow(props: { event: EventOccurrence; onPress: (event: EventOccurrence) => void }): React.ReactElement {
  const styles = useStyles();
  const { colors } = useTheme();
  const event = props.event;
  const color = calendarColorHex(event.color);
  const range = eventRange(event);
  return (
    <TouchableOpacity style={styles.row} onPress={() => props.onPress(event)} accessibilityLabel={event.title}>
      <View style={styles.rowTimes}>
        {range.allDay ? (
          <Text style={styles.rowTime}>All day</Text>
        ) : (
          <>
            <Text style={styles.rowTime}>{eventTimeLabel(event).split(' - ')[0]}</Text>
            <Text style={styles.rowDuration}>{durationText(durationMinutes(event))}</Text>
          </>
        )}
      </View>
      <View style={[styles.bar, { backgroundColor: color }]} />
      <View style={styles.rowBody}>
        <Text style={styles.rowTitle} numberOfLines={2}>
          {event.title || '(No title)'}
        </Text>
        {event.location ? (
          <View style={styles.rowMeta}>
            <IconPin size={13} color={colors.muted} />
            <Text style={styles.rowMetaText} numberOfLines={1}>
              {event.location}
            </Text>
          </View>
        ) : null}
        {event.onlineMeetingUrl ? (
          <View style={styles.rowMeta}>
            <IconVideo size={13} color={colors.accent} />
            <Text style={[styles.rowMetaText, { color: colors.accent }]}>QuantMail Meet</Text>
          </View>
        ) : null}
        {event.recurrence ? (
          <View style={styles.rowMeta}>
            <IconRepeat size={13} color={colors.muted} />
            <Text style={styles.rowMetaText}>Repeats</Text>
          </View>
        ) : null}
      </View>
    </TouchableOpacity>
  );
}

function durationText(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function AgendaView(props: {
  events: EventOccurrence[];
  from: Date;
  days: number;
  onPress: (event: EventOccurrence) => void;
  /** Fires with the first visible day so the header can follow the scroll. */
  emptyDayHint?: boolean;
}): React.ReactElement {
  const styles = useStyles();
  const today = new Date();
  const sections: { day: Date; items: EventOccurrence[] }[] = [];
  for (let i = 0; i < props.days; i += 1) {
    const day = addDays(startOfDay(props.from), i);
    const items = occurrencesOnDay(props.events, day);
    if (items.length > 0 || (i === 0 && props.emptyDayHint !== false)) sections.push({ day, items });
  }
  return (
    <View>
      {sections.map(({ day, items }) => (
        <View key={day.toISOString()}>
          <Text style={[styles.dayHeader, isSameDay(day, today) ? styles.dayHeaderToday : null]}>
            {formatAgendaDay(day, today)}
          </Text>
          {items.length === 0 ? (
            <Text style={styles.empty}>No events</Text>
          ) : (
            items.map((event) => <EventRow key={event.occurrenceId + event.occurrenceStart} event={event} onPress={props.onPress} />)
          )}
        </View>
      ))}
    </View>
  );
}

export function DayList(props: { events: EventOccurrence[]; day: Date; onPress: (event: EventOccurrence) => void }): React.ReactElement {
  const styles = useStyles();
  const items = occurrencesOnDay(props.events, props.day);
  return (
    <View>
      <Text style={[styles.dayHeader, isSameDay(props.day, new Date()) ? styles.dayHeaderToday : null]}>
        {formatAgendaDay(props.day)}
      </Text>
      {items.length === 0 ? (
        <Text style={styles.empty}>No events</Text>
      ) : (
        items.map((event) => <EventRow key={event.occurrenceId + event.occurrenceStart} event={event} onPress={props.onPress} />)
      )}
    </View>
  );
}

export function TimeGrid(props: {
  events: EventOccurrence[];
  start: Date;
  days: number;
  /** Explicit columns (used for Week / Work week with non-contiguous prefs.workDays). Overrides start/days. */
  dayDates?: Date[];
  /** Work days (0..6) and working-hour band (minutes since midnight) for shading work columns. */
  workDays?: readonly number[];
  workHours?: { startMin: number; endMin: number } | null;
  /** Optional day selection from a column header (e.g. switching the Day anchor). */
  onSelectDay?: (day: Date) => void;
  selectedDay?: Date;
  onPressEvent: (event: EventOccurrence) => void;
  onPressSlot: (start: Date) => void;
  refreshControl: React.ReactElement;
  scrollHandlers: import('../../lib/scroll-chrome').ChromeScrollHandlers;
}): React.ReactElement {
  const styles = useStyles();
  const { colors } = useTheme();
  const scrollRef = useRef<any>(null);
  const [now, setNow] = useState(new Date());

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const t = setTimeout(() => scrollRef.current?.scrollTo?.({ y: HOUR_HEIGHT * 7, animated: false }), 50);
    return () => clearTimeout(t);
  }, []);

  const days = props.dayDates && props.dayDates.length > 0
    ? props.dayDates.map((d) => startOfDay(d))
    : Array.from({ length: Math.max(1, props.days) }, (_, i) => addDays(startOfDay(props.start), i));
  const hasAllDay = days.some((day) => occurrencesOnDay(props.events, day).some((e) => eventRange(e).allDay));
  const showWorkDay = props.workHours != null || props.workDays != null;

  return (
    <View style={{ flex: 1 }}>
      <View style={styles.gridHeader}>
        {days.map((day) => {
          const today = isSameDay(day, now);
          const selected = props.selectedDay ? isSameDay(day, props.selectedDay) : false;
          const contents = (
            <>
              <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.gridHeadDow, today && styles.gridHeadNumToday]}>
                {WEEKDAYS[day.getDay()]!.slice(0, days.length > 5 ? 1 : 3)}
              </Text>
              <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.gridHeadNum, today && styles.gridHeadNumToday, selected && styles.gridHeadSelected]}>
                {day.getDate()}
              </Text>
            </>
          );
          if (!props.onSelectDay) {
            return (
              <View key={day.toISOString()} style={styles.gridHeadCell}>
                {contents}
              </View>
            );
          }
          return (
            <TouchableOpacity
              key={day.toISOString()}
              style={styles.gridHeadBtn}
              onPress={() => props.onSelectDay?.(day)}
              accessibilityRole="button"
              accessibilityLabel={`Select ${WEEKDAYS[day.getDay()]} ${day.getDate()}`}
              accessibilityState={{ selected }}
            >
              {contents}
            </TouchableOpacity>
          );
        })}
      </View>
      {hasAllDay ? (
        <View style={styles.allDayRow}>
          <Text style={styles.allDayLabel}>All day</Text>
          {days.map((day) => (
            <View key={day.toISOString()} style={styles.allDayCell}>
              {occurrencesOnDay(props.events, day)
                .filter((e) => eventRange(e).allDay)
                .map((e) => {
                  const hex = calendarColorHex(e.color);
                  return (
                    <TouchableOpacity
                      key={e.occurrenceId + e.occurrenceStart}
                      style={[styles.allDayChip, { backgroundColor: tint(hex, 0.18), borderLeftColor: hex }]}
                      onPress={() => props.onPressEvent(e)}
                      accessibilityLabel={e.title}
                    >
                      <Text style={[styles.allDayChipText, { color: colors.text }]} numberOfLines={1}>
                        {e.title || '(No title)'}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
            </View>
          ))}
        </View>
      ) : null}
      <ScrollView ref={scrollRef} style={{ flex: 1 }} refreshControl={props.refreshControl} {...props.scrollHandlers}>
        <View style={[styles.gridBody, { height: HOUR_HEIGHT * 24 }]}>
          <View style={styles.gutter}>
            {Array.from({ length: 24 }, (_, hour) => (
              <Text key={hour} style={[styles.hourLabel, { top: hour * HOUR_HEIGHT - 7 }]}>
                {hour === 0 ? '' : formatHourLabel(hour)}
              </Text>
            ))}
          </View>
          {days.map((day) => {
            const positioned = layoutDay(occurrencesOnDay(props.events, day), day);
            const isToday = isSameDay(day, now);
            const nowTop = ((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_HEIGHT;
            const band = showWorkDay ? workDayBand(day, { workDays: props.workDays }) : null;
            const bandStart = props.workHours ? props.workHours.startMin : band?.startMin ?? 0;
            const bandEnd = props.workHours ? props.workHours.endMin : band?.endMin ?? 0;
            const showBand = band != null && band.isWorkDay && bandEnd > bandStart;
            const dayLabel = `${WEEKDAYS[day.getDay()]!.slice(0, 3)} ${day.getDate()}`;
            const multiDay = days.length > 1;
            return (
              <View key={day.toISOString()} style={styles.dayCol}>
                {showBand ? (
                  <View
                    pointerEvents="none"
                    style={[
                      styles.workBand,
                      {
                        top: (bandStart / 60) * HOUR_HEIGHT,
                        height: ((bandEnd - bandStart) / 60) * HOUR_HEIGHT,
                      },
                    ]}
                  />
                ) : null}
                {Array.from({ length: 24 }, (_, hour) => (
                  <TouchableOpacity
                    key={hour}
                    activeOpacity={0.6}
                    style={[styles.hourCell, { height: HOUR_HEIGHT }]}
                    onPress={() => {
                      const slot = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, 0);
                      props.onPressSlot(slot);
                    }}
                    accessibilityLabel={multiDay ? `New event on ${dayLabel} at ${formatHourLabel(hour)}` : `New event at ${formatHourLabel(hour)}`}
                  />
                ))}
                {positioned.map((item) => {
                  const hex = calendarColorHex(item.event.color);
                  const widthPct = 100 / item.columns;
                  return (
                    <TouchableOpacity
                      key={item.event.occurrenceId + item.event.occurrenceStart}
                      onPress={() => props.onPressEvent(item.event)}
                      accessibilityLabel={multiDay ? `${item.event.title || '(No title)'}, ${dayLabel}` : item.event.title}
                      style={[
                        styles.block,
                        {
                          top: Math.min((item.startMin / 60) * HOUR_HEIGHT, 24 * HOUR_HEIGHT - 20),
                          height: Math.max(20, ((item.endMin - item.startMin) / 60) * HOUR_HEIGHT - 1),
                          left: `${item.column * widthPct}%`,
                          width: `${widthPct}%`,
                          backgroundColor: tint(hex, 0.18),
                          borderLeftColor: hex,
                        },
                      ]}
                    >
                      <Text style={[styles.blockTitle, { color: colors.text }]} numberOfLines={2}>
                        {item.event.title || '(No title)'}
                      </Text>
                      {item.endMin - item.startMin >= 45 ? (
                        <Text style={[styles.blockTime, { color: colors.textSecondary }]} numberOfLines={1}>
                          {eventTimeLabel(item.event).split(' - ')[0]}
                        </Text>
                      ) : null}
                    </TouchableOpacity>
                  );
                })}
                {isToday ? (
                  <View pointerEvents="none" style={[styles.nowLine, { top: nowTop }]}>
                    <View style={styles.nowDot} />
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      </ScrollView>
    </View>
  );
}
