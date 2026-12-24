/**
 * Wave 69: presentation helpers for the mobile inbox header
 * (apps/mobile/src/lib/inbox-presentation.ts). The helpers are pure, so the root vitest suite
 * can load them directly.
 *
 * Covers:
 * - inboxEmptyLayout: space left between the header and the bottom clearance, clamped at zero,
 *   and the compact layout flag below 260px.
 * - selectedFolderColors: the selected folder/chip inverts the header pair, and every real
 *   theme pair (dark, light, dark high contrast, light high contrast) keeps WCAG AA contrast
 *   (>= 4.5:1) when inverted.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { inboxEmptyLayout, selectedFolderColors } from '../apps/mobile/src/lib/inbox-presentation.js';
import { colors as darkBase } from '../apps/mobile/src/theme/colors.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const COMPACT_BELOW = 260;
const WCAG_AA_NORMAL = 4.5;

describe('inboxEmptyLayout', () => {
  it('reports the space left between the header and bottom clearance', () => {
    expect(inboxEmptyLayout(844, 148, 112)).toEqual({ available: 584, compact: false });
    expect(inboxEmptyLayout(578, 148, 96)).toEqual({ available: 334, compact: false });
    expect(inboxEmptyLayout(400, 148, 112)).toEqual({ available: 140, compact: true });
  });

  it('subtracts header and bottom clearance independently', () => {
    expect(inboxEmptyLayout(700, 0, 0)).toEqual({ available: 700, compact: false });
    expect(inboxEmptyLayout(700, 120, 80).available).toBe(500);
    expect(inboxEmptyLayout(700, 180, 80).available).toBe(500 - 60);
    expect(inboxEmptyLayout(700, 120, 140).available).toBe(500 - 60);
  });

  it('marks the layout compact only when less than 260px is available', () => {
    expect(inboxEmptyLayout(148 + 112 + COMPACT_BELOW, 148, 112)).toEqual({ available: 260, compact: false });
    expect(inboxEmptyLayout(148 + 112 + COMPACT_BELOW - 1, 148, 112)).toEqual({ available: 259, compact: true });
    expect(inboxEmptyLayout(148 + 112 + COMPACT_BELOW + 1, 148, 112)).toEqual({ available: 261, compact: false });
  });

  it('keeps compact equal to available < 260 across a sweep', () => {
    for (let available = 0; available <= 600; available += 1) {
      const layout = inboxEmptyLayout(available + 200, 150, 50);
      expect(layout.available).toBe(available);
      expect(layout.compact).toBe(available < COMPACT_BELOW);
    }
  });

  it('clamps available at zero when the header and clearance exceed the viewport', () => {
    expect(inboxEmptyLayout(300, 148, 152)).toEqual({ available: 0, compact: true });
    expect(inboxEmptyLayout(200, 148, 112)).toEqual({ available: 0, compact: true });
    expect(inboxEmptyLayout(100, 300, 300)).toEqual({ available: 0, compact: true });
    expect(inboxEmptyLayout(0, 0, 0)).toEqual({ available: 0, compact: true });
  });
});

describe('selectedFolderColors', () => {
  it('swaps the header background and text colors', () => {
    expect(selectedFolderColors('#141414', '#FFFFFF')).toEqual({ backgroundColor: '#FFFFFF', color: '#141414' });
    expect(selectedFolderColors('#0F6CBD', '#FFFFFF')).toEqual({ backgroundColor: '#FFFFFF', color: '#0F6CBD' });
  });

  it('is its own inverse and does not reinterpret custom pairs', () => {
    const pair = selectedFolderColors('#123456', '#ABCDEF');
    expect(pair).toEqual({ backgroundColor: '#ABCDEF', color: '#123456' });
    expect(selectedFolderColors(pair.backgroundColor, pair.color)).toEqual({ backgroundColor: '#123456', color: '#ABCDEF' });
  });
});

// --- Real theme pairs (read from source: ThemeProvider imports react-native, so it cannot be loaded here). ---

function paletteBlock(source: string, name: string): string {
  const match = new RegExp(`^export const ${name}\\b[\\s\\S]*?^\\}`, 'm').exec(source);
  if (!match) throw new Error(`palette ${name} not found`);
  return match[0];
}

function headerTokens(block: string): { headerBackground?: string; headerText?: string } {
  return {
    headerBackground: /^[ \t]*headerBackground:[ \t]*'([^']+)'/m.exec(block)?.[1],
    headerText: /^[ \t]*headerText:[ \t]*'([^']+)'/m.exec(block)?.[1],
  };
}

function hexToRgb(hex: string): [number, number, number] {
  const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match?.[1]) throw new Error(`expected a #RRGGBB color, got ${hex}`);
  const value = match[1];
  const channel = (offset: number) => parseInt(value.slice(offset, offset + 2), 16) / 255;
  return [channel(0), channel(2), channel(4)];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  const linear = (channel: number) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrastRatio(a: string, b: string): number {
  const first = relativeLuminance(a);
  const second = relativeLuminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

const colorsSource = read('../apps/mobile/src/theme/colors.ts');
const themeSource = read('../apps/mobile/src/theme/ThemeProvider.tsx');

const darkPair = headerTokens(paletteBlock(colorsSource, 'colors'));
const lightPair = headerTokens(paletteBlock(themeSource, 'lightColors'));
// The high-contrast palettes spread the base palette and override headerBackground only, so their
// headerText is inherited; fall back to the base pair when a block does not set it.
const darkHcOverrides = headerTokens(paletteBlock(themeSource, 'darkHighContrastColors'));
const lightHcOverrides = headerTokens(paletteBlock(themeSource, 'lightHighContrastColors'));

const THEME_HEADER_PAIRS = [
  { name: 'dark', pair: darkPair },
  { name: 'light', pair: lightPair },
  {
    name: 'dark high contrast',
    pair: { headerBackground: darkHcOverrides.headerBackground ?? darkPair.headerBackground, headerText: darkHcOverrides.headerText ?? darkPair.headerText },
  },
  {
    name: 'light high contrast',
    pair: { headerBackground: lightHcOverrides.headerBackground ?? lightPair.headerBackground, headerText: lightHcOverrides.headerText ?? lightPair.headerText },
  },
].map(({ name, pair }) => {
  if (!pair.headerBackground || !pair.headerText) throw new Error(`missing header colors for the ${name} palette`);
  return { name, headerBackground: pair.headerBackground, headerText: pair.headerText };
});

describe('selectedFolderColors with the real theme pairs', () => {
  it('reads the dark pair from the exported colors module', () => {
    expect(darkPair.headerBackground).toBe(darkBase.headerBackground);
    expect(darkPair.headerText).toBe(darkBase.headerText);
  });

  it('uses real #RRGGBB header pairs in all four palettes', () => {
    expect(THEME_HEADER_PAIRS.map((entry) => entry.name)).toEqual(['dark', 'light', 'dark high contrast', 'light high contrast']);
    for (const entry of THEME_HEADER_PAIRS) {
      expect(entry.headerBackground).toMatch(/^#[0-9a-f]{6}$/i);
      expect(entry.headerText).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it.each(THEME_HEADER_PAIRS)('inverts the $name header and keeps at least 4.5:1 contrast', (entry) => {
    const selected = selectedFolderColors(entry.headerBackground, entry.headerText);
    expect(selected).toEqual({ backgroundColor: entry.headerText, color: entry.headerBackground });
    expect(contrastRatio(selected.color, selected.backgroundColor)).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);
  });

  it('stays a pure module with no react-native import', () => {
    const source = read('../apps/mobile/src/lib/inbox-presentation.ts');
    expect(source).not.toMatch(/from\s+['"]react-native['"]/);
    expect(source).not.toMatch(/require\(\s*['"]react-native['"]\s*\)/);
  });
});
