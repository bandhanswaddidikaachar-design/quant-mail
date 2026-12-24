/**
 * Wave 69: mobile active filter contrast regression (apps/mobile/src/screens/InboxScreen.tsx).
 *
 * Coverage:
 * - Filters sheet FilterPill (active rest/pressed, inactive rest/pressed, category dots).
 * - Header selected filter button, view/label chips, and Focus tabs (rest/pressed).
 *
 * ThemeProvider.tsx imports react-native and cannot be loaded in vitest, so the palettes are
 * parsed from the real source files (plus the exported dark base module) and every ratio is
 * calculated with WCAG relative luminance against the tokens actually resolved from the
 * InboxScreen.tsx style declarations. If a style token or press opacity regresses, these fail.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { colors as darkBase } from '../apps/mobile/src/theme/colors.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const WCAG_AA_NORMAL = 4.5;
const WCAG_NON_TEXT = 3;

const inboxSource = read('../apps/mobile/src/screens/InboxScreen.tsx');
const themeSource = read('../apps/mobile/src/theme/ThemeProvider.tsx');

// --- Palette parsing (real source, with spread inheritance for the high-contrast palettes). ---

type Rgb = [number, number, number];
type Palette = { name: string; tokens: Record<string, string>; categories: Record<string, string> };

function paletteBlock(source: string, name: string): string {
  const match = new RegExp(`^export const ${name}\\b[\\s\\S]*?^\\};`, 'm').exec(source);
  if (!match) throw new Error(`palette ${name} not found`);
  return match[0].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

/** Top-level string tokens only; nested objects (categories, security) are handled separately. */
function flatTokens(block: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  let depth = 0;
  for (const line of block.split('\n')) {
    const before = depth;
    depth += (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0);
    if (before !== 1 || depth !== 1) continue;
    const match = /^[ \t]*([A-Za-z0-9_]+):[ \t]*'([^']+)'[ \t]*,?[ \t]*$/.exec(line);
    if (match?.[1] && match[2]) tokens[match[1]] = match[2];
  }
  return tokens;
}

function categoryTokens(block: string): Record<string, string> {
  const nested = /categories:\s*\{([^}]*)\}/.exec(block)?.[1] ?? '';
  const tokens: Record<string, string> = {};
  for (const line of nested.split('\n')) {
    const match = /^[ \t]*([A-Z_]+):[ \t]*'([^']+)'/.exec(line);
    if (match?.[1] && match[2]) tokens[match[1]] = match[2];
  }
  return tokens;
}

const darkBlock = { categories: darkBase.categories as Record<string, string> };
const lightBlock = paletteBlock(themeSource, 'lightColors');
const darkHcBlock = paletteBlock(themeSource, 'darkHighContrastColors');
const lightHcBlock = paletteBlock(themeSource, 'lightHighContrastColors');

const lightTokens = flatTokens(lightBlock);
const darkHcOverrides = flatTokens(darkHcBlock);
const lightHcOverrides = flatTokens(lightHcBlock);
const darkTokens: Record<string, string> = { ...(darkBase as unknown as Record<string, string>) };

const darkCategories = { ...darkBlock.categories };
const lightCategories = categoryTokens(lightBlock);
const darkHcCategories = { ...darkCategories, ...categoryTokens(darkHcBlock) };
const lightHcCategories = { ...lightCategories, ...categoryTokens(lightHcBlock) };

const palettes: Palette[] = [
  { name: 'dark', tokens: darkTokens, categories: darkCategories },
  { name: 'light', tokens: lightTokens, categories: lightCategories },
  { name: 'dark high contrast', tokens: { ...darkTokens, ...darkHcOverrides }, categories: darkHcCategories },
  { name: 'light high contrast', tokens: { ...lightTokens, ...lightHcOverrides }, categories: lightHcCategories },
];

function token(palette: Palette, name: string): string {
  const value = palette.tokens[name];
  if (typeof value !== 'string') throw new Error(`missing token ${name} for ${palette.name}`);
  return value;
}

// --- Color math: hex + rgba compositing + WCAG contrast. ---

