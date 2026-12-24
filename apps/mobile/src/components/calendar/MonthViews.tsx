/**
 * Month grid, week strip and the in-app date/time picker sheet.
 */

import React, { useEffect, useState } from 'react';
import { ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { makeStyles, useTheme } from '../../theme/ThemeProvider';
import { BottomSheet } from './common';
import { IconBack, IconNext } from './icons';
import {
  MONTHS,
  addDays,
  addMonths,
  dateKey,
  formatPickerHourLabel,
  formatPickerMinuteLabel,
  isSameDay,
  monthGridDays,
  startOfDay,
  startOfWeek,
  weekdayLetters,
} from './dates';

const useStyles = makeStyles((c) => ({
  weekRow: { flexDirection: 'row', paddingHorizontal: 4 },
  letters: { flexDirection: 'row', paddingHorizontal: 4, paddingTop: 6 },
  letter: { flex: 1, textAlign: 'center', color: c.muted, fontSize: 12, fontWeight: '500' },
  cell: { flex: 1, alignItems: 'center', paddingVertical: 4 },
  cellInner: { minWidth: 36, minHeight: 36, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
  cellSelected: { backgroundColor: c.brand },
  cellToday: { borderWidth: 1, borderColor: c.accent },
  cellText: { color: c.text, fontSize: 16 },
  cellTextSelected: { color: c.onBrand, fontWeight: '600' },
  cellTextOther: { color: c.muted },
  dots: { flexDirection: 'row', height: 6, marginTop: 1 },
  dot: { width: 5, height: 5, borderRadius: 3, marginHorizontal: 1 },
  pickerNav: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 8 },
  pickerTitle: { flex: 1, textAlign: 'center', color: c.text, fontSize: 16, fontWeight: '600' },
  navBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  timeRow: { flexDirection: 'row', justifyContent: 'center', paddingHorizontal: 20, height: 220 },
  timeCol: { flex: 1 },
  timeItem: { minHeight: 44, paddingVertical: 4, alignItems: 'center', justifyContent: 'center', borderRadius: 8, marginHorizontal: 6 },
  timeItemSelected: { backgroundColor: c.accentSubtle },
  timeText: { color: c.text, fontSize: 18 },
  timeTextSelected: { color: c.accent, fontWeight: '700' },
  actions: { flexDirection: 'row', paddingHorizontal: 16, paddingTop: 8 },
  cancel: {
    flex: 1,
    marginRight: 8,
    paddingVertical: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: c.border,
    alignItems: 'center',
  },
  cancelText: { color: c.text, fontSize: 16, fontWeight: '600' },
  done: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 8,
    backgroundColor: c.brand,
    alignItems: 'center',
  },
  doneText: { color: c.onBrand, fontSize: 16, fontWeight: '600' },
}));

export type DotsByDay = Record<string, string[]>;

function DayCell(props: {
  day: Date;
  selected: Date;
  dimmed?: boolean;
  dots?: string[];
  onSelect: (day: Date) => void;
}): React.ReactElement {
  const styles = useStyles();
  const isSelected = isSameDay(props.day, props.selected);
  const isToday = isSameDay(props.day, new Date());
  return (
    <TouchableOpacity
      style={styles.cell}
      onPress={() => props.onSelect(props.day)}
      accessibilityRole="button"
      accessibilityLabel={`${MONTHS[props.day.getMonth()]} ${props.day.getDate()}, ${props.day.getFullYear()}${isToday ? ', today' : ''}`}
      accessibilityState={{ selected: isSelected }}
    >
      <View style={[styles.cellInner, isSelected ? styles.cellSelected : isToday ? styles.cellToday : null]}>
        <Text
          numberOfLines={1}
          adjustsFontSizeToFit
          style={[
            styles.cellText,
            props.dimmed && !isSelected ? styles.cellTextOther : null,
            isSelected ? styles.cellTextSelected : null,
          ]}
        >
          {props.day.getDate()}
        </Text>
      </View>
      <View style={styles.dots}>
        {(props.dots ?? []).slice(0, 3).map((color, i) => (
          <View key={i} style={[styles.dot, { backgroundColor: color }]} />
        ))}
      </View>
    </TouchableOpacity>
  );
}

