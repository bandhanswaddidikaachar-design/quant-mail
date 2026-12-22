import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DRAWER_CONTROLS,
  DRAWER_MODAL_QUERY,
  drawerBand,
  drawerControlVisible,
  drawerIsModalBand,
  visibleDrawerControls,
  type DrawerControl,
} from './nav-drawer';

const here = dirname(fileURLToPath(import.meta.url));
const src = (...parts: string[]) => resolve(here, '..', ...parts);
const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

const drawerCss = read(src('styles', 'nav-drawer.css'));
const globalsCss = read(src('app', 'globals.css'));
const mailApp = read(src('components', 'MailApp.tsx'));
const layout = read(src('app', 'layout.tsx'));

/** Returns the text inside each `@media <query> { ... }` block (brace matched). */
function mediaBlocks(css: string, query: string): string[] {
  const out: string[] = [];
  const needle = `@media ${query}`;
  let from = 0;
  for (;;) {
    const at = css.indexOf(needle, from);
    if (at === -1) return out;
    const open = css.indexOf('{', at);
    let depth = 0;
    let i = open;
    for (; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    out.push(css.slice(open + 1, i));
    from = i + 1;
  }
}

/** Declarations of the first rule in `css` whose selector list contains `selector` exactly. */
function declarationsFor(css: string, selector: string): string | null {
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = rule.exec(css); m; m = rule.exec(css)) {
    const selectors = (m[1] ?? '').split(',').map((s) => s.replace(/\/\*[\s\S]*?\*\//g, '').trim());
    if (selectors.some((s) => s === selector || s.endsWith(` ${selector}`))) return m[2] ?? '';
  }
  return null;
}

const hidesWith = (css: string, selector: string) => /display:\s*none/.test(declarationsFor(css, selector) ?? '');

describe('drawer bands', () => {
  it('uses the stylesheet breakpoints exactly', () => {
    expect(drawerBand(320)).toBe('phone');
    expect(drawerBand(767)).toBe('phone');
    expect(drawerBand(768)).toBe('tablet');
    expect(drawerBand(1023)).toBe('tablet');
    expect(drawerBand(1024)).toBe('desktop');
    expect(drawerBand(1920)).toBe('desktop');
  });

  it('is a modal sheet below 1024px only, and the hook query matches the CSS query', () => {
    expect(drawerIsModalBand('phone')).toBe(true);
    expect(drawerIsModalBand('tablet')).toBe(true);
    expect(drawerIsModalBand('desktop')).toBe(false);
    expect(DRAWER_MODAL_QUERY).toBe('(max-width: 1023px)');
    expect(mediaBlocks(drawerCss, DRAWER_MODAL_QUERY).length).toBeGreaterThan(0);
  });
});

describe('which drawer controls show per band', () => {
  it('phone keeps navigation and account actions but drops the duplicates', () => {
    expect(visibleDrawerControls('phone')).toEqual([
      'account', 'palette', 'folders', 'labels', 'create-label', 'create-view', 'apps', 'settings',
    ]);
  });

  it('tablet adds Compose and Refresh, still without Search or Hide sidebar', () => {
    expect(visibleDrawerControls('tablet')).toEqual([
      'account', 'compose', 'refresh', 'palette', 'folders', 'labels', 'create-label', 'create-view', 'apps', 'settings',
    ]);
  });

  it('desktop keeps the page-grid folder pane and its tools (the apps grid is hidden by shell.css)', () => {
    expect(visibleDrawerControls('desktop')).toEqual([
      'account', 'compose', 'refresh', 'palette', 'hide-sidebar', 'folders', 'labels', 'create-label', 'create-view', 'settings',
    ]);
  });

  it('every hidden-on-phone control names the one place a phone user finds it', () => {
    for (const [control, rule] of Object.entries(DRAWER_CONTROLS) as [DrawerControl, (typeof DRAWER_CONTROLS)[DrawerControl]][]) {
      expect(rule.phonePrimary.length, control).toBeGreaterThan(10);
      if (!drawerControlVisible(control, 'phone')) expect(rule.selector, control).toBeTruthy();
    }
  });
});

describe('nav-drawer.css', () => {
  it('only contains rules inside media queries, so the desktop folder pane is untouched', () => {
    let rest = drawerCss.replace(/\/\*[\s\S]*?\*\//g, '');
    for (let guard = 0; guard < 20 && rest.includes('@media'); guard += 1) {
      const at = rest.indexOf('@media');
      const open = rest.indexOf('{', at);
      let depth = 0;
      let i = open;
      for (; i < rest.length; i += 1) {
        if (rest[i] === '{') depth += 1;
        else if (rest[i] === '}') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      rest = rest.slice(0, at) + rest.slice(i + 1);
    }
    expect(rest.trim()).toBe('');
  });

  it('hides Search and Refresh at 767px and below with display:none (out of the a11y tree)', () => {
    const phone = mediaBlocks(drawerCss, '(max-width: 767px)').join('\n');
    for (const control of ['search', 'refresh'] as const) {
      const selector = DRAWER_CONTROLS[control].selector;
      expect(selector).toBeTruthy();
      expect(hidesWith(phone, `.qm-suite .app ${selector}`), `${control} ${selector}`).toBe(true);
    }
  });

  it('keeps the command palette on phones: the tool row itself is not hidden', () => {
    const phone = mediaBlocks(drawerCss, '(max-width: 767px)').join('\n');
    expect(hidesWith(phone, '.qm-suite .app .nav-tools')).toBe(false);
    expect(drawerControlVisible('palette', 'phone')).toBe(true);
    expect(mailApp).toContain('onClick={() => setPaletteOpen(true)}');
    expect(mailApp).toContain('aria-label="Command palette"');
  });

  it('names the refresh button with the class the stylesheet hides', () => {
    expect(mailApp).toMatch(/className="nav-tool nav-tool-refresh"\s+onClick=\{\(\) => void refreshMailbox\(\)\}/);
  });

  it('fails if a phone-hidden control is listed as phone-visible', () => {
    for (const control of ['search', 'refresh', 'compose', 'hide-sidebar'] as const) {
      expect(drawerControlVisible(control, 'phone'), control).toBe(false);
    }
  });

  it('keeps Hide sidebar out of the modal drawer through the existing 1023px rule', () => {
    const blocks = mediaBlocks(globalsCss, '(max-width: 1023px)').join('\n');
    expect(hidesWith(blocks, '.nav-tool-hide')).toBe(true);
  });

  it('removes a closed drawer from the tab order and accessibility tree, without delaying opening', () => {
    const modal = mediaBlocks(drawerCss, DRAWER_MODAL_QUERY).join('\n');
    expect(declarationsFor(modal, '.qm-suite .app .nav')).toMatch(/visibility:\s*hidden/);
    expect(declarationsFor(modal, '.qm-suite .app.nav-drawer-open .nav')).toMatch(/visibility:\s*visible/);
    expect(declarationsFor(modal, '.qm-suite .app.nav-drawer-open .nav')).toMatch(/visibility 0s linear 0s/);
    expect(declarationsFor(modal, '.qm-suite .app .nav')).toMatch(/visibility 0s linear 240ms/);
  });

  it('gives the label tree toggle a 44px touch area and honors reduced motion', () => {
    const modal = mediaBlocks(drawerCss, DRAWER_MODAL_QUERY).join('\n');
    expect(declarationsFor(modal, '.qm-suite .app .nav-tree-toggle::after')).toMatch(/inset:\s*-12px/);
    const reduced = mediaBlocks(drawerCss, '(prefers-reduced-motion: reduce)').join('\n');
    expect(reduced).toMatch(/transition:\s*none/);
  });

  it('is imported by the root layout after shell.css and compose.css rules it must beat', () => {
    expect(layout).toContain("import '../styles/nav-drawer.css';");
    expect(layout.indexOf("'../styles/shell.css'")).toBeLessThan(layout.indexOf("'../styles/nav-drawer.css'"));
  });
});

describe('MailApp drawer wiring', () => {
  it('gives the drawer dialog semantics and focus handling only while it is a modal sheet', () => {
    expect(mailApp).toContain('useDialogFocus(navRef, () => setNavDrawerOpen(false)');
    expect(mailApp).toContain('const drawerDialog = navDrawerOpen && drawerModal;');
    expect(mailApp).toMatch(/role: 'dialog', 'aria-modal': true, tabIndex: -1/);
    expect(mailApp).toContain('aria-label="Folders"');
  });

  it('closes the drawer before it opens a modal dialog from inside it', () => {
    for (const opener of ["setDialog({ kind: 'label' })", "setDialog({ kind: 'view' })", 'setSettingsOpen(true)']) {
      const at = mailApp.indexOf(opener, mailApp.indexOf('<aside'));
      expect(at, opener).toBeGreaterThan(-1);
      const before = mailApp.slice(Math.max(0, at - 90), at);
      expect(before, opener).toContain('setNavDrawerOpen(false)');
    }
  });

  it('keeps Escape, the scrim and item clicks closing the drawer', () => {
    expect(mailApp).toContain('className="nav-scrim" onClick={() => setNavDrawerOpen(false)}');
    expect(mailApp).toContain("closest('.nav-item')) setNavDrawerOpen(false)");
    expect(mailApp).toContain('if (paletteOpen || accountMenuOpen || dialog || navDrawerOpen)');
  });
});