function parseColor(value: string): { rgb: Rgb; alpha: number } {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (hex?.[1]) {
    const raw = hex[1];
    const channel = (offset: number) => parseInt(raw.slice(offset, offset + 2), 16) / 255;
    return { rgb: [channel(0), channel(2), channel(4)], alpha: 1 };
  }
  const rgba = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)$/.exec(value.trim());
  if (rgba?.[1] && rgba[2] && rgba[3]) {
    return {
      rgb: [Number(rgba[1]) / 255, Number(rgba[2]) / 255, Number(rgba[3]) / 255],
      alpha: rgba[4] === undefined ? 1 : Number(rgba[4]),
    };
  }
  throw new Error(`unsupported color: ${value}`);
}

function mix(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return [0, 1, 2].map((index) => fg[index]! * alpha + bg[index]! * (1 - alpha)) as Rgb;
}

/** Resolve a color token string to an opaque RGB over `backdrop` (only used for translucent tokens). */
function resolve(value: string, backdrop?: string): Rgb {
  const parsed = parseColor(value);
  if (parsed.alpha >= 1) return parsed.rgb;
  if (!backdrop) throw new Error(`translucent color ${value} needs a backdrop`);
  return mix(parsed.rgb, parsed.alpha, resolve(backdrop));
}

/** Resolve a token name from a palette over an already-resolved backdrop RGB. */
function resolveToken(palette: Palette, name: string, backdrop?: Rgb): Rgb {
  const parsed = parseColor(token(palette, name));
  if (parsed.alpha >= 1) return parsed.rgb;
  if (!backdrop) throw new Error(`translucent token ${name} needs a backdrop`);
  return mix(parsed.rgb, parsed.alpha, backdrop);
}

function luminance(rgb: Rgb): number {
  const linear = (channel: number) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
}

