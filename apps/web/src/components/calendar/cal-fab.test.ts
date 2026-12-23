import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const calendarCss = read('../../styles/calendar.css');
const shellCss = read('../../styles/shell.css');

/** Body of the first rule whose selector list is exactly `selector` in `css`. */
function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css)?.[1] ?? '';
}

const num = (body: string, prop: string) => Number(new RegExp(`(?:^|[\\s;])${prop}:\\s*(\\d+)px`).exec(body)?.[1] ?? NaN);

describe('Calendar New event button matches the shell Compose button', () => {
  const cal = ruleBody(calendarCss, '.qm-cal-fab');
  // The shell's phone rule sits inside a media block, so find its body by its own declarations.
  const shellFab = /\.qm-fab\s*\{([^}]*position:\s*fixed[^}]*)\}/.exec(shellCss)?.[1] ?? '';

  it('is 52px square, bottom 16px, right 16px', () => {
    expect(num(cal, 'width')).toBe(52);
    expect(num(cal, 'height')).toBe(52);
    expect(num(cal, 'bottom')).toBe(16);
    expect(num(cal, 'right')).toBe(16);
  });

  it('uses the same height and right inset as the shell FAB, read from shell.css', () => {
    expect(shellFab).not.toBe('');
    expect(num(shellFab, 'height')).toBe(num(cal, 'height'));
    expect(num(shellFab, 'right')).toBe(num(cal, 'right'));
  });

  it('stays the single floating action in Calendar and keeps its tap target above 44px', () => {
    expect(num(cal, 'width')).toBeGreaterThanOrEqual(44);
    expect(num(cal, 'height')).toBeGreaterThanOrEqual(44);
    expect(cal).toMatch(/position:\s*absolute/);
  });
});
