/**
 * Wave 69 regression checks for mobile appearance/theme sync and notification permission.
 * Source-inspection tests: the RN screens are not rendered in this node test runner.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '..');
const read = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8');
const count = (text: string, needle: string) => text.split(needle).length - 1;

describe('NotificationsModal OS permission handling', () => {
  const source = read('apps/mobile/src/components/settings/NotificationsModal.tsx');

  it('does not prompt on sign-in or session restore, even on a new device', () => {
    const startup = read('apps/mobile/src/lib/push.ts');
    expect(startup).toContain('Notifications.getPermissionsAsync()');
    expect(startup).not.toContain('requestPermissionsAsync(');
    expect(startup).toContain("reason: 'permission_not_requested'");
    expect(source).toContain('Allow notifications on this phone');
    expect(source).toContain('if (enabled !== previous.enabled) await persist(');
  });

  it('only asks the OS on an undetermined permission that can still be asked', () => {
    expect(source).toContain("permission === 'undetermined' && canAskAgain");
    expect(count(source, 'requestPermissionsAsync(')).toBe(1);
  });

  it('never auto-prompts or auto-changes permission for a blocked/denied state', () => {
    const registerBody = source.slice(
      source.indexOf('export async function registerForPushNotifications'),
      source.indexOf('export async function openSystemNotificationSettings')
    );
    expect(registerBody).toMatch(/if \(permission === 'undetermined' && canAskAgain\)/);
    expect(registerBody).toMatch(/if \(permission !== 'granted'\)/);
    expect(registerBody).toContain('blocked: permission');
    expect(registerBody).not.toMatch(/permission === 'denied'[\s\S]*?requestPermissionsAsync/);
  });

  it('explains blocked alerts first, with a direct OS settings CTA and re-check on return', () => {
    expect(source).toContain('Alerts are blocked on this phone');
    expect(source).toContain('No new mail alerts will arrive on this phone until you allow notifications for QuantMail in system settings.');
    expect(source).toContain('Open system settings');
    expect(source).toContain('openSystemNotificationSettings');
    expect(source).toMatch(/notificationsBlocked = permission === 'denied'/);
    expect(source).toMatch(/AppState\.addEventListener\('change'/);
    expect(source).toMatch(/state === 'active'[\s\S]*getPushPermission\(\)/);
  });

  it('keeps a checked permission status contract', () => {
    expect(source).toContain('export interface PushPermissionStatus');
    expect(source).toMatch(/getPushPermissionStatus[\s\S]*canAskAgain: res\.canAskAgain !== false/);
  });
});

describe('ThemeProvider honest sync failure without palette changes', () => {
  const source = read('apps/mobile/src/theme/ThemeProvider.tsx');
  const persistBody = source.slice(
    source.indexOf('const persist = useCallback'),
    source.indexOf('const setTheme = useCallback')
  );

  it('reports failed PUT /v1/prefs instead of swallowing it', () => {
    expect(persistBody).toContain('await savePrefs(patch)');
    expect(persistBody).toContain('catch (err)');
    expect(persistBody).toContain('throw err');
    expect(persistBody).not.toMatch(/catch\s*\{\s*\/\/\s*Local mirror keeps the choice/);
  });

  it('rolls back local state and cache when the server rejects theme/contrast', () => {
    expect(persistBody).toContain('prefsRef.current = previous');
    expect(persistBody).toContain('setPrefs(previous)');
    expect(persistBody).toContain('writeCachedThemePrefs(previous)');
  });

  it('keeps the existing palette exports and check function intact', () => {
    expect(source).toContain('export const darkColors: ThemeColors = darkBase;');
    expect(source).toContain('export const lightColors: ThemeColors = {');
    expect(source).toContain('export const darkHighContrastColors: ThemeColors = {');
    expect(source).toContain('export const lightHighContrastColors: ThemeColors = {');
    expect(source).toContain('export function paletteFor(scheme: ColorScheme, highContrast: boolean): ThemeColors');
  });
});

describe('Appearance surfaces report sync failures honestly', () => {
  it('AppearanceScreen shows errors and does not claim sync when it failed', () => {
    const source = read('apps/mobile/src/screens/settings/AppearanceScreen.tsx');
    expect(source).toContain('errorText(e, \'Could not change the theme.\')');
    expect(source).toContain('errorText(e, \'Could not change contrast.\')');
    expect(source).toContain('setTheme(t.key)');
    expect(source).toContain('setHighContrast(next)');
    expect(source).toContain('<InlineState error={error} />');
    expect(source).toContain('saveErrorText(err)');
  });

  it('ThemeModal exposes the same failure state for theme and contrast', () => {
    const source = read('apps/mobile/src/components/settings/ThemeModal.tsx');
    expect(source).toContain('setError');
    expect(source).toContain('<InlineState error={error} />');
    expect(source).toContain('Could not change the theme.');
    expect(source).toContain('Could not change contrast.');
    expect(source).toContain('setTheme(option)');
    expect(source).toContain('setHighContrast(next)');
  });
});