function contrast(fg: Rgb, bg: Rgb): number {
  const first = luminance(fg);
  const second = luminance(bg);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** Whole-view opacity fade for a TouchableOpacity: both fg and bg fade toward the chrome behind. */
function pressedOpacityContrast(fg: Rgb, bg: Rgb, alpha: number, backdrop: Rgb): number {
  return contrast(mix(fg, alpha, backdrop), mix(bg, alpha, backdrop));
}

// --- Extract the actual tokens / press opacity from InboxScreen.tsx. ---

function styleBlock(name: string): string {
  const match = new RegExp(`\\n  ${name}: \\{([^}]*)\\}`, 'm').exec(inboxSource);
  if (!match) throw new Error(`style ${name} not found in InboxScreen.tsx`);
  return match[0];
}

function styleColor(styleName: string, property = 'color'): string {
  const match = new RegExp(`\\b${property}:\\s*colors\\.([A-Za-z0-9_]+)`, 'm').exec(styleBlock(styleName));
  if (!match?.[1]) throw new Error(`style ${styleName} has no ${property} token`);
  return match[1];
}

function pressOpacity(): number {
  const match = /const CHIP_PRESS_OPACITY = ([0-9.]+);/.exec(inboxSource);
  if (!match?.[1]) throw new Error('CHIP_PRESS_OPACITY constant not found');
  return Number(match[1]);
}

/** Parse a positive numeric style property (e.g. `borderWidth: 1`) from the real style block. */
function styleNumber(styleName: string, property: string): number {
  const match = new RegExp(`\\b${property}:\\s*([0-9.]+)`, 'm').exec(styleBlock(styleName));
  if (!match?.[1]) throw new Error(`style ${styleName} has no numeric ${property}`);
  return Number(match[1]);
}

const pillTextActiveToken = styleColor('pillTextActive');
const pillActiveBgToken = styleColor('pillActive', 'backgroundColor');
const pillActivePressedBgToken = styleColor('pillActivePressed', 'backgroundColor');
const pillTextToken = styleColor('pillText');
const pillBgToken = styleColor('pill', 'backgroundColor');
const pillPressedBgToken = styleColor('pillPressed', 'backgroundColor');
const chipOpacity = pressOpacity();

/** Active pill background = accentSubtle composited over the Filters sheet surface. */
function activePillBg(palette: Palette): Rgb {
  const sheetSurface = resolveToken(palette, 'surface');
  return resolveToken(palette, pillActiveBgToken, sheetSurface);
}

describe('Filters sheet FilterPill contrast', () => {
  it('uses real #RRGGBB / rgba tokens from all four theme palettes', () => {
    expect(palettes.map((entry) => entry.name)).toEqual(['dark', 'light', 'dark high contrast', 'light high contrast']);
    for (const palette of palettes) {
      expect(token(palette, pillTextActiveToken)).toMatch(/^(#[0-9a-f]{6}|rgba?\([^)]+\))$/i);
      expect(token(palette, pillActiveBgToken)).toMatch(/^(#[0-9a-f]{6}|rgba?\([^)]+\))$/i);
    }
  });

  it('keeps active pill text at WCAG AA (>= 4.5:1) in all four themes', () => {
    for (const palette of palettes) {
      const bg = activePillBg(palette);
      const fg = resolveToken(palette, pillTextActiveToken);
      expect(contrast(fg, bg), `${palette.name} active pill text`).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);
    }
  });

  it('keeps inactive pill text at WCAG AA in rest and pressed states in all four themes', () => {
    for (const palette of palettes) {
      const fg = resolveToken(palette, pillTextToken);
      const restBg = resolveToken(palette, pillBgToken, resolveToken(palette, 'surface'));
      const pressedBg = resolveToken(palette, pillPressedBgToken, resolveToken(palette, 'surface'));
      expect(contrast(fg, restBg), `${palette.name} inactive pill rest`).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);
      expect(contrast(fg, pressedBg), `${palette.name} inactive pill pressed`).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);
    }
  });

  it('keeps category dots at >= 3:1 non-text contrast on the active pill in rest and pressed states', () => {
    for (const palette of palettes) {
      const dotKeys = Object.keys(palette.categories);
      expect(dotKeys.sort(), `${palette.name} category tokens`).toEqual(['FORUMS', 'PRIMARY', 'PROMOTIONS', 'SOCIAL', 'UPDATES']);
      const restBg = activePillBg(palette);
      const pressedBg = resolveToken(palette, pillActivePressedBgToken, resolveToken(palette, 'surface'));
      for (const key of dotKeys) {
        const dot = resolve(palette.categories[key]!);
        expect(contrast(dot, restBg), `${palette.name} ${key} dot on active pill`).toBeGreaterThanOrEqual(WCAG_NON_TEXT);
        expect(contrast(dot, pressedBg), `${palette.name} ${key} dot on pressed pill`).toBeGreaterThanOrEqual(WCAG_NON_TEXT);
      }
    }
  });

  it('gives the active pill explicit pressed feedback instead of an opacity fade, and pressed text stays >= 4.5:1', () => {
    const pillFunction = /function FilterPill\b[\s\S]*?\n\}/.exec(inboxSource)?.[0] ?? '';
    expect(pillFunction).toContain('rn.Pressable');
    expect(pillFunction).toContain('styles.pillActivePressed');
    expect(pillFunction).not.toContain('activeOpacity={0.8}');

    for (const palette of palettes) {
      const sheetSurface = resolveToken(palette, 'surface');
      const restBg = activePillBg(palette);
      const pressedBg = resolveToken(palette, pillActivePressedBgToken, sheetSurface);
      const inactiveRestBg = resolveToken(palette, pillBgToken, sheetSurface);
      // Pressed feedback must visibly change the fill from both rest backgrounds.
      expect(pressedBg).not.toEqual(restBg);
      expect(pressedBg).not.toEqual(inactiveRestBg);
      const fg = resolveToken(palette, pillTextActiveToken);
      expect(contrast(fg, pressedBg), `${palette.name} active pill pressed`).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);
    }
  });
});

