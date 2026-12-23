import { describe, expect, it } from 'vitest';
import {
  evalLength,
  mediaMatches,
  parseStylesheets,
  resolveProperty,
  resolvePx,
  selectorMatches,
  specificityOf,
  type Env,
  type Node,
} from './css-cascade';

const PHONE: Env = { width: 390, hover: false, coarse: true, reducedMotion: false };
const DESKTOP: Env = { width: 1280, hover: true, coarse: false, reducedMotion: false };
const node = (classes: string[], attrs: Record<string, string> = {}, tag = 'div'): Node => ({ tag, classes, attrs });
const rules = (...sheets: string[]) => parseStylesheets(sheets.map((css, i) => ({ file: `f${i}.css`, css })));
const none = () => null;

describe('selectors', () => {
  it('counts specificity as ids, classes and attributes, then tags', () => {
    expect(specificityOf('.a')).toEqual([0, 1, 0]);
    expect(specificityOf(".qm-suite[data-module='mail'] .list-scroll")).toEqual([0, 3, 0]);
    expect(specificityOf('#x .a > div')).toEqual([1, 1, 1]);
    expect(specificityOf('.a:hover')).toBeNull();
  });

  it('matches descendant and child combinators against the element chain', () => {
    const chain = [node(['qm-suite'], { 'data-module': 'mail' }), node(['list']), node(['list-scroll'])];
    expect(selectorMatches(".qm-suite[data-module='mail'] .list-scroll", chain)).toBe(true);
    expect(selectorMatches(".qm-suite[data-module='people'] .list-scroll", chain)).toBe(false);
    expect(selectorMatches('.list > .list-scroll', chain)).toBe(true);
    expect(selectorMatches('.qm-suite > .list-scroll', chain)).toBe(false);
    expect(selectorMatches('.qm-suite .list-scroll', chain)).toBe(true);
  });

  it('matches attribute operators', () => {
    const chain = [node(['a'], { 'data-x': 'foo-bar' })];
    expect(selectorMatches('[data-x]', chain)).toBe(true);
    // A ']' inside a quoted value does not end the attribute selector.
    expect(selectorMatches('[data-x="a]b"]', [node([], { 'data-x': 'a]b' })])).toBe(true);
    expect(selectorMatches('[data-x="foo-bar"]', chain)).toBe(true);
    expect(selectorMatches('[data-x^="foo"]', chain)).toBe(true);
    expect(selectorMatches('[data-x$="bar"]', chain)).toBe(true);
    expect(selectorMatches('[data-x*="o-b"]', chain)).toBe(true);
    expect(selectorMatches('[data-x|="foo"]', chain)).toBe(true);
    expect(selectorMatches('[data-x="nope"]', chain)).toBe(false);
    expect(selectorMatches('[data-y]', chain)).toBe(false);
  });

  it('returns null for what it does not model instead of guessing', () => {
    const chain = [node(['a']), node(['b'])];
    expect(selectorMatches('.a:hover', chain)).toBeNull();
    expect(selectorMatches('.a + .b', chain)).toBeNull();
    expect(selectorMatches('.a::before', chain)).toBeNull();
    expect(selectorMatches('.b:not(.x)', chain)).toBeNull();
  });
});

describe('media queries', () => {
  it('evaluates width, hover, pointer and reduced motion', () => {
    expect(mediaMatches('(max-width: 767px)', PHONE)).toBe(true);
    expect(mediaMatches('(max-width: 767px)', DESKTOP)).toBe(false);
    expect(mediaMatches('(min-width: 768px)', DESKTOP)).toBe(true);
    expect(mediaMatches('(min-width: 768px) and (max-width: 1279px)', DESKTOP)).toBe(false);
    expect(mediaMatches('(hover: none), (pointer: coarse)', PHONE)).toBe(true);
    expect(mediaMatches('(hover: none), (pointer: coarse)', DESKTOP)).toBe(false);
    expect(mediaMatches('(prefers-reduced-motion: reduce)', PHONE)).toBe(false);
    expect(mediaMatches('(prefers-reduced-motion: reduce)', { ...PHONE, reducedMotion: true })).toBe(true);
    expect(mediaMatches('print', PHONE)).toBe(false);
    expect(mediaMatches('screen and (max-width: 767px)', PHONE)).toBe(true);
  });

  it('returns null for unknown features', () => {
    expect(mediaMatches('(orientation: landscape)', PHONE)).toBeNull();
    expect(mediaMatches('(max-width: 40em)', PHONE)).toBeNull();
    expect(mediaMatches('not all and (max-width: 40px)', PHONE)).toBeNull();
  });
});

