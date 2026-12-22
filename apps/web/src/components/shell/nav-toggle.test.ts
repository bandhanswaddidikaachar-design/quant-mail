import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const app = readFileSync(new URL('../MailApp.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const start = app.indexOf('const toggleNavFromTopBar = useCallback(');
const body = app.slice(start, app.indexOf('}, [setView, toggleSidebar, view]);', start));

describe('top-bar navigation toggle outside mail', () => {
  it('opens the folder drawer below 1024px instead of only switching module', () => {
    const outside = body.slice(body.indexOf("if (view !== 'mail')"), body.indexOf("if (window.matchMedia('(min-width: 1024px)').matches) {\n      toggleSidebar"));
    expect(outside).toContain("setView('mail');");
    expect(outside).toMatch(/!window\.matchMedia\('\(min-width: 1024px\)'\)\.matches\) setNavDrawerOpen\(true\)/);
    expect(outside.indexOf("setView('mail')")).toBeLessThan(outside.indexOf('setNavDrawerOpen(true)'));
  });

  it('keeps the mail behavior: desktop toggles the sidebar, smaller screens toggle the drawer', () => {
    expect(body).toContain('toggleSidebar();');
    expect(body).toContain('setNavDrawerOpen((open) => !open);');
  });

  it('does not change the callback dependencies', () => {
    expect(app).toContain('}, [setView, toggleSidebar, view]);');
  });
});
