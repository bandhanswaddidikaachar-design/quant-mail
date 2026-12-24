/** Calendar settings: week start, default view, work days and hours -> prefs.calendar. */

import React, { useState } from 'react';
import { Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useTheme } from '../../theme/ThemeProvider';
import { InlineState } from '../../components/settings/SettingsPrimitives';
import { CalendarPrefs, CalendarViewPref } from '../../lib/api-settings';
import { DEFAULT_CALENDAR_PREFS, normalizeCalendarPrefs, toggleWorkDay } from '../../lib/calendar-views';
import { SubScreenProps, SubScreenShell, saveErrorText, useFieldStyles } from './SubScreenShell';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const VIEWS: { key: CalendarViewPref; label: string }[] = [
  { key: 'day', label: 'Day' },
  { key: 'workweek', label: 'Work week' },
  { key: 'week', label: 'Week' },
  { key: 'month', label: 'Month' },
];
const CLOCK_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export { DEFAULT_CALENDAR_PREFS };

export function CalendarPrefsScreen({ prefs, onSave, onBack }: SubScreenProps): React.ReactNode {
  const f = useFieldStyles();
  const { colors } = useTheme();
  const initial = { ...normalizeCalendarPrefs(prefs.calendar) };
  const [weekStart, setWeekStart] = useState(initial.weekStart);
  const [view, setView] = useState<CalendarViewPref>(initial.defaultView ?? 'workweek');
  const [workDays, setWorkDays] = useState<number[]>(initial.workDays);
  const [workStart, setWorkStart] = useState(initial.workStart);
  const [workEnd, setWorkEnd] = useState(initial.workEnd);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggleDay = (d: number) => {
    const result = toggleWorkDay(workDays, d);
    if (result.error) {
      setError(result.error);
      return;
    }
    setError((prev) => (prev === 'Keep at least one work day.' ? null : prev));
    setWorkDays(result.workDays);
  };

  const save = async () => {
    setError(null);
    if (!CLOCK_RE.test(workStart) || !CLOCK_RE.test(workEnd)) {
      setError('Enter work hours as 24-hour HH:MM, for example 09:00.');
      return;
    }
    if (workEnd <= workStart) {
      setError('Work hours must end after they start.');
      return;
    }
    const next: CalendarPrefs = {
      ...(prefs.calendar && typeof prefs.calendar === 'object' ? prefs.calendar : {}),
      ...initial,
      weekStart,
      defaultView: view,
      workDays,
      workStart,
      workEnd,
    };
    setSaving(true);
    try {
      await onSave({ calendar: next });
      onBack();
    } catch (err) {
      setError(saveErrorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SubScreenShell title="Calendar" onBack={onBack} onDone={save} doneBusy={saving} doneDisabled={saving}>
      {error ? <InlineState error={error} /> : null}

      <Text style={f.label}>First day of the week</Text>
      <View style={f.chipRow}>
        {[0, 1, 6].map((d) => (
          <TouchableOpacity
            key={d}
            style={[f.chip, weekStart === d && f.chipOn]}
            onPress={() => setWeekStart(d)}
            accessibilityRole="radio"
            accessibilityState={{ selected: weekStart === d }}
          >
            <Text style={[f.chipText, weekStart === d && f.chipTextOn]}>{DAY_NAMES[d]}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <Text style={f.label}>Default view</Text>
      <View style={f.chipRow}>
        {VIEWS.map((v) => (
          <TouchableOpacity
            key={v.key}
            style={[f.chip, view === v.key && f.chipOn]}
            onPress={() => setView(v.key)}
            accessibilityRole="radio"
            accessibilityState={{ selected: view === v.key }}
          >
            <Text style={[f.chipText, view === v.key && f.chipTextOn]}>{v.label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <Text style={f.label}>Work days</Text>
      <View style={f.chipRow}>
        {DAYS.map((name, d) => {
          const on = workDays.includes(d);
          return (
            <TouchableOpacity
              key={name}
              style={[f.chip, on && f.chipOn]}
              onPress={() => toggleDay(d)}
              accessibilityRole="checkbox"
              accessibilityLabel={DAY_NAMES[d]}
              accessibilityState={{ checked: on }}
            >
              <Text style={[f.chipText, on && f.chipTextOn]}>{name}</Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <Text style={f.label}>Work hours start</Text>
      <TextInput
        style={f.input}
        value={workStart}
        onChangeText={setWorkStart}
        placeholder="09:00"
        placeholderTextColor={colors.muted}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="numbers-and-punctuation"
        accessibilityLabel="Work hours start"
      />
      <Text style={f.label}>Work hours end</Text>
      <TextInput
        style={f.input}
        value={workEnd}
        onChangeText={setWorkEnd}
        placeholder="17:00"
        placeholderTextColor={colors.muted}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="numbers-and-punctuation"
        accessibilityLabel="Work hours end"
      />
      <Text style={f.help}>Available times and the calendar work-week shading use these hours.</Text>
    </SubScreenShell>
  );
}
