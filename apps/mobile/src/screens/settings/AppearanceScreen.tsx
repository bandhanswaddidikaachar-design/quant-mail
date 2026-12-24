/** Display & appearance: theme (Light/Dark/System, existing ThemeProvider) and list density -> prefs.density. */

import React, { useState } from 'react';
import { Check, Moon, Settings, Sun } from 'lucide-react-native';
import { useTheme } from '../../theme/ThemeProvider';
import { InlineState, ObsidianSwitch, SettingsRow, SettingsSection } from '../../components/settings/SettingsPrimitives';
import { DensityPref, ThemePref } from '../../lib/api-settings';
import { errorText } from '../../lib/api-settings';
import { SubScreenProps, SubScreenShell, saveErrorText } from './SubScreenShell';

const THEMES: { key: ThemePref; label: string }[] = [
  { key: 'light', label: 'Light' },
  { key: 'dark', label: 'Dark' },
  { key: 'system', label: 'Use system setting' },
];

const DENSITIES: { key: DensityPref; label: string; subtitle: string }[] = [
  { key: 'comfortable', label: 'Comfortable', subtitle: 'More space between messages' },
  { key: 'cozy', label: 'Cozy', subtitle: 'A balance of space and content' },
  { key: 'compact', label: 'Compact', subtitle: 'Show more messages on screen' },
];

export function AppearanceScreen({ prefs, onSave, onBack }: SubScreenProps): React.ReactNode {
  const { colors, prefs: themePrefs, setTheme, setHighContrast } = useTheme();
  const [density, setDensity] = useState<DensityPref>(prefs.density ?? 'comfortable');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (fn: () => Promise<void>, onError: (e: unknown) => string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(onError(err));
    } finally {
      setBusy(false);
    }
  };

  const pickDensity = (next: DensityPref) => {
    if (next === density) return;
    const previous = density;
    setDensity(next);
    run(
      () => onSave({ density: next }),
      (err) => {
        setDensity(previous);
        return saveErrorText(err);
      }
    );
  };

  const themeIcon = (key: ThemePref) =>
    key === 'light' ? (
      <Sun size={18} color={colors.textSecondary} />
    ) : key === 'dark' ? (
      <Moon size={18} color={colors.textSecondary} />
    ) : (
      <Settings size={18} color={colors.textSecondary} />
    );

  return (
    <SubScreenShell title="Display & appearance" onBack={onBack}>
      {error ? <InlineState error={error} /> : null}

      <SettingsSection title="Theme" footer="Changes apply to your QuantMail account across devices.">
        {THEMES.map((t, i) => (
          <SettingsRow
            key={t.key}
            icon={themeIcon(t.key)}
            label={t.label}
            disabled={busy}
            isLast={i === THEMES.length - 1}
            onPress={() => run(() => setTheme(t.key), (e) => errorText(e, 'Could not change the theme.'))}
            rightElement={themePrefs.theme === t.key ? <Check size={18} color={colors.accent} /> : undefined}
          />
        ))}
      </SettingsSection>

      <SettingsSection footer="Stronger borders and text for easier reading.">
        <SettingsRow
          label="High contrast"
          isLast
          rightElement={
            <ObsidianSwitch
              value={themePrefs.highContrast}
              disabled={busy}
              accessibilityLabel="High contrast"
              onValueChange={(next) =>
                run(() => setHighContrast(next), (e) => errorText(e, 'Could not change contrast.'))
              }
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="Message list density">
        {DENSITIES.map((d, i) => (
          <SettingsRow
            key={d.key}
            label={d.label}
            subtitle={d.subtitle}
            disabled={busy}
            isLast={i === DENSITIES.length - 1}
            onPress={() => pickDensity(d.key)}
            rightElement={density === d.key ? <Check size={18} color={colors.accent} /> : undefined}
          />
        ))}
      </SettingsSection>
    </SubScreenShell>
  );
}
