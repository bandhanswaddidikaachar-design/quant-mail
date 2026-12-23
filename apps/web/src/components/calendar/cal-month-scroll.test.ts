import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const css = read('../../styles/calendar.css');
const month = read('./MonthView.tsx');

/** Every rule body whose selector list includes exactly `selector`. */
function ruleBodies(selector: string): string[] {
  const out: string[] = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (m[1] ?? '').split(',').map((s) => s.trim());
    if (selectors.includes(selector)) out.push(m[2] ?? '');
  }
  return out;
}

describe('Month grid scrolling', () => {
  const grid = ruleBodies('.qm-cal-month-grid').join('\n');
  const phoneGrid = ruleBodies('.qm-cal.mobile .qm-cal-month-grid').join('\n');

  it('the grid is the one vertical scroller and nothing locks or snaps it', () => {
    expect(grid).toMatch(/overflow-y:\s*auto/);
    for (const body of [grid, phoneGrid]) {
      expect(body).not.toMatch(/scroll-snap|overscroll-behavior|pointer-events:\s*none|touch-action:\s*none/);
    }
  });

  it('the wrappers above the grid do not scroll or capture the wheel themselves', () => {
    for (const sel of ['.qm-cal-month', '.qm-cal-main-body']) {
      const body = ruleBodies(sel).join('\n');
      expect(body).not.toMatch(/overflow(-y)?:\s*(auto|scroll)/);
      expect(body).not.toMatch(/pointer-events:\s*none/);
    }
  });

  it('a new month range starts at the top instead of keeping the old scroll offset', () => {
    expect(month).toMatch(/const firstKey = days\[0\] \? dayKey\(days\[0\]\) : ''/);
    expect(month).toMatch(/useEffect\(\(\) => \{\s*const el = gridRef\.current;\s*if \(el\) el\.scrollTop = 0;\s*\}, \[firstKey\]\)/);
  });
});
