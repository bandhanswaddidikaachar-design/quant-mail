import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { QUANTRINITY_APPS } from '../../lib/app-shell';
import { isAllowedAppUrl, phoneAppRows, PHONE_APP_HOSTS } from '../../lib/phone-apps';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const shell = read('../../styles/shell.css');
const phoneStart = shell.indexOf('/* Phone: single pane');
const phone = shell.slice(phoneStart, shell.indexOf('/* Hermes / Quanty'));
const desktop = shell.slice(0, phoneStart);

describe('phone shell: no suite top bar', () => {
  it('hides the top bar and zeroes its height variable only inside the phone block', () => {
    expect(phone).toMatch(/\.qm-suite \{\n    --topbar-h: 0px;\n  \}/);
    expect(phone).toMatch(/\.qm-suite \.qm-topbar \{\n    display: none;\n  \}/);
    expect(desktop).not.toMatch(/\.qm-topbar \{[^}]*display: none/);
    expect(desktop).not.toContain('--topbar-h: 0px');
  });

  it('keeps the mail .m-bar hidden at every width (web-3 owns the in-list header)', () => {
    expect(shell).toContain('.qm-suite .app .m-bar,\n.qm-suite .app .nav-reveal {\n  display: none !important;\n}');
  });

  it('makes the phone FAB a 52px icon button', () => {
    const fab = phone.slice(phone.indexOf('  .qm-fab {'), phone.indexOf('}', phone.indexOf('  .qm-fab {')));
    expect(fab).toContain('width: 52px;');
    expect(fab).toContain('height: 52px;');
    expect(fab).toContain('padding: 0;');
    expect(phone).toMatch(/  \.qm-fab-label \{\n    display: none;\n  \}/);
  });

  it('keeps the Wave 61b logo change', () => {
    expect(shell).not.toContain('qm-logo-star');
  });
});

describe('Apps sheet rows', () => {
  const rows = phoneAppRows();

  it('lists Quanty first as an in-app action, then the other apps, Add app, Settings', () => {
    expect(rows.map((row) => row.id)).toEqual(['quanty', 'quantgit', 'quantzing', 'quantcooks', 'quantid', 'add-app', 'settings']);
    expect(rows[0]?.kind).toBe('quanty');
    expect(rows.find((row) => row.id === 'add-app')?.kind).toBe('placeholder');
    expect(rows.at(-1)?.kind).toBe('settings');
  });

  it('never lists QuantMail itself and keeps every external href from app-shell', () => {
    expect(rows.some((row) => row.id === 'quantmail')).toBe(false);
    for (const row of rows) {
      if (row.kind !== 'external') continue;
      expect(row.href).toBe(QUANTRINITY_APPS.find((app) => app.id === row.id)?.href);
    }
  });

  it('drops an app whose URL is not on the allowlist', () => {
    const tampered = phoneAppRows([{ id: 'evil', label: 'Evil', href: 'https://evil.example/', keywords: [] }]);
    expect(tampered.map((row) => row.id)).toEqual(['add-app', 'settings']);
  });
});

describe('isAllowedAppUrl', () => {
  it.each(PHONE_APP_HOSTS.map((host) => [`https://${host}`, true] as const))('accepts %s', (url, ok) => {
    expect(isAllowedAppUrl(url)).toBe(ok);
  });
  it.each([
    'http://git.quantrinity.in',
    'https://user@git.quantrinity.in',
    'https://git.quantrinity.in:8443',
    'https://git.quantrinity.in\\@evil.example',
    'https://git.quantrinity.in.evil.example',
    'https://git.quantrinity.in/\u0000',
    'javascript:alert(1)',
    '//git.quantrinity.in',
    'https://git.quantrinity.in/a?redirect=https://evil.example',
    ' https://git.quantrinity.in',
  ])('rejects %s', (url) => {
    expect(isAllowedAppUrl(url)).toBe(false);
  });
});

describe('wiring', () => {
  const app = read('../MailApp.tsx');
  const tab = read('./MobileTabBar.tsx');
  const sheet = read('./AppsSheet.tsx');
  const settings = read('../../styles/settings.css');
  const layout = read('../../app/layout.tsx');
  const specificity = (selector: string) => {
    const ids = (selector.match(/#[\w-]+/g) ?? []).length;
    const classes = (selector.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)[\w-]+/g) ?? []).length;
    return [ids, classes] as const;
  };

  it('keeps the account menu on screen when its avatar is at the left edge of a phone header', () => {
    const rule = /\.qm-phone-lead (\.qa-switch\.is-compact \.qa-menu) \{\n    left: 0;\n    right: auto;\n    width: min\(300px, calc\(100vw - 24px\)\);/.exec(phone);
    expect(rule).not.toBeNull();
    // The old right-aligned rule is at (0,3,0); ours adds .qm-phone-lead, so it wins on specificity alone.
    const old = '.qa-switch.is-compact .qa-menu';
    expect(settings).toContain(`${old} { left: auto; right: 0; }`);
    expect(specificity('.qm-phone-lead ' + old)[1]).toBeGreaterThan(specificity(old)[1]);
    // And it must not rely on load order, because settings.css is imported after shell.css.
    expect(layout.indexOf("'../styles/shell.css'")).toBeLessThan(layout.indexOf("'../styles/settings.css'"));
  });

  it('adds the Apps button as a fifth tab that opens a dialog, not a module link', () => {
    expect(tab).toContain('className={`qm-tab qm-tab-apps');
    expect(tab).toContain('aria-haspopup="dialog"');
    expect(tab).toContain('aria-expanded={appsOpen}');
    expect(app).toContain('onOpenApps={() => setAppsOpen(true)}');
  });

  it('routes Quanty and Settings to the real handlers and opens other apps in a new tab safely', () => {
    expect(app).toContain('onOpenQuanty={() => setQuantyOpen(true)}');
    expect(app).toContain('onOpenSettings={() => openSettings()}');
    expect(sheet).toContain('rel="noopener noreferrer"');
    expect(sheet).toContain('aria-modal="true"');
    expect(sheet).toContain('useDialogFocus(panelRef, onClose');
  });

  it('passes the account menu to every module as phoneLead', () => {
    expect(app).toContain('phoneLead: phoneAccount,');
    expect(read('../../lib/app-shell.ts')).toContain('phoneLead?: ReactNode;');
    expect(read('../../lib/app-shell.ts')).toContain('searchQuery?: string;');
  });
});
