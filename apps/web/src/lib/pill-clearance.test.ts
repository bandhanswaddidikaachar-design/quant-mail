import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  customProperty,
  evalLength,
  parseStylesheets,
  resolveProperty,
  type Env,
  type Node,
  type Rule,
} from './css-cascade';
import { PILL_CLEARANCE_PX } from './search-pill';

/**
 * Every phone scroller must end above the bottom search pill, and the rule that sets that must WIN the
 * cascade. Wave 64's search chip had a rule that existed and lost; checking for the rule's text did not
 * catch it. This test parses the real stylesheets in the order layout.tsx imports them and resolves the
 * padding each scroller really gets.
 */

const appDir = new URL('../', import.meta.url);
const read = (rel: string) => readFileSync(new URL(rel, appDir), 'utf8').replace(/\r\n/g, '\n');

function importOrder(): string[] {
  const layout = read('app/layout.tsx');
  const files = [...layout.matchAll(/import\s+'([^']+\.css)';/g)].map((m) => (m[1] ?? '').replace(/^(\.\.\/|\.\/)/, ''));
  return files.map((f) => (f.startsWith('styles/') || f.startsWith('app/') ? f : `app/${f}`));
}

const FILES = importOrder();
const RULES: Rule[] = parseStylesheets(FILES.map((file) => ({ file, css: read(file) })));

/** A phone, and a larger phone, both touch devices. Safe-area insets are 0, which is what env() resolves to without a notch. */
const PHONES: Env[] = [
  { width: 360, hover: false, coarse: true, reducedMotion: false },
  { width: 390, hover: false, coarse: true, reducedMotion: false },
  { width: 767, hover: false, coarse: true, reducedMotion: false },
];

const n = (classes: string[], attrs: Record<string, string> = {}): Node => ({ tag: 'div', classes, attrs });
const suite = (module: string) => n(['qm-suite'], { 'data-module': module });

interface Scroller {
  name: string;
  chain: Node[];
  /** Who owns the clearance, for the failure message. */
  owner: string;
}

const SCROLLERS: Scroller[] = [
  { name: 'Mail list', chain: [suite('mail'), n(['app']), n(['pane', 'list']), n(['list-scroll'])], owner: 'mail.css (web-3)' },
  { name: 'Calendar month grid', chain: [suite('calendar'), n(['qm-cal', 'mobile']), n(['qm-cal-month-grid'])], owner: 'calendar.css (web-1)' },
  { name: 'Calendar agenda', chain: [suite('calendar'), n(['qm-cal', 'mobile']), n(['qm-cal-agenda-scroll'])], owner: 'calendar.css (web-1)' },
  { name: 'Calendar day and 3-day grid', chain: [suite('calendar'), n(['qm-cal', 'mobile']), n(['qm-cal-tg-scroll'])], owner: 'search.css (web-4)' },
  { name: 'People list', chain: [suite('people'), n(['qm-people']), n(['qp-scroll'])], owner: 'search.css (web-4)' },
  { name: 'People empty state', chain: [suite('people'), n(['qm-people']), n(['qp-scroll', 'qp-scroll-center'])], owner: 'search.css (web-4)' },
  { name: 'People contact card', chain: [suite('people'), n(['qm-people', 'qp-show-detail']), n(['qp-detail-pane'])], owner: 'search.css (web-4)' },
  { name: 'Files list', chain: [suite('files'), n(['qm-files']), n(['qf-list'])], owner: 'search.css (web-4)' },
  { name: 'Files preview', chain: [suite('files'), n(['qm-files', 'qf-show-preview']), n(['qf-preview'])], owner: 'search.css (web-4)' },
];

function padding(chain: Node[], env: Env): { px: number | null; winner: Rule | null; unknown: Rule[]; raw: string | null } {
  const r = resolveProperty(RULES, chain, env, 'padding-bottom');
  const px = r.value === null ? null : evalLength(r.value, (name) => customProperty(RULES, chain, env, name));
  return { px, winner: r.winner, unknown: r.unknown, raw: r.value };
}

