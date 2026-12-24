import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('./settings.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const phoneStart = css.indexOf('@media (max-width: 760px) {\n  .qr-item');
const phone = css.slice(phoneStart);

function block(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  return source.slice(start, source.indexOf('}', start));
}

describe('settings toggle tap target on phones', () => {
  it('keeps the 44x28 pill from the phone rule', () => {
    const pill = block(phone, '  .qs-switch');
    expect(pill).toContain('width: 44px;');
    expect(pill).toContain('height: 28px;');
  });

  it('extends the tap area to 44px with a transparent ::before inside the phone block only', () => {
    const hit = block(phone, '  .qs-switch::before');
    expect(hit).toContain("content: '';");
    expect(hit).toContain('position: absolute;');
    expect(hit).toContain('top: -8px;');
    expect(hit).toContain('bottom: -8px;');
    expect(hit).not.toMatch(/background|border|opacity/);
    // 28px pill plus 8px above and below is the 44px minimum.
    expect(28 + 8 + 8).toBe(44);
    expect(css.slice(0, phoneStart)).not.toContain('.qs-switch::before');
  });

  it('leaves the thumb, which uses ::after, and the base switch rule unchanged', () => {
    const base = block(css, '.qs-switch');
    expect(base).toContain('position: relative;');
    expect(base).toContain('width: 34px;');
    expect(css).toContain(".qs-switch[aria-checked='true']::after { transform: translateX(14px); }");
    expect(phone).toContain(".qs-switch[aria-checked='true']::after {\n    transform: translateX(16px);");
  });

  it('adds no markup or behaviour: both switch buttons keep their role and handler', () => {
    for (const file of ['../components/settings/parts.tsx', '../components/SettingsModal.tsx']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      const start = source.indexOf('className="qs-switch"');
      expect(start).toBeGreaterThan(0);
      const tag = source.slice(source.lastIndexOf('<button', start), source.indexOf('>', start));
      expect(tag).toContain('role="switch"');
      expect(tag).toContain('onClick');
    }
  });
});
