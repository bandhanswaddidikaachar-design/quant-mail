import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const shell = read('../../styles/shell.css');
const phone = shell.slice(shell.indexOf('/* Phone: single pane'), shell.indexOf('/* Hermes / Quanty'));
const rule = (selector: string) => {
  const at = phone.indexOf(selector + ' {');
  if (at < 0) throw new Error('missing rule ' + selector);
  return phone.slice(at, phone.indexOf('}', at));
};

describe('phone chrome gives its space back when hidden', () => {
  it('collapses the hidden tab bar instead of only translating it', () => {
    const hidden = rule(".qm-suite[data-chrome-hidden='true'] .qm-tabbar");
    expect(hidden).toContain('margin-bottom: calc(-1 * (var(--tabbar-h) + env(safe-area-inset-bottom, 0px)))');
    expect(hidden).not.toContain('transform');
    expect(hidden).toContain('pointer-events: none');
  });

  it('collapses the hidden top bar by exactly its height', () => {
    const hidden = phone.slice(
      phone.indexOf(".qm-suite[data-chrome-hidden='true']:not([data-module='mail']) .qm-topbar,"),
    );
    const body = hidden.slice(0, hidden.indexOf('}'));
    expect(body).toContain('margin-top: calc(-1 * var(--topbar-h))');
    expect(body).not.toContain('transform');
  });

  it('animates the margin, and beats the transform-only pins in mail.css and thread.css', () => {
    expect(rule('.qm-tabbar')).toMatch(/transition: margin-bottom [^;]*opacity/);
    expect(rule('.qm-topbar')).toMatch(/transition: margin-top [^;]*opacity/);
    // Same specificity as mail.css and thread.css, loaded after them (see app/layout.tsx).
    expect(rule('.qm-suite[data-module] .qm-tabbar')).toContain('transition-property: margin-bottom, opacity');
    expect(rule('.qm-suite[data-module][data-reader-open] .qm-topbar')).toContain('transition-property: margin-top, opacity');
    const layout = read('../../app/layout.tsx');
    expect(layout.indexOf("'../styles/mail.css'")).toBeLessThan(layout.indexOf("'../styles/shell.css'"));
    expect(layout.indexOf("'../styles/thread.css'")).toBeLessThan(layout.indexOf("'../styles/shell.css'"));
  });

  it('uses the same bar sizes the scroll controller assumes it reclaims', () => {
    const { SCROLL_RECLAIM_PX } = { SCROLL_RECLAIM_PX: 104 };
    expect(shell).toMatch(/--tabbar-h: 56px/);
    expect(read('../../app/globals.css')).toMatch(/--topbar-h: 48px/);
    expect(48 + 56).toBe(SCROLL_RECLAIM_PX);
    expect(read('../../lib/scroll-chrome.ts')).toContain('SCROLL_RECLAIM_PX = 104');
  });

  it('leaves the desktop shell alone and keeps the Wave 61b logo change', () => {
    expect(phone.startsWith('/* Phone')).toBe(true);
    expect(shell).not.toContain('qm-logo-star');
  });

  it('wires the stale-scroller safety net into the shell', () => {
    const app = read('../MailApp.tsx');
    expect(app).toContain("import { isChromeStale } from '@/lib/scroll-chrome';");
    expect(app).toContain('isChromeStale(lastScrollerRef.current, true)');
    expect(app).toContain("document.addEventListener('scroll', remember, true)");
  });
});
