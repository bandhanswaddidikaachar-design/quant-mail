import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseStylesheets, resolveProperty, resolvePx, type Env, type Node } from './css-cascade';

const here = dirname(fileURLToPath(import.meta.url));
const src = (...parts: string[]) => resolve(here, '..', ...parts);
const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

const mailApp = read(src('components', 'MailApp.tsx'));
const layout = read(src('app', 'layout.tsx'));

// Load stylesheets in the exact import order declared by apps/web/src/app/layout.tsx.
const sheetImports = [...layout.matchAll(/import\s+'([^']+\.css)';/g)].map((m) => m[1] ?? '');
const sheets = sheetImports.map((spec) => {
  const full = resolve(src('app'), spec);
  return { file: spec, css: read(full) };
});
const rules = parseStylesheets(sheets);

const DESKTOP_1440: Env = { width: 1440, hover: true, coarse: false, reducedMotion: false };
const TABLET_768: Env = { width: 768, hover: false, coarse: true, reducedMotion: false };
const PHONE_390: Env = { width: 390, hover: false, coarse: true, reducedMotion: false };

const el = (classes: string[], attrs: Record<string, string> = {}, tag = 'div'): Node => ({ tag, classes, attrs });

const suiteRoot = [
  el(['qm-suite'], { 'data-module': 'mail' }),
  el(['qm-suite-body']),
  el(['qm-suite-main'], {}, 'main'),
  el(['app', 'rp-right'], { 'data-view': 'mail' }),
];

const navChain = [...suiteRoot, el(['pane', 'nav'], { 'aria-label': 'Folders' }, 'aside')];
const navHeadChain = [...navChain, el(['nav-head'])];
const navScrollChain = [...navChain, el(['nav-scroll'])];
const navFootChain = [...navChain, el(['nav-foot'])];
const navFootSettingsChain = [...navFootChain, el(['nav-item', 'nav-foot-settings'], { type: 'button' }, 'button')];

describe('sidebar Settings placement (no clipping behind sticky account footer at 1440x900)', () => {
  it('renders Settings inside .nav-foot instead of the scrolling .nav-scroll body', () => {
    const asideStart = mailApp.indexOf('<aside');
    const asideEnd = mailApp.indexOf('</aside>', asideStart);
    expect(asideStart).toBeGreaterThan(-1);
    expect(asideEnd).toBeGreaterThan(asideStart);
    const aside = mailApp.slice(asideStart, asideEnd);

    const scrollStart = aside.indexOf('className="nav-scroll"');
    const footStart = aside.indexOf('className="nav-foot"');
    expect(scrollStart).toBeGreaterThan(-1);
    expect(footStart).toBeGreaterThan(scrollStart);

    const scrollMarkup = aside.slice(scrollStart, footStart);
    const footMarkup = aside.slice(footStart);

    expect(scrollMarkup).not.toContain('setSettingsOpen(true)');
    expect(scrollMarkup).not.toContain('<span>Settings</span>');

    expect(footMarkup).toContain('className="nav-item nav-foot-settings"');
    expect(footMarkup).toContain('setNavDrawerOpen(false)');
    expect(footMarkup).toContain('setSettingsOpen(true)');
    expect(footMarkup).toContain('<span>Settings</span>');
    expect(footMarkup).toContain('className="nav-owner"');
    // Settings sits above the account count inside the pinned footer.
    expect(footMarkup.indexOf('<span>Settings</span>')).toBeLessThan(footMarkup.indexOf('className="nav-owner"'));
  });

  it('pins .nav-head and .nav-foot while bounding .nav-scroll with min-height: 0 at 1440x900', () => {
    expect(resolveProperty(rules, navChain, DESKTOP_1440, 'display').value).toBe('flex');
    expect(resolveProperty(rules, navChain, DESKTOP_1440, 'flex-direction').value).toBe('column');
    expect(resolveProperty(rules, navChain, DESKTOP_1440, 'min-height').value).toBe('0');

    expect(resolveProperty(rules, navHeadChain, DESKTOP_1440, 'flex').value).toBe('none');
    expect(resolveProperty(rules, navFootChain, DESKTOP_1440, 'flex').value).toBe('none');

    expect(resolveProperty(rules, navScrollChain, DESKTOP_1440, 'min-height').value).toBe('0');
    expect(resolveProperty(rules, navScrollChain, DESKTOP_1440, 'overflow-y').value).toBe('auto');
    expect(resolvePx(rules, navScrollChain, DESKTOP_1440, 'padding-bottom')).toBeGreaterThanOrEqual(16);
  });

  it('preserves mobile drawer 44px touch targets and drawer visibility rules below 1024px', () => {
    for (const env of [TABLET_768, PHONE_390]) {
      expect(resolvePx(rules, navFootSettingsChain, env, 'min-height')).toBeGreaterThanOrEqual(44);
      expect(resolveProperty(rules, navChain, env, 'position').value).toBe('fixed');
      expect(resolveProperty(rules, navChain, env, 'visibility').value).toBe('hidden');
      expect(resolveProperty(rules, navFootChain, env, 'flex').value).toBe('none');
      expect(resolveProperty(rules, navScrollChain, env, 'min-height').value).toBe('0');
    }

    const openNavChain = [
      el(['qm-suite'], { 'data-module': 'mail' }),
      el(['qm-suite-body']),
      el(['qm-suite-main'], {}, 'main'),
      el(['app', 'rp-right', 'nav-drawer-open'], { 'data-view': 'mail' }),
      el(['pane', 'nav'], { 'aria-label': 'Folders' }, 'aside'),
    ];
    expect(resolveProperty(rules, openNavChain, PHONE_390, 'visibility').value).toBe('visible');
  });
});
