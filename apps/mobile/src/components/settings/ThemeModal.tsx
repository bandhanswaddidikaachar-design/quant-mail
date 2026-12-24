import React, { useEffect, useState } from 'react';
import { Modal, Platform, ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Check, Moon, Settings, Sun } from 'lucide-react-native';
import { makeStyles, useTheme } from '../../theme/ThemeProvider';
import { radii, spacing, typography } from '../../theme/spacing';
import { ThemePref, errorText } from '../../lib/api-settings';
import { InlineState, ObsidianSwitch, SettingsRow, SettingsSection, SheetHeader } from './SettingsPrimitives';

export const THEME_LABELS: Record<ThemePref, string> = {
  system: 'Use system setting',
  light: 'Light',
  dark: 'Dark',
};

export interface ThemeModalProps {
  visible: boolean;
  onClose: () => void;
}

const OPTIONS: ThemePref[] = ['system', 'light', 'dark'];

export function ThemeModal({ visible, onClose }: ThemeModalProps): React.ReactNode {
  const insets = useSafeAreaInsets();
  const styles = useStyles();
  const { colors, prefs, scheme, setTheme, setHighContrast } = useTheme();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (visible) setError(null);
  }, [visible]);

  const run = async (fn: () => Promise<void>, fallbackError: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorText(err, fallbackError));
    } finally {
      setBusy(false);
    }
  };

  const iconFor = (option: ThemePref) => {
    if (option === 'light') return <Sun size={18} color={colors.textSecondary} />;
    if (option === 'dark') return <Moon size={18} color={colors.textSecondary} />;
    return <Settings size={18} color={colors.textSecondary} />;
  };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={[styles.container, { paddingTop: Platform.OS === 'android' ? insets.top : 0 }]}>
        <SheetHeader title="Appearance" onClose={onClose} actionLabel="Done" onAction={onClose} actionBusy={busy} />
        <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xxl }]}>
          {error ? <InlineState error={error} /> : null}
          <View style={styles.preview} accessibilityLabel={`Preview of the ${scheme} theme`}>
            <View style={styles.previewLineStrong} />
            <View style={styles.previewLine} />
            <View style={[styles.previewLine, styles.previewLineShort]} />
            <Text style={styles.previewCaption}>
              {scheme === 'dark' ? 'Dark' : 'Light'}
              {prefs.highContrast ? ' · High contrast' : ''}
            </Text>
          </View>

          <SettingsSection title="Theme" footer="Changes apply to your QuantMail account across devices.">
            {OPTIONS.map((option, index) => (
              <SettingsRow
                key={option}
                icon={iconFor(option)}
                label={THEME_LABELS[option]}
                onPress={() => run(() => setTheme(option), 'Could not change the theme.')}
                disabled={busy}
                isLast={index === OPTIONS.length - 1}
                rightElement={prefs.theme === option ? <Check size={18} color={colors.accent} /> : undefined}
              />
            ))}
          </SettingsSection>

          <SettingsSection footer="Stronger borders and text for easier reading.">
            <SettingsRow
              label="High contrast"
              isLast
              rightElement={
                <ObsidianSwitch
                  value={prefs.highContrast}
                  onValueChange={(next) => run(() => setHighContrast(next), 'Could not change contrast.')}
                  disabled={busy}
                  accessibilityLabel="High contrast"
                />
              }
            />
          </SettingsSection>
        </ScrollView>
      </View>
    </Modal>
  );
}

const useStyles = makeStyles((c) => ({
  container: { flex: 1, backgroundColor: c.modalBackground },
  content: { padding: spacing.base },
  preview: {
    backgroundColor: c.background,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radii.lg,
    padding: spacing.base,
    gap: spacing.sm,
    marginBottom: spacing.lg,
  },
  previewLineStrong: { height: 10, width: '45%', borderRadius: radii.sm, backgroundColor: c.text },
  previewLine: { height: 8, width: '85%', borderRadius: radii.sm, backgroundColor: c.border },
  previewLineShort: { width: '60%' },
  previewCaption: { marginTop: spacing.xs, fontSize: typography.fontSizes.xs, color: c.muted },
}));
