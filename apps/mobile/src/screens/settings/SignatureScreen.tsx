/** Signature editor: prefs.signature (<= 10000 chars) and prefs.signatureEnabled. */

import React, { useEffect, useRef, useState } from 'react';
import { Text, TextInput } from 'react-native';
import { useTheme } from '../../theme/ThemeProvider';
import { InlineState, ObsidianSwitch, SettingsRow, SettingsSection } from '../../components/settings/SettingsPrimitives';
import { SubScreenProps, SubScreenShell, saveErrorText, useFieldStyles } from './SubScreenShell';
import { signatureDraftDirty, signatureDraftFromPrefs } from '../../lib/settings-unsaved';
import { RegisterBackGuard, useUnsavedBackGuard } from './useUnsavedBackGuard';

const SIGNATURE_MAX = 10000;

export interface SignatureScreenProps extends SubScreenProps {
  /**
   * Lets SettingsScreen run this page's unsaved-changes guard before Android hardware Back closes
   * it. Returns the cleanup that removes the guard.
   */
  registerBackGuard?: RegisterBackGuard;
}

export function SignatureScreen({ prefs, onSave, onBack, registerBackGuard }: SignatureScreenProps): React.ReactNode {
  const f = useFieldStyles();
  const { colors } = useTheme();
  // Baseline captured once at open; a successful save closes the page, so it never needs to move.
  const [initial] = useState(() => signatureDraftFromPrefs(prefs));
  const [signature, setSignature] = useState(initial.signature);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dirty = signatureDraftDirty(initial, { signature, enabled });

  // Latest draft for saves started from the discard prompt, and a synchronous double-save lock.
  const draft = useRef({ signature, enabled });
  draft.current = { signature, enabled };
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
    savingRef.current = true;
    setSaving(true);
    setError(null);
    const { signature: text, enabled: on } = draft.current;
    try {
      await onSave({ signature: text, signatureEnabled: on && text.trim().length > 0 });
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
    message: 'Your signature changes have not been saved.',
    registerBackGuard,
  });

  return (
    <SubScreenShell
      title="Signature"
      onBack={requestBack}
      onDone={save}
      doneBusy={saving}
      doneDisabled={saving || !dirty}
    >
      {error ? <InlineState error={error} /> : null}
      <SettingsSection footer="When on, the signature is added to the bottom of new messages. You can also insert it from the compose toolbar.">
        <SettingsRow
          label="Use signature"
          isLast
          rightElement={
            <ObsidianSwitch value={enabled} onValueChange={setEnabled} accessibilityLabel="Use signature" />
          }
        />
      </SettingsSection>
      <Text style={f.label}>Signature text</Text>
      <TextInput
        style={[f.input, f.multiline]}
        value={signature}
        onChangeText={(text: string) => setSignature(text.slice(0, SIGNATURE_MAX))}
        placeholder="Best regards,"
        placeholderTextColor={colors.muted}
        multiline
        editable={!saving}
        accessibilityLabel="Signature text"
      />
      <Text style={f.help}>
        {signature.length} / {SIGNATURE_MAX}
      </Text>
    </SubScreenShell>
  );
}
