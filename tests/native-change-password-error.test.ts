import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Source-level guard for #1007: React Native screens can't load in vitest, so this checks the
// ChangePasswordScreen render order and handlers as text, like native-settings-keyboard.test.ts.
const screen = readFileSync(
  new URL('../apps/mobile/src/screens/settings/ChangePasswordScreen.tsx', import.meta.url),
  'utf8',
).replace(/\r\n/g, '\n');

const render = screen.slice(screen.indexOf('return (\n    <SubScreenShell'));

describe('ChangePasswordScreen error visibility (#1007)', () => {
  it('renders the error once, directly above the Change password button', () => {
    const errorAt = render.indexOf('{error ? <InlineState error={error} /> : null}');
    const buttonAt = render.indexOf('<TouchableOpacity');
    expect(errorAt).toBeGreaterThan(-1);
    expect(render.indexOf('{error ? <InlineState', errorAt + 1)).toBe(-1);
    // After every field and the switch row, before the button.
    expect(errorAt).toBeGreaterThan(render.indexOf('accessibilityLabel="Confirm new password"'));
    expect(errorAt).toBeGreaterThan(render.indexOf('accessibilityLabel="Sign out of other devices"'));
    expect(errorAt).toBeLessThan(buttonAt);
  });

  it('clears the error and success note when any password field is edited', () => {
    expect(screen).toMatch(/const edit = \(set: \(t: string\) => void\) => \(t: string\) => \{\n\s+set\(t\);\n\s+setError\(null\);\n\s+setDone\(null\);/);
    for (const setter of ['setCurrent', 'setNext', 'setConfirm']) {
      expect(render).toContain(`onChangeText={edit(${setter})}`);
    }
  });

  it('keeps the submit and API behavior unchanged', () => {
    expect(screen).toContain('await changePassword(current, next);');
    expect(screen).toContain("setError('Your current password is incorrect.');");
    expect(screen).toContain('if (saving) return;');
  });
});
