import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const filesScreen = read('../apps/mobile/src/screens/FilesScreen.tsx');
const themeProvider = read('../apps/mobile/src/theme/ThemeProvider.tsx');
const darkColors = read('../apps/mobile/src/theme/colors.ts');

const styleBlock = (source: string, name: string) => {
  const marker = `  ${name}: {`;
  const start = source.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf('\n  },', start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end + 5);
};

describe('FilesScreen touch targets and chip accessibility (Wave 69)', () => {
  it('gives type chips a 44pt minimum touch target and pill radius', () => {
    const chip = styleBlock(filesScreen, 'chip');
    expect(chip).toContain('minHeight: 44');
    expect(chip).toContain('borderRadius: radii.full');
    expect(chip).toContain("flexDirection: 'row'");
    expect(chip).toContain("alignItems: 'center'");
    expect(chip).toContain("justifyContent: 'center'");
    expect(filesScreen).toContain("import { radii, spacing } from '../theme/spacing';");
  });

  it('exposes each chip as a selectable button with selected state intact', () => {
    const start = filesScreen.indexOf('{CHIPS.map((c) => {');
    const end = filesScreen.indexOf('})}', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const chips = filesScreen.slice(start, end);

    expect(chips).toContain('accessibilityRole="button"');
    expect(chips).toContain('accessibilityState={{ selected: active }}');
    expect(chips).toContain('accessibilityLabel={c.label}');
    expect(chips).toContain('onPress={() => setChip(c.value)}');
  });

  it('uses the theme onBrand token for active chip text instead of hardcoded white', () => {
    const activeText = styleBlock(filesScreen, 'chipTextActive');
    expect(activeText).toContain('color: c.onBrand');
    expect(filesScreen).not.toContain("chipTextActive: { color: '#FFFFFF'");

    // onBrand must exist in all three palettes: dark base, light, and inherited high-contrast.
    expect(darkColors).toContain("onBrand: '#000000'");
    expect(themeProvider).toContain("onBrand: '#FFFFFF'");
    expect(themeProvider).toContain('...darkColors');
    expect(themeProvider).toContain('...lightColors');
  });

  it('keeps the refresh error banner a full 44pt retry button', () => {
    const start = filesScreen.indexOf('Could not refresh. Tap to retry.');
    expect(start).toBeGreaterThan(-1);
    const before = filesScreen.slice(Math.max(0, start - 500), start);
    expect(before).toContain('minHeight: 44');
    expect(before).toContain('justifyContent: \'center\'');
    expect(before).toContain('accessibilityRole="button"');
    expect(before).toContain("onPress={() => void load('refresh')}");
  });
});
