import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');

describe('desktop rail settings footer', () => {
  const rail = read('./AppRail.tsx');
  const css = read('../../styles/shell.css');
  const app = read('../MailApp.tsx');

  it('renders a labelled settings button only when a handler is passed', () => {
    expect(rail).toMatch(/onOpenSettings \? \(/);
    expect(rail).toContain('aria-label="Settings"');
    expect(rail).toContain('type="button"');
  });

  it('keeps the arrow-key roving list to the module links, not the footer', () => {
    expect(rail).toContain('SUITE_MODULES.length');
    expect(rail).not.toMatch(/refs\.current\[[^\]]*\] = .*Settings/);
  });

  it('pushes the footer down and only drops the top-bar gear where the rail is visible', () => {
    expect(css).toMatch(/\.qm-rail-foot \{[^}]*margin-top: auto/);
    expect(css).toMatch(/@media \(min-width: 768px\) \{\s*\.qm-topbar-settings \{ display: none; \}/);
  });

  it('wires the footer to the same settings opener as the top bar', () => {
    expect(app).toContain('onOpenSettings={() => openSettings()} />');
  });

  it('keeps the Wave 61b logo animation removal', () => {
    expect(css).not.toContain('qm-logo-star');
  });
});
