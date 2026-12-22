import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Wave 64 dark theme (Option A). Reads the real stylesheets, so a token edit that breaks contrast,
 * a pinned auth color, the light or high-contrast blocks, or the browser themeColor fails here.
 */
const read = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const globals = read('./globals.css');
const authCss = read('../styles/auth.css');
const layout = read('./layout.tsx');

/** Text of a rule block: from its opening selector to the first closing brace at line start. */
function block(css: string, opener: string): string {
  const start = css.indexOf(opener);
  if (start < 0) throw new Error(`missing block: ${opener}`);
  const end = css.indexOf('\n}', start);
  if (end < 0) throw new Error(`unterminated block: ${opener}`);
  return css.slice(start, end + 2);
}

const DARK_OPENER = ':root,\n:root[data-theme="dark"] {';
const dark = block(globals, DARK_OPENER);

function tokens(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/^\s*--([a-z0-9-]+):\s*([^;]+);/gm)) {
    const name = m[1];
    const value = m[2];
    if (name !== undefined && value !== undefined) out[name] = value.trim();
  }
  return out;
}

const T = tokens(dark);

function tok(name: string): string {
  const value = T[name];
  if (value === undefined) throw new Error(`missing token --${name}`);
  return value;
}

type Rgba = [number, number, number, number];

function parseColor(value: string): Rgba {
  const hex = /^#([0-9a-fA-F]{6})$/.exec(value);
  if (hex?.[1]) {
    const h = hex[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
  }
  const rgba = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(value);
  if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), Number(rgba[4])];
  throw new Error(`unsupported color: ${value}`);
}

function over(fg: Rgba, bg: Rgba): Rgba {
  const a = fg[3];
  return [
    Math.round(fg[0] * a + bg[0] * (1 - a)),
    Math.round(fg[1] * a + bg[1] * (1 - a)),
    Math.round(fg[2] * a + bg[2] * (1 - a)),
    1,
  ];
}

function luminance(c: Rgba): number {
  const ch = (v: number): number => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]);
}

