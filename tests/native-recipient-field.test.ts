import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MIN_TOUCH_TARGET } from '../apps/mobile/src/lib/compose-layout.js';

// Guard the native recipient field's touch, focus and props contract. The component imports
// react-native, so these are source guards in the same style as native-compose-*.test.
const source = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const field = source('../apps/mobile/src/components/compose/RecipientField.tsx');
const screen = source('../apps/mobile/src/screens/ComposeScreen.tsx');

describe('recipient field touch targets', () => {
  it('uses the shared 44pt minimum', () => {
    expect(MIN_TOUCH_TARGET).toBe(44);
    expect(field).toContain("from '../../lib/compose-layout'");
    expect(field).toMatch(/chip:\s*\{[\s\S]*?minHeight: MIN_TOUCH_TARGET,[\s\S]*?justifyContent: 'center' as const,/);
    expect(field).not.toMatch(/chip:\s*\{[\s\S]*?paddingVertical:\s*3/);
    expect(field).toMatch(/suggestRow:\s*\{[\s\S]*?minHeight: MIN_TOUCH_TARGET,/);
  });
});

describe('recipient field focus and keyboard behavior', () => {
  it('refocuses the input after picking a suggestion and after removing a chip', () => {
    expect(field.match(/fieldRef\.current\?\.focus\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(field).toContain('const fieldRef = inputRef ?? ownInputRef;');
    expect(field).toContain('ref={fieldRef}');
  });

  it('commits pending text and then calls the optional submit handler without dropping the keyboard', () => {
    expect(field).toContain('blurOnSubmit={false}');
    expect(field).toMatch(/onSubmitEditing=\{\(\) => \{\s*if \(input\.trim\(\)\.length > 0\) commit\(input\);\s*onSubmitEditing\?\.\(\);/);
    expect(field).toContain('returnKeyType = \'next\'');
    expect(field).toContain('returnKeyType={returnKeyType}');
  });

  it('keeps the existing props contract and only adds optional props', () => {
    const props = field.slice(field.indexOf('export interface RecipientFieldProps'), field.indexOf('const SUGGEST_DEBOUNCE_MS'));
    for (const required of ['label: string;', 'values: string[];', 'onChange: (values: string[]) => void;',
      'input: string;', 'onInputChange: (text: string) => void;']) {
      expect(props).toContain(required);
    }
    for (const optional of ['inputRef?: { current: any };', 'onSubmitEditing?: () => void;',
      'returnKeyType?: TextInputReturnKeyType;']) {
      expect(props).toContain(optional);
    }
    expect(props).not.toContain('textContentType');
    expect(field).not.toContain('textContentType');
    expect(field).not.toContain('autoComplete=');
    expect(screen.match(/<RecipientField/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it('labels the field without enabling personal email autofill on recipients', () => {
    expect(field).toContain('accessibilityLabel={label}');
    expect(field).toContain('accessibilityHint="Separate multiple addresses with a comma"');
    expect(field).toContain('keyboardType="email-address"');
  });
});
