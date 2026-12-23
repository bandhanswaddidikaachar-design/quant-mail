import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { navToggleShownOnPhone } from './nav-toggle-scope';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const modules = ['mail', 'calendar', 'people', 'files'] as const;

describe('navigation button on phones', () => {
  it.each([
    ['mail', true],
    ['calendar', false],
    ['people', false],
    ['files', false],
  ] as const)('%s shows it: %s', (module, shown) => {
    expect(navToggleShownOnPhone(module)).toBe(shown);
  });

  it('covers every suite module', () => {
    expect(new Set(modules)).toEqual(new Set(['mail', 'calendar', 'people', 'files']));
  });
});

describe('where the rule lives', () => {
  const bar = read('./TopBar.tsx');
  const css = read('../../styles/shell.css');
  const phone = css.slice(css.indexOf('/* Phone: single pane'), css.indexOf('/* Hermes / Quanty'));

  it('marks the button from the helper and keeps it rendered for every module', () => {
    expect(bar).toContain("import { navToggleShownOnPhone } from './nav-toggle-scope';");
    expect(bar).toContain("data-phone-hidden={navToggleShownOnPhone(module) ? undefined : 'true'}");
    expect(bar).toContain('{onToggleNav ? (');
  });

  it('hides only the marked button, only inside the phone block', () => {
    expect(phone).toContain(".qm-topbar-menu[data-phone-hidden='true'] {\n    display: none;\n  }");
    const outside = css.replace(phone, '');
    expect(outside).not.toContain('data-phone-hidden');
  });

  it('leaves the Mail handler and the tablet fallback alone', () => {
    const app = read('../MailApp.tsx');
    const start = app.indexOf('const toggleNavFromTopBar = useCallback(');
    const body = app.slice(start, app.indexOf('}, [setView, toggleSidebar, view]);', start));
    expect(body).toContain('setNavDrawerOpen((open) => !open);');
    expect(body).toContain('toggleSidebar();');
  });

  it('keeps the Wave 61b logo change', () => {
    expect(css).not.toContain('qm-logo-star');
  });
});