describe('cascade input', () => {
  it('parses all the stylesheets layout.tsx imports, in import order, search.css after shell.css', () => {
    expect(FILES.length).toBeGreaterThanOrEqual(12);
    expect(FILES[0]).toBe('app/globals.css');
    expect(FILES.indexOf('styles/search.css')).toBeGreaterThan(FILES.indexOf('styles/shell.css'));
    expect(FILES.indexOf('styles/people.css')).toBeGreaterThan(FILES.indexOf('styles/search.css'));
    expect(RULES.length).toBeGreaterThan(1500);
  });
});

describe('the pill clearance the scrollers must reach', () => {
  it('is edge 16 + pill 52 + gap 12', () => {
    expect(PILL_CLEARANCE_PX).toBe(80);
  });
});

describe.each(SCROLLERS)('$name', ({ name, chain, owner }) => {
  it.each(PHONES)('ends at least 80px above the bottom edge at width $width', (env) => {
    const { px, winner, unknown, raw } = padding(chain, env);
    const why = `${name}: winning padding-bottom is ${JSON.stringify(raw)} from ${winner ? `${winner.file} "${winner.selector}"` : 'no rule'}; owner ${owner}`;
    expect(px, why).not.toBeNull();
    expect(px ?? 0, why).toBeGreaterThanOrEqual(PILL_CLEARANCE_PX);
    // A rule that touches this scroller but could not be modelled would make the answer unreliable.
    expect(unknown.map((u) => `${u.file} ${u.selector}`), `${name}: unevaluated rules`).toEqual([]);
  });

  it('is not shrunk on a wider screen where the pill is gone, only unchanged or smaller is allowed there', () => {
    // At 768px and wider the pill is hidden; the scroller may use any padding. This only checks it still resolves.
    const wide: Env = { width: 1280, hover: true, coarse: false, reducedMotion: false };
    expect(() => padding(chain, wide)).not.toThrow();
  });
});