export function WeekStrip(props: {
  selected: Date;
  dots?: DotsByDay;
  weekStart?: number;
  onSelect: (day: Date) => void;
}): React.ReactElement {
  const styles = useStyles();
  const start = startOfWeek(props.selected, props.weekStart);
  const days = [0, 1, 2, 3, 4, 5, 6].map((i) => addDays(start, i));
  const letters = weekdayLetters(props.weekStart);
  return (
    <View>
      <View style={styles.letters}>
        {letters.map((l, i) => (
          <Text key={i} style={styles.letter}>
            {l}
          </Text>
        ))}
      </View>
      <View style={styles.weekRow}>
        {days.map((day) => (
          <DayCell key={dateKey(day)} day={day} selected={props.selected} dots={props.dots?.[dateKey(day)]} onSelect={props.onSelect} />
        ))}
      </View>
    </View>
  );
}

export function MonthGrid(props: {
  month: Date;
  selected: Date;
  dots?: DotsByDay;
  weekStart?: number;
  onSelect: (day: Date) => void;
}): React.ReactElement {
  const styles = useStyles();
  const days = monthGridDays(props.month, props.weekStart);
  const rows: Date[][] = [];
  for (let i = 0; i < 42; i += 7) rows.push(days.slice(i, i + 7));
  const visibleRows = rows.filter((row, index) => index < 5 || row.some((d) => d.getMonth() === props.month.getMonth()));
  const letters = weekdayLetters(props.weekStart);
  return (
    <View>
      <View style={styles.letters}>
        {letters.map((l, i) => (
          <Text key={i} style={styles.letter}>
            {l}
          </Text>
        ))}
      </View>
      {visibleRows.map((row) => (
        <View key={dateKey(row[0]!)} style={styles.weekRow}>
          {row.map((day) => (
            <DayCell
              key={dateKey(day)}
              day={day}
              selected={props.selected}
              dimmed={day.getMonth() !== props.month.getMonth()}
              dots={props.dots?.[dateKey(day)]}
              onSelect={props.onSelect}
            />
          ))}
        </View>
      ))}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Picker sheet
// ---------------------------------------------------------------------------

const HOURS = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const MINUTES = Array.from({ length: 12 }, (_, i) => i * 5);

interface TimeDraft {
  hour12: number;
  minute: number;
  isPm: boolean;
}

function draftFromDate(value: Date): TimeDraft {
  const hour24 = value.getHours();
  const rounded = Math.round(value.getMinutes() / 5) * 5;
  return {
    hour12: hour24 % 12 === 0 ? 12 : hour24 % 12,
    minute: rounded === 60 ? 55 : rounded,
    isPm: hour24 >= 12,
  };
}

function sameDraft(a: TimeDraft, b: TimeDraft): boolean {
  return a.hour12 === b.hour12 && a.minute === b.minute && a.isPm === b.isPm;
}

export function PickerSheet(props: {
  visible: boolean;
  mode: 'date' | 'time';
  value: Date;
  title?: string;
  weekStart?: number;
  onChange: (next: Date) => void;
  onClose: () => void;
}): React.ReactElement {
  const styles = useStyles();
  const { colors } = useTheme();
  const [month, setMonth] = useState<Date>(startOfDay(props.value));
  const [draft, setDraft] = useState<TimeDraft>(() => draftFromDate(props.value));
  const [initialDraft, setInitialDraft] = useState<TimeDraft>(() => draftFromDate(props.value));

  useEffect(() => {
    if (!props.visible) return;
    setMonth(startOfDay(props.value));
    const next = draftFromDate(props.value);
    setDraft(next);
    setInitialDraft(next);
    // Reset only when the sheet opens or the committed value changes, not on parent re-renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.visible, props.value.getTime()]);

  const value = props.value;
  const { hour12, minute, isPm } = draft;

  const commitTime = () => {
    if (!sameDraft(draft, initialDraft)) {
      const next = new Date(value);
      next.setHours((draft.hour12 % 12) + (draft.isPm ? 12 : 0), draft.minute, 0, 0);
      props.onChange(next);
    }
    props.onClose();
  };

  const cancel = () => {
    setDraft(initialDraft);
    props.onClose();
  };

  return (
    <BottomSheet visible={props.visible} onClose={props.onClose} title={props.title}>
      {props.mode === 'date' ? (
        <View>
          <View style={styles.pickerNav}>
            <TouchableOpacity style={styles.navBtn} onPress={() => setMonth(addMonths(month, -1))} accessibilityLabel="Previous month">
              <IconBack size={22} color={colors.text} />
            </TouchableOpacity>
            <Text style={styles.pickerTitle}>
              {MONTHS[month.getMonth()]} {month.getFullYear()}
            </Text>
            <TouchableOpacity style={styles.navBtn} onPress={() => setMonth(addMonths(month, 1))} accessibilityLabel="Next month">
              <IconNext size={22} color={colors.text} />
            </TouchableOpacity>
          </View>
          <MonthGrid
            month={month}
            selected={value}
            weekStart={props.weekStart}
            onSelect={(day) => {
              const next = new Date(value);
              next.setFullYear(day.getFullYear(), day.getMonth(), day.getDate());
              props.onChange(next);
              props.onClose();
            }}
          />
        </View>
      ) : (
        <View>
          <View style={styles.timeRow}>
            <ScrollView style={styles.timeCol} showsVerticalScrollIndicator={false}>
              {HOURS.map((h) => (
                <TouchableOpacity
                  key={h}
                  style={[styles.timeItem, h === hour12 ? styles.timeItemSelected : null]}
                  onPress={() => setDraft((d) => ({ ...d, hour12: h }))}
                  accessibilityRole="button"
                  accessibilityLabel={formatPickerHourLabel(h)}
                  accessibilityState={{ selected: h === hour12 }}
                >
                  <Text style={[styles.timeText, h === hour12 ? styles.timeTextSelected : null]}>{h}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
            <ScrollView style={styles.timeCol} showsVerticalScrollIndicator={false}>
              {MINUTES.map((m) => (
                <TouchableOpacity
                  key={m}
                  style={[styles.timeItem, m === minute ? styles.timeItemSelected : null]}
                  onPress={() => setDraft((d) => ({ ...d, minute: m }))}
                  accessibilityRole="button"
                  accessibilityLabel={formatPickerMinuteLabel(m)}
                  accessibilityState={{ selected: m === minute }}
                >
                  <Text style={[styles.timeText, m === minute ? styles.timeTextSelected : null]}>
                    {String(m).padStart(2, '0')}
                  </Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
            <View style={styles.timeCol}>
              {['AM', 'PM'].map((label) => {
                const selected = (label === 'PM') === isPm;
                return (
                  <TouchableOpacity
                    key={label}
                    style={[styles.timeItem, selected ? styles.timeItemSelected : null]}
                    onPress={() => setDraft((d) => ({ ...d, isPm: label === 'PM' }))}
                    accessibilityRole="button"
                    accessibilityLabel={label}
                    accessibilityState={{ selected }}
                  >
                    <Text style={[styles.timeText, selected ? styles.timeTextSelected : null]}>{label}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
          <View style={styles.actions}>
            <TouchableOpacity style={styles.cancel} onPress={cancel} accessibilityRole="button" accessibilityLabel="Cancel">
              <Text style={styles.cancelText}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.done} onPress={commitTime} accessibilityRole="button" accessibilityLabel="Done">
              <Text style={styles.doneText}>Done</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}
    </BottomSheet>
  );
}
