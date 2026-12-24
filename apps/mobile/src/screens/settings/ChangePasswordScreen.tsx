/** Change password -> POST /v1/auth/password (204). Wrong current password answers 403 INVALID_CREDENTIALS. */

import React, { useState } from 'react';
import { Text, TextInput, TouchableOpacity, View } from 'react-native';
import { makeStyles, useTheme } from '../../theme/ThemeProvider';
import { spacing } from '../../theme/spacing';
import { InlineState, ObsidianSwitch } from '../../components/settings/SettingsPrimitives';
import { changePassword, errorText } from '../../lib/api-settings';
import { isApiError } from '../../lib/api-client';
import { revokeOtherSessions } from '../../lib/api-security';
import { SubScreenShell, useFieldStyles } from './SubScreenShell';

const MIN_PASSWORD_LENGTH = 8;

export function ChangePasswordScreen({ onBack }: { onBack: () => void }): React.ReactNode {
  const f = useFieldStyles();
  const styles = useStyles();
  const { colors } = useTheme();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [signOutOthers, setSignOutOthers] = useState(true);

  const submit = async () => {
    if (saving) return;
    setError(null);
    if (!current) return setError('Enter your current password.');
    if (next.length < MIN_PASSWORD_LENGTH) return setError(`New password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    if (next !== confirm) return setError('The new passwords do not match.');
    if (next === current) return setError('Choose a password different from your current one.');
    setSaving(true);
    try {
      await changePassword(current, next);
      setCurrent('');
      setNext('');
      setConfirm('');
      let message = 'Your password has been changed.';
      if (signOutOthers) {
        // The password change already succeeded; a failure here only changes the message.
        try {
          const revoked = await revokeOtherSessions();
          if (revoked > 0) message = `Your password has been changed and ${revoked} other device${revoked === 1 ? ' was' : 's were'} signed out.`;
        } catch {
          message = 'Your password has been changed, but other devices could not be signed out. Try again from Settings > Security.';
        }
      }
      setDone(message);
    } catch (err) {
      if (isApiError(err) && (err.status === 403 || err.code === 'INVALID_CREDENTIALS')) {
        setError('Your current password is incorrect.');
      } else {
        setError(errorText(err, 'Could not change your password.'));
      }
    } finally {
      setSaving(false);
    }
  };

  const canSubmit = !saving && current.length > 0 && next.length > 0 && confirm.length > 0;

  /** Editing any field hides the previous error and success note, which no longer describe it. */
  const edit = (set: (t: string) => void) => (t: string) => {
    set(t);
    setError(null);
    setDone(null);
  };

  return (
    <SubScreenShell title="Change password" onBack={onBack}>
      <Text style={f.label}>Current password</Text>
      <TextInput
        style={f.input}
        value={current}
        onChangeText={edit(setCurrent)}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        textContentType="password"
        placeholderTextColor={colors.muted}
        accessibilityLabel="Current password"
      />
      <Text style={f.label}>New password</Text>
      <TextInput
        style={f.input}
        value={next}
        onChangeText={edit(setNext)}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        textContentType="newPassword"
        placeholderTextColor={colors.muted}
        accessibilityLabel="New password"
      />
      <Text style={f.help}>At least {MIN_PASSWORD_LENGTH} characters.</Text>
      <Text style={f.label}>Confirm new password</Text>
      <TextInput
        style={f.input}
        value={confirm}
        onChangeText={edit(setConfirm)}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        textContentType="newPassword"
        placeholderTextColor={colors.muted}
        accessibilityLabel="Confirm new password"
      />
      <View style={styles.switchRow}>
        <View style={styles.switchText}>
          <Text style={f.label}>Sign out of other devices</Text>
          <Text style={f.help}>Recommended if you think someone else knows your password.</Text>
        </View>
        <ObsidianSwitch value={signOutOthers} onValueChange={setSignOutOthers} accessibilityLabel="Sign out of other devices" />
      </View>
      {/* Next to the button, so it stays in view when the form is scrolled down with the keyboard up. */}
      {error ? <InlineState error={error} /> : null}
      <TouchableOpacity
        style={[f.primaryButton, !canSubmit && f.primaryButtonDisabled]}
        onPress={submit}
        disabled={!canSubmit}
        accessibilityRole="button"
        accessibilityLabel="Change password"
      >
        <Text style={f.primaryButtonText}>{saving ? 'Changing…' : 'Change password'}</Text>
      </TouchableOpacity>
      {done ? (
        <Text style={f.notice} accessibilityLiveRegion="polite">
          {done}
        </Text>
      ) : null}
    </SubScreenShell>
  );
}

const useStyles = makeStyles(() => ({
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    marginTop: spacing.md,
  },
  switchText: {
    flex: 1,
  },
}));