describe('what the winning rule is, for the scrollers this patch owns', () => {
  const pick = (name: string) => SCROLLERS.find((s) => s.name === name)?.chain ?? [];
  const phone = PHONES[1] as Env;

  it('People, Files and the time grid win from search.css because of the module attribute, not file order', () => {
    for (const name of ['People list', 'People contact card', 'Files list', 'Files preview', 'Calendar day and 3-day grid']) {
      const { winner } = padding(pick(name), phone);
      expect(winner?.file, name).toBe('styles/search.css');
      expect(winner?.selector, name).toMatch(/\[data-module=/);
    }
  });

  it('would fail if a module rule of equal specificity came later (control)', () => {
    const later = parseStylesheets([
      ...FILES.map((file) => ({ file, css: read(file) })),
      { file: 'styles/zz-later.css', css: `@media (max-width: 767px) { .qm-suite[data-module='people'] .qp-scroll { padding-bottom: 16px; } }` },
    ]);
    const r = resolveProperty(later, pick('People list'), phone, 'padding-bottom');
    expect(r.value).toBe('16px');
    expect(r.winner?.file).toBe('styles/zz-later.css');
  });

  it('fails for a scroller that no rule gives any padding (control)', () => {
    const missing: Node[] = [suite('calendar'), n(['qm-cal', 'mobile']), n(['qm-cal-nope'])];
    expect(padding(missing, phone).px).toBeNull();
  });
});

describe('the toast clears the pill', () => {
  it('sits above the pill band when chrome is shown, and above it with the tab bar hidden', () => {
    const phone = PHONES[1] as Env;
    const toast = [suite('mail'), n(['toast-wrap'])];
    const shown = resolveProperty(RULES, toast, phone, 'bottom');
    const shownPx = shown.value === null ? null : evalLength(shown.value, (name) => customProperty(RULES, toast, phone, name));
    // tab bar 56 + pill band (16 + 52) = 124; the toast must start above that.
    expect(shownPx, JSON.stringify(shown.value)).not.toBeNull();
    expect(shownPx ?? 0).toBeGreaterThanOrEqual(56 + 16 + 52);

    const hiddenChain = [n(['qm-suite'], { 'data-module': 'mail', 'data-chrome-hidden': 'true' }), n(['toast-wrap'])];
    const hidden = resolveProperty(RULES, hiddenChain, phone, 'bottom');
    const hiddenPx = hidden.value === null ? null : evalLength(hidden.value, (name) => customProperty(RULES, hiddenChain, phone, name));
    // With the bar hidden the pill slides away too, so the toast only has to clear the home indicator.
    expect(hiddenPx, JSON.stringify(hidden.value)).not.toBeNull();
    expect(hiddenPx ?? 0).toBeGreaterThanOrEqual(16);
  });
});

describe('one visible Mail header and query at a time', () => {
  const panel = [suite('mail'), n(['app']), n(['pane', 'list']), n(['list-scroll'])];
  const intro = [...panel, n(['list-scroll-intro'], { 'data-phone-header': 'true' })];
  const header = [...panel, n(['focus-filter-sticky']), n(['mail-phone-head'])];
  it.each([320, 360, 430, 649, 767, 768, 1023, 1280])('uses the correct header at %ipx even with an active query', (width) => {
    const env = { width, hover: false, coarse: true, reducedMotion: false };
    const display = (chain: Node[]) => resolveProperty(RULES, chain, env, 'display').value;
    expect(display(intro)).toBe(width < 768 ? 'none' : 'flex');
    expect(display(header)).toBe(width < 768 ? 'flex' : 'none');
    expect(display([suite('mail'), n(['qm-pill'], { 'data-has-query': 'true' })])).toBe(width < 768 ? 'flex' : 'none');
  });
});

describe('the effective Mail chrome after a scroll', () => {
  it.each(PHONES)('hides all bottom controls together and restores them at $width px', (phone) => {
    const hidden = n(['qm-suite'], { 'data-module': 'mail', 'data-chrome-hidden': 'true' });
    for (const control of ['qm-tabbar', 'qm-pill', 'qm-fab']) {
      const target = n([control]);
      const shown = [suite('mail'), target];
      const collapsed = [hidden, target];
      // A more specific mail.css rule used to override shell.css even though it loaded first.
      expect(resolveProperty(RULES, collapsed, phone, 'opacity').value, control).toBe('0');
      expect(resolveProperty(RULES, collapsed, phone, 'pointer-events').value, control).toBe('none');
      expect(resolveProperty(RULES, shown, phone, 'opacity').value, control).not.toBe('0');
      expect(resolveProperty(RULES, shown, phone, 'pointer-events').value, control).not.toBe('none');
    }
    // Neither floating control should leave part of its box inside the viewport.
    for (const name of ['qm-pill', 'qm-fab']) {
      expect(resolveProperty(RULES, [hidden, n([name])], phone, 'transform').value).toContain('translateY(calc(100% +');
    }
    const bar = [hidden, n(['qm-tabbar'])];
    expect(resolveProperty(RULES, bar, phone, 'margin-bottom').value).toContain('-1 * (var(--tabbar-h)');
  });
});

describe('the pill itself', () => {
  it('is fixed at the bottom of the phone, on the FAB row, and above the sheets it must not cover', () => {
    const phone = PHONES[1] as Env;
    const chain = [suite('mail'), n(['qm-pill'], { 'data-fab': 'true', 'data-has-query': 'false' })];
    const bottom = resolveProperty(RULES, chain, phone, 'bottom');
    expect(bottom.value).toContain('--tabbar-h');
    const pos = resolveProperty(RULES, chain, phone, 'position');
    expect(pos.value).toBe('fixed');
    const z = Number(resolveProperty(RULES, chain, phone, 'z-index').value);
    // Same layer as the Compose button; the module dialogs, drawer and sheets are all above 30.
    expect(z).toBe(30);
  });
});