describe('Header active filter button, view chips, and Focus tabs contrast', () => {
  // Tokens resolved from the real style declarations rather than hardcoded names.
  const headerBgToken = styleColor('header', 'backgroundColor');
  const chipActiveBgToken = styleColor('viewChipActive', 'backgroundColor');
  const chipActiveTextToken = styleColor('viewChipTextActive');
  const filterActiveBgToken = styleColor('headerFilterActive', 'backgroundColor');
  const focusToggleBgToken = styleColor('focusToggle', 'backgroundColor');
  const focusToggleBorderToken = styleColor('focusToggle', 'borderColor');
  const focusToggleBorderWidth = styleNumber('focusToggle', 'borderWidth');
  const focusTabTextToken = styleColor('focusTabText');
  const focusTabActiveBgToken = styleColor('focusTabActive', 'backgroundColor');
  const focusTabActiveTextToken = styleColor('focusTabTextActive');

  it('keeps pressed feedback visible without dropping touched controls below WCAG AA', () => {
    expect(chipOpacity).toBeGreaterThanOrEqual(0.9);
    expect(chipOpacity).toBeLessThan(1);
    // A missing or zero-width border would render no boundary even when its color token passes.
    expect(focusToggleBorderWidth, 'Focus track borderWidth').toBeGreaterThan(0);

    for (const palette of palettes) {
      const headerBg = resolveToken(palette, headerBgToken);
      const headerText = resolveToken(palette, 'headerText');
      const chipBg = resolveToken(palette, chipActiveBgToken, headerBg);
      const chipText = resolveToken(palette, chipActiveTextToken, chipBg);
      const filterBg = resolveToken(palette, filterActiveBgToken, headerBg);
      const filterText = resolveToken(palette, chipActiveTextToken, filterBg);

      // Rest: selected chip and active Filter button must be distinct from the header background.
      expect(chipBg, `${palette.name} selected chip background distinct`).not.toEqual(headerBg);
      expect(filterBg, `${palette.name} active filter background distinct`).not.toEqual(headerBg);
      expect(contrast(chipText, chipBg), `${palette.name} selected chip rest`).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);
      expect(contrast(filterText, filterBg), `${palette.name} active filter rest`).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);
      // Rest: unselected chip and unselected Filter button (headerText on headerBackground).
      expect(contrast(headerText, headerBg), `${palette.name} unselected chip/filter rest`).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);

      // Pressed: selected chip and active Filter button fade whole-view at CHIP_PRESS_OPACITY.
      expect(
        pressedOpacityContrast(chipText, chipBg, chipOpacity, headerBg),
        `${palette.name} selected chip pressed`,
      ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);
      expect(
        pressedOpacityContrast(filterText, filterBg, chipOpacity, headerBg),
        `${palette.name} active filter pressed`,
      ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);

      // Pressed: unselected chip and unselected Filter button (headerText on headerBackground).
      expect(
        pressedOpacityContrast(headerText, headerBg, chipOpacity, headerBg),
        `${palette.name} unselected chip/filter pressed`,
      ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);

      // Focus toggle: solid track, inactive text rest + pressed, active tab rest + pressed.
      const toggleBg = resolveToken(palette, focusToggleBgToken, headerBg);
      const toggleBorder = resolveToken(palette, focusToggleBorderToken, toggleBg);
      const inactiveText = resolveToken(palette, focusTabTextToken, toggleBg);
      const activeBg = resolveToken(palette, focusTabActiveBgToken, toggleBg);
      const activeText = resolveToken(palette, focusTabActiveTextToken, activeBg);

      expect(activeBg, `${palette.name} active Focus tab distinct from track`).not.toEqual(toggleBg);
      expect(contrast(toggleBorder, toggleBg), `${palette.name} Focus track boundary`).toBeGreaterThanOrEqual(WCAG_NON_TEXT);
      expect(contrast(inactiveText, toggleBg), `${palette.name} inactive Focus tab rest`).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);
      expect(contrast(activeText, activeBg), `${palette.name} active Focus tab rest`).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);
      expect(
        pressedOpacityContrast(inactiveText, toggleBg, chipOpacity, toggleBg),
        `${palette.name} inactive Focus tab pressed`,
      ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);
      expect(
        pressedOpacityContrast(activeText, activeBg, chipOpacity, toggleBg),
        `${palette.name} active Focus tab pressed`,
      ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL);
    }
  });

  it('does not use the old 0.8 fade on chips, Focus tabs, or header Filter button', () => {
    const viewChips = /const renderChips = \(\) => \([\s\S]*?\n  \);/.exec(inboxSource)?.[0] ?? '';
    const filterButton = /const filterButton = \([\s\S]*?\n    \);/.exec(inboxSource)?.[0] ?? '';
    const focusToggle = /<View style=\{styles\.focusToggle\}[\s\S]*?<\/View>/.exec(inboxSource)?.[0] ?? '';
    for (const [label, snippet] of [
      ['renderChips', viewChips],
      ['filterButton', filterButton],
      ['focusToggle', focusToggle],
    ] as const) {
      expect(snippet, `${label} snippet found`).not.toBe('');
      expect(snippet, `${label} old 0.8 fade`).not.toContain('activeOpacity={0.8}');
      expect(snippet, `${label} uses CHIP_PRESS_OPACITY`).toContain('CHIP_PRESS_OPACITY');
    }
  });
});