function ratio(fg: string, bg: Rgba | string): number {
  const back = typeof bg === 'string' ? parseColor(bg) : bg;
  const front = over(parseColor(fg), back);
  const [hi, lo] = [luminance(front), luminance(back)].sort((a, b) => b - a) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('dark theme tokens (Wave 64, Option A)', () => {
  it('uses the agreed true-black layers and neutral grays', () => {
    const expected: Record<string, string> = {
      obsidian: '#000000',
      pane: '#000000',
      sidebar: '#0A0A0A',
      topbar: '#0A0A0A',
      rail: '#0A0A0A',
      card: '#121212',
      'card-raised': '#1A1A1A',
      'card-hover': '#202020',
      hover: '#1A1A1A',
      'topbar-search': '#1A1A1A',
      border: '#2A2A2A',
      'border-soft': '#1C1C1C',
      text: '#EDEDED',
      'topbar-text': '#EDEDED',
      'topbar-search-text': '#EDEDED',
      muted: '#A8A8A8',
      'rail-icon': '#A8A8A8',
      dim: '#949494',
      accent: '#7DA7F7',
      'accent-hover': '#A3C2FA',
      'accent-soft': 'rgba(125, 167, 247, 0.14)',
      'accent-line': 'rgba(125, 167, 247, 0.45)',
      'rail-active': '#A3C2FA',
      selected: 'rgba(125, 167, 247, 0.14)',
      'selected-line': '#7DA7F7',
      brand: '#7DA7F7',
      'brand-hover': '#A3C2FA',
      'brand-pressed': '#5B8DEF',
      'brand-soft': 'rgba(125, 167, 247, 0.16)',
      'brand-text': '#000000',
      danger: '#F28B82',
      warn: '#FDD663',
      ok: '#81C995',
      mox: '#F5A623',
    };
    for (const [name, value] of Object.entries(expected)) expect(tok(name), `--${name}`).toBe(value);
  });

  it('keeps tokens that the proposal does not change', () => {
    expect(tok('overlay')).toBe('rgba(5, 7, 11, 0.72)');
    expect(tok('mail-canvas')).toBe('#ffffff');
    expect(tok('danger-soft')).toBe('rgba(248, 113, 113, 0.14)');
    expect(tok('rail-w')).toBe('48px');
  });

  it('passes WCAG contrast for every text and surface pair', () => {
    const surfaces = ['obsidian', 'sidebar', 'card', 'card-raised', 'card-hover', 'hover', 'topbar-search'];
    const textTokens = ['text', 'muted', 'dim', 'accent', 'accent-hover', 'danger', 'warn', 'ok', 'mox', 'brand', 'brand-hover'];
    const failures: string[] = [];
    const check = (label: string, value: number, min: number): void => {
      if (value < min) failures.push(`${label} ${value.toFixed(2)} < ${min}`);
    };
    for (const fg of textTokens) for (const bg of surfaces) check(`${fg} on ${bg}`, ratio(tok(fg), tok(bg)), 4.5);
    const selected = over(parseColor(tok('selected')), parseColor(tok('card')));
    for (const fg of ['text', 'muted', 'accent']) check(`${fg} on selected`, ratio(tok(fg), selected), 4.5);
    const soft = over(parseColor(tok('brand-soft')), parseColor(tok('card')));
    for (const fg of ['brand', 'brand-hover', 'text']) check(`${fg} on brand-soft`, ratio(tok(fg), soft), 4.5);
    check('topbar-text on topbar', ratio(tok('topbar-text'), tok('topbar')), 4.5);
    check('topbar-search-text on topbar-search', ratio(tok('topbar-search-text'), tok('topbar-search')), 4.5);
    for (const fill of ['brand', 'brand-hover', 'brand-pressed', 'accent', 'danger', 'mox']) {
      check(`brand-text on ${fill}`, ratio(tok('brand-text'), tok(fill)), 4.5);
    }
    check('rail-icon on rail', ratio(tok('rail-icon'), tok('rail')), 3);
    check('rail-active on rail', ratio(tok('rail-active'), tok('rail')), 3);
    check('selected-line on card', ratio(tok('selected-line'), tok('card')), 3);
    expect(failures).toEqual([]);
  });

  it('keeps black text legible on every dark calendar palette color', () => {
    const calendar = read('../styles/calendar.css');
    const palette = block(calendar, ':root .qm-cal,\n:root[data-theme="dark"] .qm-cal {');
    const colors = Object.entries(tokens(palette)).filter(([name]) => /^qm-cal-(blue|green|orange|red|purple|teal|pink|yellow|gray)$/.test(name));
    expect(colors.length).toBe(9);
    for (const [name, value] of colors) expect(ratio(tok('brand-text'), value), name).toBeGreaterThanOrEqual(4.5);
  });

  it('leaves the light and high-contrast blocks as they were at f577faa', () => {
    expect(sha(block(globals, ':root[data-theme="light"] {'))).toBe('6fab3ce1392a68956ff07769b92d0a18fab4ed9f6acf3070fbcfce77c6a4b805');
    expect(sha(block(globals, ':root[data-contrast="high"] {'))).toBe('7d425cb19c0038dddb11aab33ba3bafcc30d059677685879cdb2b389dbdfeaaf');
    expect(sha(block(globals, ':root[data-contrast="high"][data-theme="light"] {'))).toBe('da4a67a06d71e070f1659bbc72084d396f9dda82f6589f839dd010e4ec1698e7');
  });

  it('sets the dark browser themeColor to true black and leaves the light one alone', () => {
    expect(layout).toContain("{ media: '(prefers-color-scheme: dark)', color: '#000000' }");
    expect(layout).toContain("{ media: '(prefers-color-scheme: light)', color: '#070812' }");
  });
});

describe('brand-text on fills that are not brand tokens', () => {
  it('pins white text on the sign-in blues, which must not change', () => {
    const rule = (css: string, selector: string): string => {
      const start = css.indexOf(`\n${selector} {`);
      if (start < 0) throw new Error(`missing rule ${selector}`);
      return css.slice(start, css.indexOf('}', start));
    };
    const primary = rule(authCss, '.auth-primary');
    expect(primary).toMatch(/background: #2F6FEB;/);
    expect(primary).toMatch(/color: #FFFFFF;/);
    expect(primary).not.toContain('--brand-text');
    for (const state of ['.auth-primary:hover:not(:disabled)', '.auth-primary:active:not(:disabled)']) {
      expect(rule(authCss, state), state).not.toMatch(/(^|[\s;])color:/);
    }
    const chip = rule(authCss, '.auth-preview-compose');
    expect(chip).toMatch(/background: #2563EB;/);
    expect(chip).toMatch(/color: #FFFFFF;/);
    expect(ratio('#FFFFFF', '#2F6FEB')).toBeGreaterThanOrEqual(4.5);
    expect(ratio('#FFFFFF', '#2563EB')).toBeGreaterThanOrEqual(4.5);
    expect(ratio('#FFFFFF', '#1D4ED8')).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps the unused sign-in logo gradient on its original literal blues', () => {
    const start = authCss.indexOf('\n.auth-logo {');
    const rule = authCss.slice(start, authCss.indexOf('}', start));
    expect(rule).toContain('linear-gradient(135deg, #3B82F6 0%, #2563EB 100%)');
    expect(rule).toMatch(/color: #FFFFFF;/);
    expect(rule).not.toContain('var(--brand');
  });

  it('never pairs brand-text with a hard-coded fill anywhere in the web styles', () => {
    const files = [
      ...readdirSync(new URL('../styles/', import.meta.url)).filter((f) => f.endsWith('.css')).map((f) => `../styles/${f}`),
      './globals.css',
      './not-found.module.css',
    ];
    const offenders: string[] = [];
    for (const file of files) {
      const css = read(file);
      for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const body = m[2] ?? '';
        if (!/color:\s*var\(--brand-text\)/.test(body)) continue;
        if (/background(-color)?:\s*[^;]*#[0-9a-fA-F]{3,8}\b/.test(body)) offenders.push(`${file}: ${(m[1] ?? '').trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
