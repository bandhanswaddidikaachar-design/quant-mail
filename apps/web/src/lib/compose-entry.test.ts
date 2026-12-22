import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { COMPOSE_ENTRIES, MOBILE_MAX_WIDTH_PX, viewportFor, visibleComposeEntries } from './compose-entry';

const read = (relative: string): string => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

interface CssRule {
  media: string | null;
  selectors: string[];
  body: string;
}

/** Small CSS reader for this test: top-level rules and rules one level inside @media. Comments removed. */
function parseCss(source: string): CssRule[] {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: CssRule[] = [];
  const readBlock = (from: number): number => {
    let depth = 0;
    for (let i = from; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return css.length;
  };
  const collect = (text: string, media: string | null) => {
    const re = /([^{}]+)\{([^{}]*)\}/g;
    for (let match = re.exec(text); match; match = re.exec(text)) {
      const head = match[1]?.trim() ?? '';
      if (!head || head.startsWith('@')) continue;
      rules.push({ media, selectors: head.split(',').map((s) => s.trim()), body: match[2] ?? '' });
    }
  };
  let cursor = 0;
  while (cursor < css.length) {
    const at = css.indexOf('@media', cursor);
    const end = at === -1 ? css.length : at;
    collect(css.slice(cursor, end), null);
    if (at === -1) break;
    const open = css.indexOf('{', at);
    const close = readBlock(open);
    collect(css.slice(open + 1, close), css.slice(at + 6, open).trim());
    cursor = close + 1;
  }
  return rules;
}

const hides = (rule: CssRule) => /display\s*:\s*none/.test(rule.body);
const isMobileMedia = (media: string | null) => media !== null && /max-width:\s*767px/.test(media);

const compose = parseCss(read('../styles/compose.css'));
const shell = parseCss(read('../styles/shell.css'));
const allCss = [
  ...compose,
  ...shell,
  ...parseCss(read('../app/globals.css')),
  ...parseCss(read('../styles/mail.css')),
];

describe('compose entry table', () => {
  it('uses the shell mobile breakpoint', () => {
    expect(MOBILE_MAX_WIDTH_PX).toBe(767);
    expect(viewportFor(767)).toBe('mobile');
    expect(viewportFor(768)).toBe('desktop');
  });

  it.each([
    [390, 'mail', ['fab']],
    [360, 'mail', ['fab']],
    [767, 'mail', ['fab']],
    [1440, 'mail', ['drawer', 'empty-state', 'ribbon']],
    [390, 'calendar', []],
    [390, 'people', []],
    [390, 'files', []],
    [390, 'settings', []],
    [1440, 'calendar', []],
  ] as const)('at %ipx in %s shows %j', (width, module, expected) => {
    expect(visibleComposeEntries(module, width)).toEqual(expected);
  });

  it('shows exactly one generic compose control on mobile mail', () => {
    for (const width of [320, 360, 390, 430, 767]) expect(visibleComposeEntries('mail', width)).toHaveLength(1);
  });
});

describe('stylesheets match the table', () => {
  it('hides the drawer and empty-state compose buttons at 767px and below', () => {
    const mobileHidden = compose.filter((rule) => isMobileMedia(rule.media) && hides(rule)).flatMap((rule) => rule.selectors);
    expect(mobileHidden).toContain('.qm-suite .nav-compose');
    expect(mobileHidden).toContain('.qm-suite .btn.empty-compose');
  });

  it('outranks every other rule that sets display on these buttons, so display:none wins', () => {
    // Class count is enough here: none of these selectors use ids, and no rule uses !important on display.
    const classes = (selector: string) => (selector.match(/\.[\w-]+/g) ?? []).length;
    const hideRules = ['.qm-suite .nav-compose', '.qm-suite .btn.empty-compose'];
    for (const target of ['nav-compose', 'empty-compose']) {
      const hide = hideRules.find((s) => s.includes(target)) ?? '';
      const competing = allCss
        .filter((rule) => /display\s*:/.test(rule.body))
        .flatMap((rule) => rule.selectors.map((selector) => ({ selector, body: rule.body })))
        .filter(({ selector }) => new RegExp(`\\.${target}(?![\\w-])`).test(selector) && selector !== hide);
      for (const { selector, body } of competing) {
        expect(/!important/.test(body), selector).toBe(false);
        expect(classes(selector), selector).toBeLessThan(classes(hide));
      }
    }
  });

  it('never hides the drawer or empty-state button outside the mobile breakpoint', () => {
    const elsewhere = allCss.filter(
      (rule) =>
        !isMobileMedia(rule.media) &&
        hides(rule) &&
        rule.selectors.some((s) => /\.nav-compose\b|\.empty-compose\b/.test(s)),
    );
    expect(elsewhere).toEqual([]);
  });

  it('keeps the FAB visible on mobile and hidden on desktop', () => {
    const base = shell.find((rule) => rule.media === null && rule.selectors.includes('.qm-fab'));
    expect(base && hides(base)).toBe(true);
    const mobileFab = shell.find((rule) => isMobileMedia(rule.media) && rule.selectors.includes('.qm-fab') && /display\s*:\s*inline-flex/.test(rule.body));
    expect(mobileFab).toBeDefined();
  });

  it('keeps the ribbon (desktop New mail) hidden on mobile', () => {
    const ribbon = shell.find((rule) => isMobileMedia(rule.media) && rule.selectors.includes('.qm-ribbon') && hides(rule));
    expect(ribbon).toBeDefined();
  });
});

describe('components still render the listed selectors', () => {
  const mailApp = read('../components/MailApp.tsx');
  const mailList = read('../components/MailList.tsx');
  const ribbon = read('../components/shell/MailRibbon.tsx');

  it('finds each generic entry where the table says it lives', () => {
    expect(mailApp).toContain('className="qm-fab"');
    expect(mailApp).toContain('className="nav-compose"');
    expect(mailList).toContain('empty-compose');
    expect(ribbon).toContain('New mail');
    expect(COMPOSE_ENTRIES.map((entry) => entry.id)).toEqual(['fab', 'drawer', 'empty-state', 'ribbon']);
  });

  it('renders the FAB only in the mail list (not in the reader or other modules)', () => {
    expect(mailApp).toMatch(/view === 'mail' && !readerOpen \? \(\s*<button type="button" className="qm-fab"/);
  });
});