describe('cascade', () => {
  const chain = [node(['qm-suite'], { 'data-module': 'people' }), node(['qp-scroll'])];

  it('higher specificity wins over a later rule (the search chip bug)', () => {
    const r = rules(
      `@media (max-width: 767px) { .qm-suite[data-module='people'] .qp-scroll { padding-bottom: 80px; } }`,
      `@media (max-width: 767px) { .qp-scroll { padding-bottom: 16px; } }`,
    );
    expect(resolvePx(r, chain, PHONE, 'padding-bottom')).toBe(80);
  });

  it('a later rule wins on equal specificity, across files', () => {
    const r = rules(`.qp-scroll { padding-bottom: 10px; }`, `.qp-scroll { padding-bottom: 20px; }`);
    expect(resolvePx(r, chain, PHONE, 'padding-bottom')).toBe(20);
  });

  it('!important beats specificity, and a media query that does not match is ignored', () => {
    const r = rules(
      `.qp-scroll { padding-bottom: 5px !important; }`,
      `.qm-suite[data-module='people'] .qp-scroll { padding-bottom: 99px; }`,
      `@media (min-width: 768px) { .qp-scroll { padding-bottom: 7px !important; } }`,
    );
    expect(resolvePx(r, chain, PHONE, 'padding-bottom')).toBe(5);
  });

  it('expands padding shorthands, and a later longhand overrides one side', () => {
    const r = rules(`.qp-scroll { padding: 4px 8px 12px; }`, `.qp-scroll { padding-bottom: 30px; }`);
    expect(resolvePx(r, chain, PHONE, 'padding-bottom')).toBe(30);
    expect(resolvePx(r, chain, PHONE, 'padding-top')).toBe(4);
    expect(resolvePx(r, chain, PHONE, 'padding-left')).toBe(8);
    const r2 = rules(`.qp-scroll { padding: 6px 2px; }`);
    expect(resolvePx(r2, chain, PHONE, 'padding-bottom')).toBe(6);
    expect(resolvePx(r2, chain, PHONE, 'padding-right')).toBe(2);
  });

  it('returns null when nothing sets the property', () => {
    expect(resolvePx(rules(`.other { padding-bottom: 1px; }`), chain, PHONE, 'padding-bottom')).toBeNull();
  });

  it('reports a rule it could not evaluate instead of ignoring it', () => {
    const r = rules(`.qp-scroll:hover { padding-bottom: 1px; }`, `.qp-scroll { padding-bottom: 50px; }`);
    const res = resolveProperty(r, chain, PHONE, 'padding-bottom');
    expect(res.value).toBe('50px');
    expect(res.unknown.map((x) => x.selector)).toEqual(['.qp-scroll:hover']);
  });

  it('skips keyframes and survives braces inside strings and url()', () => {
    const r = rules(
      `@keyframes spin { from { padding-bottom: 99px; } to { padding-bottom: 1px; } }
       .qp-scroll { content: "}{"; background: url("a;b.png"); padding-bottom: 14px; }`,
    );
    expect(resolvePx(r, chain, PHONE, 'padding-bottom')).toBe(14);
  });

  it('strips comments, including one that contains a rule', () => {
    const r = rules(`/* .qp-scroll { padding-bottom: 99px; } */ .qp-scroll { padding-bottom: 3px; }`);
    expect(resolvePx(r, chain, PHONE, 'padding-bottom')).toBe(3);
  });

  it('applies a comma selector list to each member', () => {
    const r = rules(`.a, .qp-scroll, .b { padding-bottom: 9px; }`);
    expect(resolvePx(r, chain, PHONE, 'padding-bottom')).toBe(9);
  });

  it('resolves custom properties through the ancestor chain and fallbacks', () => {
    const r = rules(`.qm-suite { --tabbar-h: 56px; } .qp-scroll { padding-bottom: calc(var(--tabbar-h) + 24px); margin-bottom: var(--nope, 7px); }`);
    expect(resolvePx(r, chain, PHONE, 'padding-bottom')).toBe(80);
    expect(resolvePx(r, chain, PHONE, 'margin-bottom')).toBe(7);
  });
});

describe('lengths', () => {
  it('evaluates calc, env, min, max and nested var()', () => {
    expect(evalLength('80px', none)).toBe(80);
    expect(evalLength('calc(80px + env(safe-area-inset-bottom, 0px))', none)).toBe(80);
    expect(evalLength('calc(16px + 52px + 12px)', none)).toBe(80);
    expect(evalLength('calc(100% - 4px)', none)).toBeNull();
    expect(evalLength('min(70dvh, 520px)', none)).toBeNull();
    expect(evalLength('max(10px, 20px)', none)).toBe(20);
    expect(evalLength('calc(var(--a) * 2)', (n) => (n === '--a' ? '5px' : null))).toBe(10);
    expect(evalLength('calc(2 * (3px + 4px))', none)).toBe(14);
    expect(evalLength('calc(10px - 3px - 2px)', none)).toBe(5);
    expect(evalLength('10 + ', none)).toBeNull();
    expect(evalLength('1em', none)).toBeNull();
  });

  it('does not loop on a self-referencing custom property', () => {
    expect(evalLength('var(--a)', (n) => (n === '--a' ? 'var(--a)' : null))).toBeNull();
  });
});
