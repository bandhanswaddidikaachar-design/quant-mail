/** Automatic replies (Outlook iOS 099): toggle, time range, messages and audience -> prefs.autoReply. */

import React, { useEffect, useRef, useState } from 'react';
import { Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useTheme } from '../../theme/ThemeProvider';
import { InlineState, ObsidianSwitch, SettingsRow, SettingsSection } from '../../components/settings/SettingsPrimitives';
import { AutoReplyAudience } from '../../lib/api-settings';
import {
  autoReplyFormDirty,
  autoReplyFormFromPrefs,
  AutoReplyForm,
  externalMessageUnused,
  validateAutoReplyForm,
} from '../../lib/auto-reply-form';
import { SubScreenProps, SubScreenShell, saveErrorText, useFieldStyles } from './SubScreenShell';
import { RegisterBackGuard, useUnsavedBackGuard } from './useUnsavedBackGuard';

const AUDIENCES: { key: AutoReplyAudience; label: string }[] = [
  { key: 'none', label: 'No one outside' },
  { key: 'contacts', label: 'My contacts only' },
  { key: 'all', label: 'Everyone' },
];

const MESSAGE_MAX = 10000;

export interface AutoRepliesScreenProps extends SubScreenProps {
  /** Lets SettingsScreen run the unsaved-changes guard before Android hardware Back closes the page. */
  registerBackGuard?: RegisterBackGuard;
}

export function AutoRepliesScreen({ prefs, onSave, onBack, registerBackGuard }: AutoRepliesScreenProps): React.ReactNode {
  const f = useFieldStyles();
  const { colors } = useTheme();
  // Baseline captured once at open; a successful save closes the page.
  const [initial] = useState(() => autoReplyFormFromPrefs(prefs.autoReply));
  const [enabled, setEnabled] = useState(initial.enabled);
  const [useRange, setUseRange] = useState(initial.useRange);
  const [startText, setStartText] = useState(initial.startText);
  const [endText, setEndText] = useState(initial.endText);
  const [internalMessage, setInternalMessage] = useState(initial.internalMessage);
  const [externalMessage, setExternalMessage] = useState(initial.externalMessage);
  const [audience, setAudience] = useState<AutoReplyAudience>(initial.audience);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const form: AutoReplyForm = { enabled, useRange, startText, endText, internalMessage, externalMessage, audience };
  const dirty = autoReplyFormDirty(initial, form);
  const outsideUnused = externalMessageUnused(audience);

  // Latest form for saves started from the discard prompt, and a synchronous double-save lock.
  const formRef = useRef(form);
  formRef.current = form;
  const savingRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const save = async () => {
    if (savingRef.current) return;
    setError(null);
    const result = validateAutoReplyForm(formRef.current);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      await onSave({ autoReply: result.value });
      if (mounted.current) onBack();
    } catch (err) {
      if (mounted.current) setError(saveErrorText(err));
    } finally {
      savingRef.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  const requestBack = useUnsavedBackGuard({
    dirty,
    savingRef,
    onBack,
    onSave: save,
    message: 'Your automatic reply changes have not been saved.',
    registerBackGuard,
  });

  return (
    <SubScreenShell
      title="Automatic replies"
      onBack={requestBack}
      onDone={save}
      doneBusy={saving}
      doneDisabled={saving || !dirty}
    >
      {error ? <InlineState error={error} /> : null}

      <SettingsSection footer="QuantMail replies at most once to each sender every 4 days.">
        <SettingsRow
          label="Automatic replies"
          rightElement={
            <ObsidianSwitch value={enabled} onValueChange={setEnabled} accessibilityLabel="Automatic replies" />
          }
        />
        <SettingsRow
          label="Reply within a time range"
          subtitle="Send replies only during a time period"
          isLast
          rightElement={
            <ObsidianSwitch value={useRange} onValueChange={setUseRange} accessibilityLabel="Reply within a time range" />
          }
        />
      </SettingsSection>

      {useRange ? (
        <View>
          <Text style={f.label}>Starts</Text>
          <TextInput
            style={f.input}
            value={startText}
            onChangeText={setStartText}
            placeholder="YYYY-MM-DD HH:MM (blank = now)"
            placeholderTextColor={colors.muted}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!saving}
            accessibilityLabel="Start time"
          />
          <Text style={f.label}>Ends</Text>
          <TextInput
            style={f.input}
            value={endText}
            onChangeText={setEndText}
            placeholder="YYYY-MM-DD HH:MM (blank = until switched off)"
            placeholderTextColor={colors.muted}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!saving}
            accessibilityLabel="End time"
          />
        </View>
      ) : null}

      <Text style={f.label}>Message for people in my organization</Text>
      <TextInput
        style={[f.input, f.multiline]}
        value={internalMessage}
        onChangeText={(t: string) => setInternalMessage(t.slice(0, MESSAGE_MAX))}
        placeholder="I am away right now."
        placeholderTextColor={colors.muted}
        multiline
        editable={!saving}
        accessibilityLabel="Internal reply message"
      />

      <Text style={f.label} accessibilityRole="header">
        Send replies outside my organization to
      </Text>
      <View style={f.chipRow} accessibilityRole="radiogroup">
        {AUDIENCES.map((a) => {
          const on = a.key === audience;
          return (
            <TouchableOpacity
              key={a.key}
              style={[f.chip, on && f.chipOn]}
              onPress={() => setAudience(a.key)}
              disabled={saving}
              accessibilityRole="radio"
              accessibilityState={{ selected: on, disabled: saving }}
            >
              <Text style={[f.chipText, on && f.chipTextOn]}>{a.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <Text style={f.label}>Message for everyone else</Text>
      <TextInput
        style={[f.input, f.multiline]}
        value={externalMessage}
        onChangeText={(t: string) => setExternalMessage(t.slice(0, MESSAGE_MAX))}
        placeholder="Thanks for your email. I will reply when I am back."
        placeholderTextColor={colors.muted}
        multiline
        editable={!saving}
        accessibilityLabel="External reply message"
        accessibilityHint={outsideUnused ? 'Not sent while No one outside is selected.' : undefined}
      />
      {outsideUnused ? (
        <Text style={f.help}>
          Not sent while &quot;No one outside&quot; is selected. Your text is kept for when you choose who gets it.
        </Text>
      ) : null}
    </SubScreenShell>
  );
}
